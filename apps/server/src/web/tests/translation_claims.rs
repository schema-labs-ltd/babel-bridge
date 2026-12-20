//! Pause the second local provider response while a worker loses ownership.
use super::*;
use crate::incoming::translate_next;
use crate::storage::TranslationTarget;
use std::sync::atomic::AtomicUsize;
use tokio::sync::Notify;

const CHAT: &str = "chat@example.test";
const ID: &str = "hola";

fn seed(store: &MessageStore) {
    store.upsert_contact(CHAT, None, None, None, 1).unwrap();
    store
        .update_conversation_settings(
            CHAT,
            &ConversationSettings {
                translation_enabled: true,
                ..Default::default()
            },
        )
        .unwrap();
    let mut message = feed_test_message(ID, CHAT, 1);
    message.original_text = Some(ID.into());
    store
        .add_message_with_notification(&message, Some(true))
        .unwrap();
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum During {
    Unchanged,
    Edited,
    Manual,
    Logout,
    LogoutAndFail,
    FailedLogout,
    AccountingFailure,
    ManualEdit,
    ManualLogout,
}

async fn delayed_response(during: During) {
    let ready = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let calls = Arc::new(AtomicUsize::new(0));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/responses", listener.local_addr().unwrap());
    let mock = Router::new().route(
        "/responses",
        post({
            let (ready, release, calls) = (ready.clone(), release.clone(), calls.clone());
            move |Json(body): Json<serde_json::Value>| {
                let (ready, release, calls) = (ready.clone(), release.clone(), calls.clone());
                async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    let text = if body["instructions"]
                        .as_str()
                        .unwrap()
                        .contains("Detect the language")
                    {
                        r#"{"language":"Spanish","isTargetLanguage":false}"#
                    } else {
                        ready.notify_one();
                        release.notified().await;
                        if during == During::LogoutAndFail {
                            return StatusCode::BAD_REQUEST.into_response();
                        }
                        "hello"
                    };
                    Json(serde_json::json!({
                        "status":"completed",
                        "output":[{"type":"message","content":[{"type":"output_text","text":text}]}],
                        "usage":{"input_tokens":7,"output_tokens":2}
                    })).into_response()
                }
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
    seed(&state.store);
    let worker = tokio::spawn({
        let state = state.clone();
        async move {
            if matches!(during, During::ManualEdit | During::ManualLogout) {
                let response = translate_message(
                    State(state),
                    Json(TranslateMessageRequest {
                        text: ID.into(),
                        message_id: ID.into(),
                        contact_id: CHAT.into(),
                    }),
                )
                .await
                .into_response();
                assert_eq!(response.status(), StatusCode::CONFLICT);
            } else {
                assert!(translate_next(&state).await.unwrap());
            }
        }
    });
    tokio::time::timeout(Duration::from_secs(5), ready.notified())
        .await
        .unwrap();
    match during {
        During::Unchanged => {}
        During::Edited | During::ManualEdit => {
            let mut edit = feed_test_message("adios", CHAT, 2);
            edit.id = ID.into();
            edit.original_text = Some("adios".into());
            state.store.record_message_edit(&edit, 42).unwrap().unwrap();
        }
        During::Manual => {
            state
                .store
                .finish_translation(
                    TranslationTarget::Manual(ID),
                    Some("manual"),
                    "Spanish",
                    true,
                    Some(ID),
                    0,
                )
                .unwrap()
                .unwrap();
        }
        During::Logout | During::LogoutAndFail | During::ManualLogout => {
            let response = logout(State(state.clone())).await.into_response();
            assert_eq!(response.status(), StatusCode::OK);
            seed(&state.store);
        }
        During::FailedLogout => {
            let db = rusqlite::Connection::open(dir.join("messages.db")).unwrap();
            db.execute_batch(
                "CREATE TRIGGER test_logout_failure BEFORE DELETE ON pending_notifications
                BEGIN SELECT RAISE(ABORT,'unavailable'); END;",
            )
            .unwrap();
            let response = logout(State(state.clone())).await.into_response();
            assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
        }
        During::AccountingFailure => {
            let db = rusqlite::Connection::open(dir.join("messages.db")).unwrap();
            db.execute_batch(
                "CREATE TRIGGER test_usage_failure BEFORE INSERT ON translation_usage
                BEGIN SELECT RAISE(ABORT,'unavailable'); END;",
            )
            .unwrap();
        }
    }
    let replacement = state.store.claim_translation().unwrap();
    assert_eq!(
        replacement.is_some(),
        matches!(
            during,
            During::Edited
                | During::Logout
                | During::LogoutAndFail
                | During::ManualEdit
                | During::ManualLogout
        )
    );
    let mut events = state.broadcast_tx.subscribe();
    release.notify_one();
    tokio::time::timeout(Duration::from_secs(5), worker)
        .await
        .unwrap()
        .unwrap();
    server.abort();
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    let usage = state.store.get_global_usage().unwrap();
    let billed = matches!(
        during,
        During::Unchanged
            | During::Edited
            | During::Manual
            | During::ManualEdit
            | During::FailedLogout
    );
    assert_eq!(usage.input_tokens, if billed { 14 } else { 0 });
    assert_eq!(usage.output_tokens, if billed { 4 } else { 0 });
    let saved = state.store.get_message_by_id(ID).unwrap().unwrap();
    if matches!(
        during,
        During::Unchanged | During::AccountingFailure | During::FailedLogout
    ) {
        assert_eq!(saved.translated_text.as_deref(), Some("hello"));
        assert_eq!(state.store.ready_notification_ids().unwrap(), [ID]);
        let WebSocketEvent::MessageUpdated { message } = events.try_recv().unwrap() else {
            panic!("expected translation update")
        };
        assert_eq!(message.translated_text, saved.translated_text);
    } else if let Some(claim) = replacement {
        assert!(state.store.translation_input(&claim).unwrap().is_some());
        assert!(state.store.ready_notification_ids().unwrap().is_empty());
        assert!(saved.translated_text.is_none());
    } else {
        assert_eq!(saved.translated_text.as_deref(), Some("manual"));
    }
    assert!(matches!(
        events.try_recv(),
        Err(broadcast::error::TryRecvError::Empty)
    ));
    assert!(state.store.claim_translation().unwrap().is_none());
    drop(state);
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn same_account_billing_and_publication_follow_worker_outcomes() {
    for during in [
        During::Unchanged,
        During::Edited,
        During::Manual,
        During::AccountingFailure,
    ] {
        delayed_response(during).await;
    }
}

#[tokio::test]
async fn logout_excludes_late_success_and_failure_from_the_next_account() {
    for during in [During::Logout, During::LogoutAndFail] {
        delayed_response(during).await;
    }
}

#[tokio::test]
async fn manual_translation_rejects_late_results_after_edit_or_logout() {
    for during in [During::ManualEdit, During::ManualLogout] {
        delayed_response(during).await;
    }
}

#[tokio::test]
async fn failed_logout_allows_the_original_claim_to_finish_and_release_the_alert() {
    delayed_response(During::FailedLogout).await;
}
