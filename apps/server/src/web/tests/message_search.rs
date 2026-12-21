use super::*;
use serde_json::{json, Value};

const SEARCH: &str = "/api/message-search";
const CONTEXT: &str = "/api/message-context";
const CHAT: &str = "family@g.us";

fn request(path: &str, body: Value) -> HttpRequest<Body> {
    HttpRequest::post(path)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::AUTHORIZATION, "Bearer sample")
        .body(Body::from(body.to_string()))
        .unwrap()
}

async fn post(app: &Router, path: &str, body: Value, expected: StatusCode) -> Value {
    let response = app.clone().oneshot(request(path, body)).await.unwrap();
    assert_eq!(response.status(), expected);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let bytes = axum::body::to_bytes(response.into_body(), 100_000)
        .await
        .unwrap();
    if bytes.is_empty() {
        return Value::Null;
    }
    serde_json::from_slice(&bytes).unwrap()
}

fn query() -> Value {
    json!({"query":"   PHOTOS from Yesterday  "})
}

fn target() -> Value {
    json!({"contactId":CHAT,"messageId":"FAKE-F2","timestamp":2,"query":"  photos from yesterday "})
}

#[tokio::test]
async fn older_group_message_and_exact_neighbors_are_read_only_and_revision_checked() {
    let (state, dir) = test_state(Some("test"));
    state
        .auth_tokens
        .write()
        .await
        .insert("sample".into(), i64::MAX);
    let store = &state.store;
    store
        .upsert_contact(CHAT, Some("Family"), None, Some("group"), 1)
        .unwrap();
    let mut message = feed_test_message("FAKE-F2", CHAT, 2);
    let text = "Morning! Photos from yesterday coming soon.";
    message.original_text = Some(text.into());
    message.content_json = json!({"type":"text","body":text}).to_string();
    store
        .add_message(&feed_test_message("FAKE-F1", CHAT, 1))
        .unwrap();
    store
        .add_message_with_notification(&message, Some(false))
        .unwrap();
    store
        .add_message(&feed_test_message("FAKE-F3", CHAT, 3))
        .unwrap();
    let app = create_router(state.clone());
    let hit = post(&app, SEARCH, query(), StatusCode::OK).await;
    assert_eq!(
        hit,
        json!({"matches":[{"contactId":CHAT,"messageId":"FAKE-F2",
        "timestamp":2,"editedAtMs":null,"source":"original","excerpt":text}],"nextCursor":null})
    );
    let view = post(&app, CONTEXT, target(), StatusCode::OK).await;
    let lines = view["messages"].as_array().unwrap();
    assert_eq!(
        lines
            .iter()
            .map(|line| line["messageId"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["FAKE-F1", "FAKE-F2", "FAKE-F3"]
    );
    assert_eq!(lines[1]["senderName"], "Tester");
    assert_eq!(store.total_unread_count().unwrap(), 1);
    assert!(store.pending_read_receipts(1_000).unwrap().is_empty());
    assert_eq!(store.ready_notification_ids().unwrap(), ["FAKE-F2"]);
    assert!(store.claim_translation().unwrap().is_none());

    for (key, value) in [
        ("timestamp", json!(3)),
        ("contactId", json!("other@g.us")),
        ("editedAtMs", json!(1)),
    ] {
        let mut wrong = target();
        wrong[key] = value;
        post(&app, CONTEXT, wrong, StatusCode::NOT_FOUND).await;
    }
    message.content_json =
        json!({"type":"text","body":"Changed photos from yesterday."}).to_string();
    message.original_text = Some("Changed photos from yesterday.".into());
    store.record_message_edit(&message, 100).unwrap().unwrap();
    post(&app, CONTEXT, target(), StatusCode::NOT_FOUND).await;
    let edited = post(&app, SEARCH, query(), StatusCode::OK).await;
    assert_eq!(edited["matches"][0]["editedAtMs"], 100);
    assert_eq!(
        edited["matches"][0]["excerpt"],
        "Changed photos from yesterday."
    );
    let mut revised = target();
    revised["editedAtMs"] = json!(100);
    post(&app, CONTEXT, revised.clone(), StatusCode::OK).await;
    store.delete_message("FAKE-F2").unwrap();
    post(&app, CONTEXT, revised, StatusCode::NOT_FOUND).await;
    assert_eq!(
        post(&app, SEARCH, query(), StatusCode::OK).await["matches"],
        json!([])
    );
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn saved_reads_accept_only_small_authenticated_json_and_return_safe_errors() {
    let (state, dir) = test_state(Some("test"));
    let app = create_router(state.clone());
    for (path, payload) in [(SEARCH, query()), (CONTEXT, target())] {
        post(&app, path, payload, StatusCode::UNAUTHORIZED).await;
        let response = app.clone().oneshot(empty_request(path)).await.unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }
    state
        .auth_tokens
        .write()
        .await
        .insert("sample".into(), i64::MAX);
    for path in [SEARCH, CONTEXT] {
        let get = HttpRequest::get(path)
            .header(header::AUTHORIZATION, "Bearer sample")
            .body(Body::empty())
            .unwrap();
        let response = app.clone().oneshot(get).await.unwrap();
        assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);
    }
    for invalid in [
        json!({"query":"  "}),
        json!({"query":42}),
        json!({"query":"🌲".repeat(121)}),
        json!({"query":format!("{}secret"," ".repeat(4100))}),
        json!({"query":"secret","limit":1000}),
        json!({"query":"secret","cursor":{"timestamp":1,"messageId":"id","limit":2}}),
        json!({"query":"secret","cursor":{"timestamp":1,"messageId":""}}),
        json!({"query":"secret","cursor":{"timestamp":1,"messageId":"x".repeat(513)}}),
        json!({"query":"secret","cursor":{"timestamp":1,"boundary":"!!"}}),
        json!({"query":"secret","cursor":{"timestamp":1,"boundary":"eA"}}),
        json!({"query":"secret","cursor":{"timestamp":1,"boundary":"A".repeat(700)}}),
        json!({"query":"secret","cursor":{"timestamp":1,"messageId":"x","boundary":""}}),
    ] {
        assert_eq!(
            post(&app, SEARCH, invalid, StatusCode::BAD_REQUEST).await,
            json!({"error":"invalid_search"})
        );
    }
    for (field, value) in [
        ("contactId", json!(" ")),
        ("query", json!("x".repeat(121))),
        ("extra", json!("secret")),
        ("messageId", json!("bad\nvalue")),
    ] {
        let mut invalid = target();
        invalid[field] = value;
        assert_eq!(
            post(&app, CONTEXT, invalid, StatusCode::BAD_REQUEST).await,
            json!({"error":"invalid_target"})
        );
    }
    post(
        &app,
        SEARCH,
        json!({"query":"🌲".repeat(120)}),
        StatusCode::OK,
    )
    .await;
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test(start_paused = true)]
async fn waiting_on_shared_search_capacity_times_out_or_can_be_abandoned() {
    let (state, dir) = test_state(None);
    let app = create_router(state.clone());
    let held = state.store.hold_search_slots();
    for (path, payload) in [(SEARCH, query()), (CONTEXT, target())] {
        let mut waiting = Box::pin(app.clone().oneshot(request(path, payload.clone())));
        assert!(futures::poll!(&mut waiting).is_pending());
        drop(waiting);
        assert_eq!(
            post(&app, path, payload, StatusCode::SERVICE_UNAVAILABLE).await,
            json!({"error":"search_unavailable"})
        );
    }
    drop(held);
    let _slots = state.store.hold_search_slots();
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn expiry_or_logout_while_queued_cannot_return_a_snapshot() {
    for password in [Some("test"), None] {
        let (state, dir) = test_state(password);
        state
            .auth_tokens
            .write()
            .await
            .insert("sample".into(), i64::MAX);
        let app = create_router(state.clone());
        let held = state.store.hold_search_slots();
        let mut search = Box::pin(post(&app, SEARCH, query(), StatusCode::UNAUTHORIZED));
        let mut context = Box::pin(post(&app, CONTEXT, target(), StatusCode::UNAUTHORIZED));
        assert!(futures::poll!(&mut search).is_pending());
        assert!(futures::poll!(&mut context).is_pending());
        if password.is_some() {
            state.auth_tokens.write().await.insert("sample".into(), 0);
        } else {
            assert_eq!(
                app.clone()
                    .oneshot(request("/api/logout", json!({})))
                    .await
                    .unwrap()
                    .status(),
                StatusCode::OK
            );
        }
        state
            .store
            .upsert_contact(CHAT, None, None, None, 1)
            .unwrap();
        state
            .store
            .add_message(&feed_test_message("new", CHAT, 1))
            .unwrap();
        drop(held);
        assert!(search.await.is_null());
        assert!(context.await.is_null());
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[tokio::test]
async fn only_addressable_messages_can_be_hits_or_context_lines() {
    let (state, dir) = test_state(None);
    let app = create_router(state.clone());
    let bad_chat = "c".repeat(513);
    let bad_id = "x".repeat(513);
    for chat in [CHAT, bad_chat.as_str()] {
        state
            .store
            .upsert_contact(chat, None, None, None, 0)
            .unwrap();
    }
    for i in 0..19 {
        state
            .store
            .add_message(&feed_test_message(&format!("phrase-{i}"), CHAT, 10 + i))
            .unwrap();
    }
    for (id, chat, timestamp) in [
        ("wrong-chat", bad_chat.as_str(), 9),
        (&*bad_id, CHAT, 8),
        ("bad\nid", CHAT, 7),
        ("  ", CHAT, 6),
        ("twentieth", CHAT, 5),
        ("older", CHAT, 4),
    ] {
        let mut item = feed_test_message(id, chat, timestamp);
        item.original_text = Some("phrase".to_owned());
        state.store.add_message(&item).unwrap();
    }
    let page = post(&app, SEARCH, json!({"query":"phrase"}), StatusCode::OK).await;
    assert_eq!(page["matches"].as_array().unwrap().len(), 20);
    assert_eq!(page["matches"][19]["messageId"], "twentieth");
    let next = post(
        &app,
        SEARCH,
        json!({"query":"phrase","cursor":page["nextCursor"]}),
        StatusCode::OK,
    )
    .await;
    assert_eq!(next["matches"][0]["messageId"], "older");
    let context = post(
        &app,
        CONTEXT,
        json!({"contactId":CHAT,"messageId":"twentieth","timestamp":5}),
        StatusCode::OK,
    )
    .await;
    assert_eq!(context["messages"][2]["messageId"], "phrase-0");
    assert_eq!(context["earlierIncomplete"], false);
    assert_eq!(context["laterIncomplete"], false);
    std::fs::remove_dir_all(dir).unwrap();
}
