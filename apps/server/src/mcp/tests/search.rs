use super::*;

const FRIEND: &str = "123@s.whatsapp.net";
const GROUP: &str = "group@g.us";

fn server(state: &Arc<AppState>, read: bool) -> WhatsAppMcpServer {
    WhatsAppMcpServer::new(state.clone(), McpPermissions { read, send: false })
}

async fn search(server: &WhatsAppMcpServer, args: Value) -> Value {
    server
        .handle_search_messages(args)
        .await
        .unwrap()
        .structured_content
        .unwrap()
}

#[tokio::test]
async fn search_pages_are_ordered_across_contacts_without_modifying_any_table() {
    let fixture = FeedFixture::new();
    let store = &fixture.state.store;
    for chat in [FRIEND, GROUP] {
        store.upsert_contact(chat, None, None, None, 100).unwrap();
    }
    for (id, chat, timestamp, incoming) in [
        ("a", FRIEND, 10, false),
        ("b", GROUP, 10, true),
        ("c", FRIEND, 20, true),
        ("d", GROUP, 20, false),
        ("e", GROUP, 30, true),
    ] {
        let mut message = extension_message(id, chat, timestamp, incoming);
        message.original_text = Some("RÉSUMÉ: 100%_ready".into());
        store.add_message(&message).unwrap();
    }
    let before = feed_database_snapshot(&fixture.dir);
    let reader = server(&fixture.state, true);
    let page = search(
        &reader,
        json!({"query":"  RÉSUMÉ: 100%_  ", "limit":2, "cursor":1}),
    )
    .await;
    let messages = page["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[0]["id"], "d");
    assert_eq!(messages[1]["id"], "c");
    assert_eq!(page["query"], "résumé: 100%_");
    assert_eq!(page["totalMatched"], 5);
    assert_eq!(page["truncated"], true);
    assert_eq!(page["nextCursor"], 3);
    for (args, expected) in [
        (
            json!({"query":"BONJOUR","direction":"incoming","after_timestamp":10,"before_timestamp":20}),
            vec!["b"],
        ),
        (
            json!({"query":"synthetic","direction":"outgoing"}),
            vec!["d", "a"],
        ),
        (
            json!({"query":"hello","contact_id":"123:7@s.whatsapp.net"}),
            vec!["c", "a"],
        ),
        (json!({"query":"%_x"}), vec![]),
    ] {
        let page = search(&reader, args).await;
        assert_eq!(page["totalMatched"], expected.len());
        let ids: Vec<_> = page["messages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, expected);
        assert_eq!(page["truncated"], false);
        assert!(page["nextCursor"].is_null());
    }
    let beyond = search(&reader, json!({"query":"résumé","cursor":u64::MAX})).await;
    assert_eq!(beyond["totalMatched"], 5);
    assert_eq!(beyond["messages"], json!([]));
    assert!(beyond["nextCursor"].is_null());
    assert_eq!(feed_database_snapshot(&fixture.dir), before);
}

#[tokio::test]
async fn search_keeps_text_and_reply_context_without_exposing_or_matching_media() {
    let fixture = FeedFixture::new();
    let store = &fixture.state.store;
    store.upsert_contact(FRIEND, None, None, None, 100).unwrap();
    let mut item = extension_message("a", FRIEND, 10, true);
    item.content_type = "image".into();
    item.original_text = None;
    let reply = json!({"message_id":"quoted","body":"A question","from_me":true});
    let content = json!({"type":"image","caption":"Photo","body":"冬の旅 🏔","media_data":"SyntheticInlineAttachment".repeat(5000),"reply_context":reply});
    item.content_json = content.to_string();
    item.content = Some(content);
    store.add_message(&item).unwrap();
    let reader = server(&fixture.state, true);
    let page = search(&reader, json!({"query":"冬の旅 🏔"})).await;
    assert_eq!(page["totalMatched"], 1);
    let message = &page["messages"][0];
    assert_eq!(message["originalText"], "冬の旅 🏔");
    assert_eq!(message["translatedText"], "bonjour");
    assert_eq!(message["text"], "bonjour");
    assert_eq!(message["replyContext"], reply);
    assert_eq!(message["contentType"], "image");
    assert!(!page.to_string().contains("SyntheticInlineAttachment"));
    let none = search(&reader, json!({"query":"SyntheticInlineAttachment"})).await;
    assert_eq!(none["totalMatched"], 0);
}

#[tokio::test]
async fn search_requires_read_scope_and_valid_inputs_even_for_empty_stores() {
    let fixture = FeedFixture::new();
    let denied = server(&fixture.state, false);
    assert!(denied
        .handle_search_messages(json!({"query":"test"}))
        .await
        .is_err());
    let reader = server(&fixture.state, true);
    for args in [
        json!({}),
        json!({"query":" "}),
        json!({"query":"hello","contact_id":"missing@g.us"}),
    ] {
        let err = reader.handle_search_messages(args).await.unwrap_err();
        assert_eq!(err.code, rmcp::model::ErrorCode::INVALID_PARAMS);
    }
}
