//! Bind style context and suggestions to the same incoming message throughout the request.
use super::*;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};

const CONTACT: &str = "123@s.whatsapp.net";
const CONTACT_DEVICE: &str = "123:4@s.whatsapp.net";

#[derive(Clone, Copy, Debug)]
enum Case {
    Text,
    Caption,
    Missing,
    WrongChat,
    Outgoing,
    Edit,
    SameTextEdit,
    Delete,
    Replace,
    Unrelated,
    ChangedDuringFirstProfile,
    FailedFirstProfile,
    ChangedDuringContactProfile,
    StyledReply,
    Revoked,
    Empty,
    CaptionReplaced,
}

fn update_during_model_call(case: Case, state: &AppState, mut source: StoredMessage, index: usize) {
    match case {
        Case::ChangedDuringFirstProfile | Case::FailedFirstProfile if index == 1 => {
            assert!(state.store.delete_message(&source.id).unwrap());
        }
        Case::ChangedDuringContactProfile if index == 2 => {
            assert!(state.store.delete_message(&source.id).unwrap());
        }
        Case::Edit | Case::SameTextEdit => {
            let text = if matches!(case, Case::Edit) {
                "revised"
            } else {
                "selected"
            };
            source.original_text = Some(text.into());
            source.content_json = json!({"type":"text","body":text}).to_string();
            assert!(state
                .store
                .record_message_edit(&source, 42)
                .unwrap()
                .is_some());
        }
        Case::Delete | Case::Replace | Case::CaptionReplaced => {
            assert!(state.store.delete_message(&source.id).unwrap());
            if matches!(case, Case::Replace) {
                state
                    .store
                    .add_message(&feed_test_message("selected", "other@g.us", 100))
                    .unwrap();
            } else if matches!(case, Case::CaptionReplaced) {
                source.content_json = json!({"type":"image","caption":"new caption"}).to_string();
                state.store.add_message(&source).unwrap();
            }
        }
        Case::Unrelated => state
            .store
            .add_message(&feed_test_message("arrival", CONTACT, 101))
            .unwrap(),
        _ => {}
    }
}

