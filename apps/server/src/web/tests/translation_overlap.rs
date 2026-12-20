//! Hold a real loopback detection response until the other callers have joined.
use super::*;
use crate::incoming::translate_next;
use serde_json::{json, Value};
use std::sync::atomic::AtomicUsize;
use tokio::sync::Semaphore;

mod late_reader;
mod plan;

const CHAT: &str = "chat@example.test";
const ID: &str = "one";

struct Provider {
    started: Semaphore,
    release: Semaphore,
    detections: AtomicUsize,
    translations: AtomicUsize,
    malformed: AtomicBool,
}

impl Provider {
    async fn respond(&self, body: Value) -> impl IntoResponse {
        let text = if body["instructions"]
            .as_str()
            .unwrap()
            .contains("Detect the language")
        {
            self.detections.fetch_add(1, Ordering::SeqCst);
            self.started.add_permits(1);
            self.release.acquire().await.unwrap().forget();
            if self.malformed.load(Ordering::SeqCst) {
                "invalid detection"
            } else if body["input"].to_string().contains("English caption") {
                r#"{"language":"English","isTargetLanguage":true}"#
            } else {
                r#"{"language":"Spanish","isTargetLanguage":false}"#
            }
        } else {
            self.translations.fetch_add(1, Ordering::SeqCst);
            "hello"
        };
        Json(json!({
            "status":"completed",
            "output":[{"type":"message","content":[{"type":"output_text","text":text}]}],
            "usage":{"input_tokens":10,"output_tokens":2}
        }))
    }

    async fn started(&self) {
        tokio::time::timeout(Duration::from_secs(5), self.started.acquire())
            .await
            .unwrap()
            .unwrap()
            .forget();
    }

    fn counts(&self) -> (usize, usize) {
        (
            self.detections.load(Ordering::SeqCst),
            self.translations.load(Ordering::SeqCst),
        )
    }
}

struct Fixture {
    dir: PathBuf,
    server: tokio::task::JoinHandle<()>,
    state: Arc<AppState>,
    provider: Arc<Provider>,
}

fn settings(store: &MessageStore, enabled: bool, style: Option<&str>) {
    store
        .update_conversation_settings(
            CHAT,
            &ConversationSettings {
                translation_enabled: enabled,
                translation_style: style.map(String::from),
                ..Default::default()
            },
        )
        .unwrap();
}

fn seed(store: &MessageStore, queued: bool) {
    let mut message = feed_test_message(ID, CHAT, 1);
    message.original_text = Some("hola".into());
    store
        .add_message_with_notification(&message, queued.then_some(true))
        .unwrap();
}

