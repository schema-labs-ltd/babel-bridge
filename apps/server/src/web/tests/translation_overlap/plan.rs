//! Separate barriers for detection and translation, with a local plan model list.
use super::*;
use crate::chatgpt::ChatGptAuth;
use axum::routing::get;
use tokio::sync::mpsc;

#[derive(Clone)]
struct Mock {
    sent: mpsc::UnboundedSender<(bool, String)>,
    release: Arc<Semaphore>,
    failures: Arc<AtomicUsize>,
}

async fn models_for_plan(State(mock): State<Mock>) -> impl IntoResponse {
    if mock
        .failures
        .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1))
        .is_ok()
    {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    Json(json!({"models":[
        {"slug":"A","visibility":"list"},
        {"slug":"B","visibility":"list"}
    ]}))
    .into_response()
}

async fn plan_response(State(mock): State<Mock>, Json(body): Json<Value>) -> impl IntoResponse {
    let detection = body["instructions"]
        .as_str()
        .unwrap()
        .contains("Detect the language");
    mock.sent
        .send((detection, body["model"].as_str().unwrap().to_owned()))
        .unwrap();
    mock.release.acquire().await.unwrap().forget();
    let text = if detection {
        r#"{"language":"Spanish","isTargetLanguage":false}"#
    } else {
        "hello"
    };
    let event = json!({
        "type":"response.completed",
        "response": {
            "status":"completed",
            "output":[{"type":"message","content":[{"type":"output_text","text":text}]}],
            "usage":{"input_tokens":10,"output_tokens":2}
        }
    });
    (
        [("content-type", "text/event-stream")],
        format!("data: {event}\n\n"),
    )
}

struct Plan {
    state: Arc<AppState>,
    auth: Arc<ChatGptAuth>,
    calls: mpsc::UnboundedReceiver<(bool, String)>,
    release: Arc<Semaphore>,
    failures: Arc<AtomicUsize>,
    server: tokio::task::JoinHandle<()>,
    dir: PathBuf,
}

impl Plan {
    async fn new(models: &[&str], failures: usize) -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let release = Arc::new(Semaphore::new(0));
        let failures = Arc::new(AtomicUsize::new(failures));
        let (sent, calls) = mpsc::unbounded_channel();
        let server = Router::new()
            .route("/models", get(models_for_plan))
            .route("/responses", post(plan_response))
            .with_state(Mock {
                sent,
                release: release.clone(),
                failures: failures.clone(),
            });
        let server = tokio::spawn(async move { axum::serve(listener, server).await.unwrap() });
        let (_, dir) = test_state(None);
        let mut auth = ChatGptAuth::signed_in_for_test(&dir, "local-only", models);
        auth.models_url = Some(format!("{base}/models"));
        let auth = Arc::new(auth);
        let service = TranslationService::new_with_api_url(format!("{base}/responses"))
            .with_chatgpt(auth.clone());
        let state = AppState::new(
            MessageStore::new(&dir).unwrap(),
            PathBuf::from("../web/public"),
            dir.clone(),
            Some(Arc::new(service)),
            None,
            None,
        );
        state
            .store
            .upsert_contact(CHAT, None, None, None, 1)
            .unwrap();
        settings(&state.store, true, None);
        seed(&state.store, true);
        Self {
            state,
            auth,
            calls,
            release,
            failures,
            server,
            dir,
        }
    }

    fn start(&self, worker: bool) -> tokio::task::JoinHandle<Reply> {
        tokio::spawn(request(self.state.clone(), worker, ID, CHAT))
    }

    async fn expect_call(&mut self, detection: bool, model: &str) {
        let call = tokio::time::timeout(Duration::from_secs(5), self.calls.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(call, (detection, model.to_owned()));
    }

    fn verify(&mut self, success: bool, sequences: u32) {
        assert!(self.calls.try_recv().is_err());
        let usage = self.state.store.get_global_usage().unwrap();
        assert_eq!(
            (usage.input_tokens, usage.output_tokens),
            (20 * sequences, 4 * sequences)
        );
        let saved = self.state.store.get_message_by_id(ID).unwrap().unwrap();
        assert_eq!(saved.translated_text.as_deref(), success.then_some("hello"));
        assert_eq!(
            self.state
                .store
                .ready_notification_ids()
                .unwrap()
                .contains(&ID.to_owned()),
            success
        );
    }
}

impl Drop for Plan {
    fn drop(&mut self) {
        self.server.abort();
        std::fs::remove_dir_all(&self.dir).unwrap();
    }
}