async fn exercise(case: Case) -> (Value, usize, u32) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/responses", listener.local_addr().unwrap());
    let dir = std::env::temp_dir().join(format!("ai-reply-fixture-{}", uuid::Uuid::new_v4()));
    let state = AppState::new(
        MessageStore::new(&dir).unwrap(),
        PathBuf::from("../web/public"),
        dir.clone(),
        Some(Arc::new(TranslationService::new_with_api_url(url))),
        None,
        None,
    );
    for chat in [CONTACT, "other@g.us"] {
        state
            .store
            .upsert_contact(chat, None, None, None, 0)
            .unwrap();
    }
    let mut source = feed_test_message("selected", CONTACT, 100);
    source.is_from_me = matches!(case, Case::Outgoing);
    source.original_text = Some("selected".into());
    if matches!(case, Case::Caption | Case::CaptionReplaced) {
        source.content_type = "Image".into();
        source.original_text = None;
        source.content_json = json!({"type":"image","caption":"selected"}).to_string();
    }
    if matches!(case, Case::Revoked) {
        source.content_json = json!({"type":"revoked"}).to_string();
    }
    if matches!(case, Case::Empty) {
        source.content_json = json!({"type":"text","body":" "}).to_string();
        source.original_text = None;
    }
    if matches!(
        case,
        Case::ChangedDuringFirstProfile
            | Case::ChangedDuringContactProfile
            | Case::StyledReply
            | Case::FailedFirstProfile
    ) {
        let mut sample = feed_test_message("outgoing", CONTACT, 81);
        sample.is_from_me = true;
        state.store.add_message(&sample).unwrap();
    }
    if !matches!(case, Case::Missing) {
        state.store.add_message(&source).unwrap();
    }

    // Change the database while the request is in flight. Never call a real model.
    let calls = Arc::new(AtomicUsize::new(0));
    let count = calls.clone();
    let mock_state = state.clone();
    let respond = move || {
        let state = mock_state.clone();
        let count = count.clone();
        let message = source.clone();
        async move {
            let index = count.fetch_add(1, Ordering::Relaxed) + 1;
            update_during_model_call(case, &state, message, index);
            if matches!(case, Case::FailedFirstProfile) {
                return Json(json!({"status":"completed","output":"malformed profile"}));
            }
            Json(json!({
                "status":"completed",
                "output":[{"type":"message","content":[{"type":"output_text","text":"synthetic reply"}]}],
                "usage":{"input_tokens":23,"input_tokens_details":{"cached_tokens":3},"output_tokens":4}
            }))
        }
    };
    let model = Router::new().route("/responses", post(respond));
    let server = tokio::spawn(async move { axum::serve(listener, model).await.unwrap() });
    let chat = if matches!(case, Case::WrongChat) {
        "other@g.us"
    } else {
        CONTACT_DEVICE
    };
    let request = HttpRequest::builder()
        .method("POST")
        .uri("/api/ai-reply")
        .header("content-type", "application/json")
        .body(Body::from(
            json!({"contactId":chat,"messageId":"selected"}).to_string(),
        ))
        .unwrap();
    let response = tokio::time::timeout(
        Duration::from_secs(5),
        create_router(state.clone()).oneshot(request),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let payload: Value = serde_json::from_slice(
        &axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    server.abort();
    let _ = server.await;
    let usage = state.store.get_global_usage().unwrap();
    let charged = state.store.get_conversation_usage(CONTACT).unwrap();
    assert_eq!(usage.input_tokens, charged.input_tokens, "{case:?}");
    let completed = if matches!(case, Case::FailedFirstProfile) {
        0
    } else {
        calls.load(Ordering::Relaxed) as u32
    };
    assert_eq!(usage.cached_input_tokens, completed * 3, "{case:?}");
    assert_eq!(usage.output_tokens, completed * 4, "{case:?}");
    drop(state);
    std::fs::remove_dir_all(dir).unwrap();
    (payload, calls.load(Ordering::Relaxed), usage.input_tokens)
}

#[tokio::test]
async fn ai_reply_requires_the_same_incoming_chat_before_starting_work() {
    for case in [
        Case::Missing,
        Case::WrongChat,
        Case::Outgoing,
        Case::Revoked,
        Case::Empty,
    ] {
        let (payload, calls, usage) = exercise(case).await;
        assert_eq!((calls, usage), (0, 0), "{case:?}");
        assert_eq!(payload["success"], false);
        assert!(payload["replyText"].is_null());
        assert!(payload["error"].is_string());
    }
}

#[tokio::test]
async fn ai_reply_discards_stale_suggestions_but_accounts_for_completed_work() {
    for case in [
        Case::Edit,
        Case::SameTextEdit,
        Case::Delete,
        Case::Replace,
        Case::CaptionReplaced,
    ] {
        let (payload, calls, usage) = exercise(case).await;
        assert_eq!((calls, usage), (1, 23), "{case:?}");
        assert_eq!(payload["success"], false, "{case:?}");
        assert!(payload["replyText"].is_null());
        assert!(!payload.to_string().contains("synthetic reply"));
        assert!(payload["error"]
            .as_str()
            .is_some_and(|s| s.contains("again")));
    }
}

#[tokio::test]
async fn ai_reply_preserves_aliases_captions_and_unrelated_arrivals() {
    for case in [Case::Text, Case::Caption, Case::Unrelated] {
        let (payload, calls, usage) = exercise(case).await;
        assert_eq!((calls, usage), (1, 23), "{case:?}");
        assert_eq!(payload["success"], true, "{case:?}");
        assert_eq!(payload["replyText"], "synthetic reply");
    }
}

#[tokio::test]
async fn ai_reply_stops_after_the_source_changes_during_style_analysis() {
    for (case, expected, success) in [
        (Case::ChangedDuringFirstProfile, 1, false),
        (Case::ChangedDuringContactProfile, 2, false),
        (Case::StyledReply, 3, true),
    ] {
        let (payload, calls, usage) = exercise(case).await;
        assert_eq!(calls, expected, "{case:?}");
        assert_eq!(usage, expected as u32 * 23, "{case:?}");
        assert_eq!(payload["success"], success, "{case:?}");
        assert_eq!(payload["replyText"].is_string(), success, "{case:?}");
    }
}

#[tokio::test]
async fn ai_reply_stops_on_an_invalid_first_profile_even_if_source_is_deleted() {
    let (payload, calls, usage) = exercise(Case::FailedFirstProfile).await;
    assert_eq!((calls, usage), (1, 0));
    assert_eq!(payload["success"], false);
    assert!(payload["replyText"].is_null());
    assert!(!payload.to_string().contains("malformed profile"));
}