impl Fixture {
    async fn new(queued: bool) -> Self {
        let provider = Arc::new(Provider {
            started: Semaphore::new(0),
            release: Semaphore::new(0),
            detections: 0.into(),
            translations: 0.into(),
            malformed: false.into(),
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/responses", listener.local_addr().unwrap());
        let mock = Router::new().route(
            "/responses",
            post({
                let p = provider.clone();
                move |Json(body): Json<Value>| {
                    let p = p.clone();
                    async move { p.respond(body).await.into_response() }
                }
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
        let (_, dir) = test_state(None);
        let state = AppState::new(
            MessageStore::new(&dir).unwrap(),
            PathBuf::from("../web/public"),
            dir.clone(),
            Some(Arc::new(TranslationService::new_with_api_url(url))),
            None,
            None,
        );
        state
            .store
            .upsert_contact(CHAT, None, None, None, 1)
            .unwrap();
        settings(&state.store, true, None);
        seed(&state.store, queued);
        Self {
            dir,
            server,
            state,
            provider,
        }
    }

    async fn start(&self, worker: bool) -> tokio::task::JoinHandle<Reply> {
        let first = tokio::spawn(request(self.state.clone(), worker, ID, CHAT));
        self.provider.started().await;
        first
    }

    fn check_backoff(&self, queued: bool) {
        let db = rusqlite::Connection::open(self.dir.join("messages.db")).unwrap();
        let total: i64 = db
            .query_row("SELECT COUNT(*) FROM translation_jobs", [], |r| r.get(0))
            .unwrap();
        assert_eq!(total, i64::from(queued));
        if queued {
            let pending:bool=db.query_row("SELECT status='pending' AND attempts=1 AND retry_at>0 AND claim_token IS NULL FROM translation_jobs WHERE message_id=?",[ID],|r|r.get(0)).unwrap();
            assert!(pending);
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.server.abort();
        std::fs::remove_dir_all(&self.dir).unwrap();
    }
}

type Reply = (StatusCode, Value);

async fn request(state: Arc<AppState>, worker: bool, id: &str, contact: &str) -> Reply {
    if worker {
        assert!(translate_next(&state).await.unwrap());
        return (StatusCode::ACCEPTED, Value::Null);
    }
    let response = translate_message(
        State(state),
        Json(TranslateMessageRequest {
            text: "use stored text instead".into(),
            message_id: id.into(),
            contact_id: contact.into(),
        }),
    )
    .await
    .into_response();
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 65536)
        .await
        .unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

#[tokio::test]
async fn one_save_broadcast_charge_and_alert_in_either_order() {
    for (first_worker, second_worker) in [(false, false), (true, false), (false, true)] {
        let f = Fixture::new(true).await;
        let mut events = f.state.broadcast_tx.subscribe();
        let first = f.start(first_worker).await;
        let mut second = Box::pin(request(f.state.clone(), second_worker, ID, CHAT));
        assert!(futures::poll!(&mut second).is_pending());
        let mut reader = Box::pin(request(f.state.clone(), false, ID, CHAT));
        assert!(futures::poll!(&mut reader).is_pending());
        assert!(f.state.store.ready_notification_ids().unwrap().is_empty());
        f.provider.release.add_permits(10);
        let (first, second, reader) = tokio::join!(first, second, reader);
        assert_eq!(reader.0, StatusCode::OK);
        assert_eq!(reader.1["translatedText"], "hello");
        for (worker, result) in [(first_worker, first.unwrap()), (second_worker, second)] {
            if !worker {
                assert_eq!(result, reader);
            }
        }
        assert_eq!(f.provider.counts(), (1, 1));
        let usage = f.state.store.get_global_usage().unwrap();
        assert_eq!((usage.input_tokens, usage.output_tokens), (20, 4));
        let saved = f.state.store.get_message_by_id(ID).unwrap().unwrap();
        assert_eq!(saved.translated_text.as_deref(), Some("hello"));
        assert_eq!(f.state.store.ready_notification_ids().unwrap(), [ID]);
        f.check_backoff(false);
        let WebSocketEvent::MessageUpdated { message } = events.try_recv().unwrap() else {
            panic!("expected translation update")
        };
        assert_eq!(message.translated_text, saved.translated_text);
        assert!(matches!(
            events.try_recv(),
            Err(broadcast::error::TryRecvError::Empty)
        ));
        assert_eq!(request(f.state.clone(), false, ID, CHAT).await, reader);
        assert_eq!(f.provider.counts(), (2, 2));
    }
}

#[tokio::test]
async fn caption_detection_and_another_message_run_in_parallel() {
    let f = Fixture::new(false).await;
    let mut image = feed_test_message("caption", CHAT, 2);
    image.content_type = "Image".into();
    image.content_json = json!({"type":"image","caption":"English caption"}).to_string();
    image.original_text = Some("English caption".into());
    f.state
        .store
        .add_message_with_notification(&image, Some(true))
        .unwrap();
    let text = f.start(false).await;
    let caption = f.start(true).await;
    let mut joiner = Box::pin(request(f.state.clone(), false, "caption", CHAT));
    assert!(futures::poll!(&mut joiner).is_pending());
    f.provider.release.add_permits(10);
    assert_eq!(joiner.await.1["needsTranslation"], false);
    assert_eq!(text.await.unwrap().0, StatusCode::OK);
    caption.await.unwrap();
    assert_eq!(f.provider.counts(), (2, 1));
    assert_eq!(f.state.store.ready_notification_ids().unwrap(), ["caption"]);
    let usage = f.state.store.get_global_usage().unwrap();
    assert_eq!((usage.input_tokens, usage.output_tokens), (30, 6));
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Change {
    Style,
    Model,
    RestoredModel,
    Toggle,
    Reuse,
    Recover,
    Edit,
    Logout,
}

#[tokio::test]
async fn late_shared_result_cannot_consume_a_new_job_or_publish_stale_text() {
    for change in [
        Change::Style,
        Change::Model,
        Change::RestoredModel,
        Change::Toggle,
        Change::Reuse,
        Change::Recover,
        Change::Edit,
        Change::Logout,
    ] {
        let f = Fixture::new(true).await;
        let store = &f.state.store;
        let first = f.start(false).await;
        let worker = matches!(change, Change::Recover | Change::Edit | Change::Logout);
        let mut other = Box::pin(request(f.state.clone(), worker, ID, CHAT));
        assert!(futures::poll!(&mut other).is_pending());
        match change {
            Change::Style => settings(store, true, Some("formal")),
            Change::Model | Change::RestoredModel => {
                f.state.translator().unwrap().set_runtime_settings(
                    crate::storage::OpenAiSettings {
                        model: Some("other".into()),
                        ..Default::default()
                    },
                );
                if change == Change::RestoredModel {
                    f.state
                        .translator()
                        .unwrap()
                        .set_runtime_settings(Default::default());
                }
            }
            Change::Toggle => {
                settings(store, false, None);
                settings(store, true, None);
                store.enqueue_translation(ID).unwrap();
            }
            Change::Reuse => {
                store.finish_notification(ID).unwrap();
                assert!(store.delete_message(ID).unwrap());
                seed(store, true);
            }
            Change::Recover => store.recover_translations().unwrap(),
            Change::Edit => {
                let mut edit = feed_test_message(ID, CHAT, 2);
                edit.original_text = Some("adios".into());
                store.record_message_edit(&edit, 42).unwrap().unwrap();
            }
            Change::Logout => {
                let response = logout(State(f.state.clone())).await.into_response();
                assert_eq!(response.status(), StatusCode::OK);
                store.upsert_contact(CHAT, None, None, None, 1).unwrap();
                settings(store, true, None);
                seed(store, true);
            }
        }
        let replacement = worker.then(|| store.claim_translation().unwrap().unwrap());
        let mut events = f.state.broadcast_tx.subscribe();
        f.provider.release.add_permits(10);
        let (one, two) = tokio::join!(first, other);
        assert_eq!(one.unwrap().0, StatusCode::CONFLICT, "{change:?}");
        if !worker {
            assert_eq!(two.0, StatusCode::CONFLICT);
        }
        if let Some(claim) = replacement {
            assert!(store.translation_input(&claim).unwrap().is_some());
        } else {
            assert!(store.claim_translation().unwrap().is_some());
        }
        assert!(store
            .get_message_by_id(ID)
            .unwrap()
            .unwrap()
            .translated_text
            .is_none());
        assert!(matches!(
            events.try_recv(),
            Err(broadcast::error::TryRecvError::Empty)
        ));
        assert_eq!(f.provider.counts(), (1, 1));
        assert_eq!(
            store.get_global_usage().unwrap().input_tokens,
            if change == Change::Logout { 0 } else { 20 }
        );
        if change != Change::Toggle {
            assert!(store.ready_notification_ids().unwrap().is_empty());
        }
    }
}

#[tokio::test]
async fn provider_error_shared_once_and_fresh_manual_retry_works() {
    for queued in [false, true] {
        let f = Fixture::new(queued).await;
        f.provider.malformed.store(true, Ordering::SeqCst);
        let first = f.start(queued).await;
        let mut reader = Box::pin(request(f.state.clone(), false, ID, CHAT));
        assert!(futures::poll!(&mut reader).is_pending());
        f.provider.release.add_permits(10);
        let error = reader.await;
        assert_eq!(error.0, StatusCode::BAD_GATEWAY);
        assert_eq!(error.1["success"], false);
        let result = first.await.unwrap();
        if !queued {
            assert_eq!(error, result);
        }
        f.check_backoff(queued);
        assert_eq!(f.provider.counts(), (1, 0));
        f.provider.malformed.store(false, Ordering::SeqCst);
        assert_eq!(
            request(f.state.clone(), false, ID, CHAT).await.0,
            StatusCode::OK
        );
        f.check_backoff(false);
        assert_eq!(f.provider.counts(), (2, 1));
    }
}

#[tokio::test]
async fn disconnecting_either_reader_does_not_cancel_the_other() {
    for leader_left in [true, false] {
        let f = Fixture::new(true).await;
        let first = f.start(false).await;
        let mut worker = Box::pin(request(f.state.clone(), true, ID, CHAT));
        assert!(futures::poll!(&mut worker).is_pending());
        if leader_left {
            first.abort();
            assert!(first.await.unwrap_err().is_cancelled());
            f.provider.release.add_permits(1);
            worker.await;
        } else {
            drop(worker);
            f.provider.release.add_permits(1);
            assert_eq!(first.await.unwrap().0, StatusCode::OK);
        }
        assert_eq!(f.provider.counts(), (1, 1));
        assert_eq!(f.state.store.ready_notification_ids().unwrap(), [ID]);
        f.check_backoff(false);
    }
}

#[tokio::test]
async fn timeout_shutdown_and_last_disconnect_release_the_claim() {
    for reason in ["timeout", "shutdown", "abort"] {
        let f = Fixture::new(true).await;
        let first = f.start(true).await;
        if reason == "abort" {
            first.abort();
            assert!(first.await.unwrap_err().is_cancelled());
        } else {
            let mut reader = Box::pin(request(f.state.clone(), false, ID, CHAT));
            assert!(futures::poll!(&mut reader).is_pending());
            if reason == "shutdown" {
                f.state.shutdown.send_replace(true);
            } else {
                tokio::time::pause();
                tokio::time::advance(Duration::from_secs(91)).await;
                tokio::time::resume();
            }
            let outcome = tokio::time::timeout(Duration::from_secs(5), reader)
                .await
                .unwrap();
            assert_eq!(outcome.0, StatusCode::BAD_GATEWAY);
            first.await.unwrap();
        }
        assert_eq!(f.provider.counts(), (1, 0));
        assert!(f.state.store.ready_notification_ids().unwrap().is_empty());
        if reason == "shutdown" {
            f.state.store.recover_translations().unwrap();
            assert_eq!(
                f.state
                    .store
                    .claim_translation()
                    .unwrap()
                    .unwrap()
                    .message_id,
                ID
            );
        } else {
            f.check_backoff(true);
        }
        assert_eq!(Arc::strong_count(&f.state), 1);
    }
}

#[tokio::test]
async fn invalid_manual_inputs_cannot_join_an_active_request() {
    let f = Fixture::new(false).await;
    f.state
        .store
        .add_message(&test_outgoing_message("out", 2))
        .unwrap();
    f.state
        .store
        .add_message(&feed_test_message("empty", CHAT, 3))
        .unwrap();
    let first = f.start(false).await;
    for (id, contact) in [
        ("missing", CHAT),
        (ID, "wrong"),
        ("out", CHAT),
        ("empty", CHAT),
    ] {
        let reply = tokio::time::timeout(
            Duration::from_secs(1),
            request(f.state.clone(), false, id, contact),
        )
        .await
        .unwrap();
        assert_eq!(reply.0, StatusCode::BAD_REQUEST);
    }
    settings(&f.state.store, false, None);
    assert_eq!(
        request(f.state.clone(), false, ID, CHAT).await.0,
        StatusCode::CONFLICT
    );
    first.abort();
    assert!(first.await.unwrap_err().is_cancelled());
    assert_eq!(f.provider.counts(), (1, 0));
}

#[tokio::test]
async fn fresh_style_can_finish_after_the_obsolete_worker_returns() {
    let f = Fixture::new(true).await;
    let old = f.start(true).await;
    settings(&f.state.store, true, Some("formal"));
    let fresh = f.start(false).await;
    // The semaphore releases detection requests in arrival order.
    f.provider.release.add_permits(1);
    old.await.unwrap();
    assert!(f.state.store.ready_notification_ids().unwrap().is_empty());
    f.provider.release.add_permits(1);
    assert_eq!(fresh.await.unwrap().0, StatusCode::OK);
    assert_eq!(f.provider.counts(), (2, 2));
    assert_eq!(f.state.store.ready_notification_ids().unwrap(), [ID]);
    f.check_backoff(false);
}

#[tokio::test]
async fn a_reader_resuming_only_after_logout_never_receives_the_previous_result() {
    let f = Fixture::new(false).await;
    let first = f.start(false).await;
    let mut reader = Box::pin(request(f.state.clone(), false, ID, CHAT));
    assert!(futures::poll!(&mut reader).is_pending());
    f.provider.release.add_permits(1);
    assert_eq!(first.await.unwrap().0, StatusCode::OK);
    let response = logout(State(f.state.clone())).await.into_response();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(reader.await.0, StatusCode::CONFLICT);
}