#[tokio::test]
async fn restored_model_does_not_validate_mixed_calls_or_reuse_their_result() {
    let mut p = Plan::new(&["A", "B"], 0).await;
    let mut events = p.state.broadcast_tx.subscribe();
    let worker = p.start(true);
    p.expect_call(true, "A").await;
    let mut reader = Box::pin(request(p.state.clone(), false, ID, CHAT));
    assert!(futures::poll!(&mut reader).is_pending());
    p.auth.set_model(Some("B".into())).unwrap();
    p.release.add_permits(1);
    p.expect_call(false, "B").await;
    p.auth.set_model(Some("A".into())).unwrap();

    let fresh = p.start(false);
    p.expect_call(true, "A").await;
    p.release.add_permits(1);
    worker.await.unwrap();
    assert_eq!(reader.await.0, StatusCode::CONFLICT);
    assert!(events.try_recv().is_err());
    p.verify(false, 1);
    p.release.add_permits(1);
    p.expect_call(false, "A").await;
    p.release.add_permits(1);
    assert_eq!(fresh.await.unwrap().0, StatusCode::OK);
    p.verify(true, 2);
    assert!(matches!(
        events.try_recv(),
        Ok(WebSocketEvent::MessageUpdated { .. })
    ));
    assert!(events.try_recv().is_err());
}

#[tokio::test]
async fn new_sign_in_or_sign_out_rejects_even_a_delayed_subscriber() {
    for retired in [true, false] {
        for sign_out in [true, false] {
            let mut p = Plan::new(&["A"], 0).await;
            let first = p.start(true);
            p.expect_call(true, "A").await;
            let mut reader = Box::pin(request(p.state.clone(), false, ID, CHAT));
            assert!(futures::poll!(&mut reader).is_pending());
            p.release.add_permits(1);
            p.expect_call(false, "A").await;
            if retired {
                p.release.add_permits(1);
                first.await.unwrap();
                if sign_out {
                    p.auth.sign_out().await.unwrap();
                } else {
                    p.auth.simulate_session_save(true);
                }
            } else {
                if sign_out {
                    p.auth.sign_out().await.unwrap();
                } else {
                    p.auth.simulate_session_save(true);
                }
                p.release.add_permits(1);
                first.await.unwrap();
                let db = rusqlite::Connection::open(p.dir.join("messages.db")).unwrap();
                let retry: bool = db.query_row(
                    "SELECT status='pending' AND attempts=1 AND retry_at>0 AND claim_token IS NULL
                    FROM translation_jobs WHERE message_id=?",
                    [ID], |r|r.get(0)).unwrap();
                assert!(retry);
            }
            assert_eq!(reader.await.0, StatusCode::CONFLICT);
            p.verify(retired, 1);
        }
    }
}

#[tokio::test]
async fn ordinary_refresh_and_initial_discovery_still_share_one_result() {
    for models in [&["A", "B"][..], &[]] {
        let mut p = Plan::new(models, 0).await;
        let first = p.start(true);
        p.expect_call(true, "A").await;
        p.auth.simulate_session_save(false);
        p.auth.refresh_models().await.unwrap();
        p.auth.set_model(Some("A".into())).unwrap();
        let mut reader = Box::pin(request(p.state.clone(), false, ID, CHAT));
        assert!(futures::poll!(&mut reader).is_pending());
        p.release.add_permits(1);
        p.expect_call(false, "A").await;
        p.release.add_permits(3);
        first.await.unwrap();
        assert_eq!(reader.await.0, StatusCode::OK);
        p.verify(true, 1);
    }
}

#[tokio::test]
async fn discovery_after_a_fallback_cannot_publish_a_mixed_translation() {
    for (failures, model, expected) in [
        (1, "A", StatusCode::CONFLICT),
        (2, "test-translate", StatusCode::OK),
    ] {
        let mut p = Plan::new(&[], failures).await;
        let first = p.start(false);
        p.expect_call(true, "test-detect").await;
        p.release.add_permits(1);
        p.expect_call(false, model).await;
        assert_eq!(p.failures.load(Ordering::SeqCst), 0);
        p.release.add_permits(1);
        assert_eq!(first.await.unwrap().0, expected);
        p.verify(expected == StatusCode::OK, 1);
    }
}

#[tokio::test]
async fn reauthenticated_worker_owns_the_new_claim_even_when_the_model_is_unchanged() {
    let mut p = Plan::new(&["A"], 0).await;
    let old = p.start(true);
    p.expect_call(true, "A").await;
    let mut reader = Box::pin(request(p.state.clone(), false, ID, CHAT));
    assert!(futures::poll!(&mut reader).is_pending());
    p.release.add_permits(1);
    p.expect_call(false, "A").await;

    p.auth.simulate_session_save(true);
    p.state.store.recover_translations().unwrap();
    let fresh = p.start(true);
    p.expect_call(true, "A").await;
    p.release.add_permits(1);
    old.await.unwrap();
    assert_eq!(reader.await.0, StatusCode::CONFLICT);
    p.verify(false, 1);

    p.release.add_permits(1);
    p.expect_call(false, "A").await;
    p.release.add_permits(1);
    fresh.await.unwrap();
    p.verify(true, 2);
}
