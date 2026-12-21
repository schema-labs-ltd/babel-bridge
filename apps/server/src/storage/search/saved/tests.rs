use super::*;
use crate::storage::tests::{test_message, test_store};
use serde_json::json;

const CHAT: &str = "chat@example.test";

async fn find(store: &MessageStore, query: &str) -> Vec<Hit> {
    store
        .search_saved(query.into(), None)
        .await
        .unwrap()
        .matches
}

fn target(id: &str, query: &str) -> Target {
    Target {
        contact_id: CHAT.into(),
        message_id: id.into(),
        timestamp: 10,
        edited_at_ms: None,
        query: Some(query.into()),
    }
}

#[tokio::test]
async fn only_visible_current_fields_match_and_caption_sources_are_distinct() {
    let (store, dir) = test_store();
    for contact in [CHAT, "status@broadcast"] {
        store.upsert_contact(contact, None, None, None, 0).unwrap();
    }
    let mut status = test_message("private-status", 10);
    status.contact_id = "status@broadcast".into();
    store.add_message(&status).unwrap();
    for (i, (declared, kind)) in [
        ("text", "reVOked"),
        ("revoked", "text"),
        ("reaction", "reaction"),
        ("text", "reaction"),
        ("protocol", "text"),
        ("unknown", "unknown"),
        ("text", "hidden"),
        ("location", "location"),
        ("audio", "audio"),
    ]
    .iter()
    .enumerate()
    {
        let mut msg = test_message(&format!("hidden-{i}"), 10);
        msg.content_type = declared.to_string();
        msg.content_json = json!({"type":kind, "body":"private","caption":"private"}).to_string();
        msg.original_text = Some("private".into());
        msg.translated_text = Some("private".into());
        store.add_message(&msg).unwrap();
    }
    for (id, kind, body, original, translation) in [
        (
            "out",
            "image",
            "Paraguas",
            Some("Umbrella"),
            Some("Paraguas"),
        ),
        ("doc", "document", "Paper", None, None),
        ("film", "VIDEO", "Film", None, None),
        ("words", "text", "Café", Some("Café"), Some("Coffee")),
        ("dup", "text", "Double", Some("Double"), Some("Double")),
    ] {
        let mut msg = test_message(id, 10);
        msg.content_type = kind.to_ascii_lowercase();
        msg.is_from_me = id == "out";
        msg.original_text = original.map(str::to_owned);
        msg.translated_text = translation.map(str::to_owned);
        let field = if kind == "text" { "body" } else { "caption" };
        msg.content_json = json!({"type":kind,field:body,"file_name":"private","media_data":"private","reply_context":{"text":"private"}}).to_string();
        msg.sender_phone = Some("private".into());
        msg.sender_name = Some("private".into());
        store.add_message(&msg).unwrap();
    }
    // Legacy imports can contain missing contacts or corrupt content.
    store.conn.lock().unwrap().execute_batch(r#"
        PRAGMA foreign_keys=OFF;
        INSERT INTO messages(id,contact_id,timestamp,is_from_me,content_type,content_json,original_text)
        VALUES ('no-contact','absent',10,0,'text','{"type":"text","body":"private"}','private'),
               ('corrupt','chat@example.test',10,0,'text','{','private'),
               ('bad-type','chat@example.test',10,0,'text','{"type":"text","body":42}','private');
        PRAGMA foreign_keys=ON;"#).unwrap();

    for (term, id, source) in [
        ("UMBRELLA", "out", "caption"),
        ("PARAGUAS", "out", "translatedCaption"),
        ("paper", "doc", "caption"),
        ("film", "film", "caption"),
        ("CAFÉ", "words", "original"),
        ("coFFee", "words", "translation"),
        ("double", "dup", "original"),
    ] {
        let hits = find(&store, term).await;
        assert_eq!(hits.len(), 1, "{term}");
        assert_eq!((hits[0].message_id.as_str(), hits[0].source), (id, source));
    }
    for term in ["private", "café coffee", "umbrella paraguas"] {
        assert!(find(&store, term).await.is_empty(), "{term}");
    }
    let window = store
        .saved_context(target("out", "paraguas"))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(window.messages.len(), 7);
    assert!(!serde_json::to_string(&window).unwrap().contains("private"));
    assert!(store
        .saved_context(target("hidden-0", "private"))
        .await
        .unwrap()
        .is_none());
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn long_literal_unicode_hit_and_context_keep_the_actual_matching_window() {
    let (store, dir) = test_store();
    store.upsert_contact(CHAT, None, None, None, 0).unwrap();
    let text = format!(
        "{}ΣΟΣ 🌲 [x] %_* 中{}",
        "İ".repeat(14000),
        "🌞".repeat(14000)
    );
    let mut message = test_message("large", 10);
    message.content_json = json!({"type":"text","body":text}).to_string();
    message.original_text = None;
    store.add_message(&message).unwrap();
    let term = "σος 🌲 [x] %_* 中";
    let hits = find(&store, term).await;
    assert_eq!(hits.len(), 1);
    let part = &hits[0].excerpt;
    assert!(part.chars().count() <= 218 && part.contains("ΣΟΣ 🌲 [x] %_* 中"));
    let window = store
        .saved_context(target("large", term))
        .await
        .unwrap()
        .unwrap();
    let line = window.messages[0].original_text.as_ref().unwrap();
    assert!(line.starts_with('…') && line.ends_with('…') && line.chars().count() <= 1024);
    assert!(line.contains("ΣΟΣ 🌲 [x] %_* 中"));
    assert!(store
        .saved_context(target("large", "gone"))
        .await
        .unwrap()
        .is_none());
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn hidden_rows_consume_scan_budget_and_tied_keys_advance_without_gaps() {
    let (store, dir) = test_store();
    store.upsert_contact(CHAT, None, None, None, 0).unwrap();
    for i in 0..41 {
        store
            .add_message(&test_message(&format!("hit-{i:02}"), 10))
            .unwrap();
    }
    store
        .conn
        .lock()
        .unwrap()
        .execute_batch(
            r#"
        WITH RECURSIVE batch(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM batch WHERE n<1000)
        INSERT INTO messages(id,contact_id,timestamp,is_from_me,content_type,content_json)
        SELECT printf('z%04d',n),'chat@example.test',10,0,'revoked','{"type":"revoked"}' FROM batch;
        INSERT INTO messages(id,contact_id,timestamp,is_from_me,content_type,content_json)
        VALUES ('hit-20-removed','chat@example.test',10,0,'reaction','{"type":"reaction"}');"#,
        )
        .unwrap();
    let page = store.search_saved("hit".into(), None).await.unwrap();
    assert!(page.matches.is_empty());
    assert_eq!(page.next_cursor.as_ref().unwrap().message_id, "z0001");
    let mut cursor = page.next_cursor;
    let mut ids = Vec::new();
    for size in [20, 20, 1] {
        let page = store.search_saved("hit".into(), cursor).await.unwrap();
        assert_eq!(page.matches.len(), size);
        ids.extend(page.matches.into_iter().map(|hit| hit.message_id));
        cursor = page.next_cursor;
        if size == 20 && ids.len() == 20 {
            store.add_message(&test_message("hit-newer", 11)).unwrap();
        }
    }
    assert!(cursor.is_none());
    assert_eq!(
        ids,
        (0..41)
            .rev()
            .map(|i| format!("hit-{i:02}"))
            .collect::<Vec<_>>()
    );
    let window = store
        .saved_context(target("hit-20", "hit"))
        .await
        .unwrap()
        .unwrap();
    let actual = window
        .messages
        .into_iter()
        .map(|line| line.message_id)
        .collect::<Vec<_>>();
    assert_eq!(
        actual,
        (14..=26).map(|i| format!("hit-{i:02}")).collect::<Vec<_>>()
    );
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn unprocessed_audio_needs_an_explicit_voice_marker_to_match_saved_text() {
    let (store, dir) = test_store();
    store.upsert_contact(CHAT, None, None, None, 0).unwrap();
    for (id, declared, flag, marker) in [
        ("named", "Voice Note", "is_voice_note", json!(null)),
        ("snake", "Audio", "is_voice_note", json!(true)),
        ("camel", "audio", "isVoiceNote", json!(true)),
        ("ordinary", "audio", "isVoiceNote", json!(false)),
        ("number", "audio", "is_voice_note", json!(1)),
        ("string", "audio", "isVoiceNote", json!("true")),
        ("blank", "audio", "is_voice_note", json!(true)),
    ] {
        let mut msg = test_message(id, 10);
        msg.content_type = declared.into();
        msg.content_json=json!({"type":"auDio",flag:marker,"body":"excluded","caption":"excluded","media_data":"excluded"}).to_string();
        msg.original_text = Some(if id == "blank" { "  " } else { "Transcript" }.into());
        msg.translated_text = Some(if id == "blank" { "\n" } else { "Traduction" }.into());
        store.add_message(&msg).unwrap();
    }
    assert!(find(&store, "excluded").await.is_empty());
    for (term, source) in [("transcript", "original"), ("traduction", "translation")] {
        let hits = find(&store, term).await;
        assert_eq!(
            hits.iter()
                .map(|hit| hit.message_id.as_str())
                .collect::<Vec<_>>(),
            ["snake", "named", "camel"]
        );
        assert!(hits.iter().all(|hit| hit.source == source));
    }
    let window = store
        .saved_context(target("named", "traduction"))
        .await
        .unwrap()
        .unwrap();
    let voice = window
        .messages
        .iter()
        .find(|m| m.message_id == "named")
        .unwrap();
    assert_eq!(voice.kind, "audio");
    assert_eq!(voice.original_text.as_deref(), Some("Transcript"));
    assert_eq!(voice.translated_text.as_deref(), Some("Traduction"));
    assert!(!serde_json::to_string(&window).unwrap().contains("excluded"));
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn processed_audio_matches_saved_transcripts_even_without_a_voice_marker() {
    let (store, dir) = test_store();
    store.upsert_contact(CHAT, None, None, None, 0).unwrap();
    for id in ["absent", "false", "unprocessed", "blank", "mismatch"] {
        let mut msg = test_message(id, 10);
        msg.content_type = "Audio".into();
        let mut content = json!({
            "type": if id == "mismatch" { "text" } else { "audio" },
            "body": "excluded body", "caption": "excluded caption", "media_data": "excluded audio"
        });
        if id == "false" {
            content["is_voice_note"] = json!(false);
        }
        msg.content_json = content.to_string();
        msg.original_text = None;
        store.add_message(&msg).unwrap();
        match id {
            "unprocessed" => (),
            "blank" => store.update_voice_transcript(id, " ", "\n", "es").unwrap(),
            _ => store
                .update_voice_transcript(id, "Plan del viernes", "Friday plan", "es")
                .unwrap(),
        }
    }

    for (term, source) in [
        ("viernes", "original"),
        ("Friday", "translation"),
        ("plan", "original"),
    ] {
        let hits = find(&store, term).await;
        assert_eq!(
            hits.iter()
                .map(|hit| hit.message_id.as_str())
                .collect::<Vec<_>>(),
            ["false", "absent"]
        );
        for hit in hits {
            assert_eq!(hit.source, source);
            let window = store
                .saved_context(target(&hit.message_id, term))
                .await
                .unwrap()
                .unwrap();
            let line = window
                .messages
                .iter()
                .find(|line| line.message_id == hit.message_id)
                .unwrap();
            assert_eq!(line.kind, "audio");
            assert_eq!(line.original_text.as_deref(), Some("Plan del viernes"));
            assert_eq!(line.translated_text.as_deref(), Some("Friday plan"));
            assert!(!serde_json::to_string(&window).unwrap().contains("excluded"));
        }
    }
    assert!(find(&store, "excluded").await.is_empty());
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn malformed_boundaries_round_trip_even_if_deleted_between_tied_pages() {
    for (invalid, earlier) in [
        ("b".repeat(513), "b".repeat(512)),
        (
            format!("{}🌲{}", "b".repeat(512), "X".repeat(10000)),
            "b".repeat(512),
        ),
        (format!("{}🌲xxx", "b".repeat(511)), "b".repeat(511)),
        ("b\0control".into(), "b".into()),
        ("b\ncontrol".into(), "b".into()),
        (String::new(), String::new()),
    ] {
        let (store, dir) = test_store();
        store.upsert_contact(CHAT, None, None, None, 0).unwrap();
        store.conn.lock().unwrap().execute_batch(r#"
            WITH RECURSIVE batch(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM batch WHERE n<998)
            INSERT INTO messages(id,contact_id,timestamp,is_from_me,content_type,content_json)
            SELECT printf('z%04d',n),'chat@example.test',10,0,'reaction','{"type":"reaction"}' FROM batch;"#).unwrap();
        let mut hidden = test_message(&invalid, 10);
        hidden.content_type = "revoked".into();
        hidden.content_json = json!({"type":"revoked"}).to_string();
        store.add_message(&hidden).unwrap();
        for (id, timestamp) in [("c", 10), (&*earlier, 10), ("a", 9)] {
            if id.is_empty() {
                continue;
            }
            let mut item = test_message(id, timestamp);
            item.original_text = Some("visible".into());
            store.add_message(&item).unwrap();
        }
        let page = store.search_saved("visible".into(), None).await.unwrap();
        assert_eq!(page.matches.len(), 1);
        assert_eq!(page.matches[0].message_id, "c");
        let wire = serde_json::to_value(page.next_cursor.unwrap()).unwrap();
        assert!(wire.get("messageId").is_none());
        assert!(wire["boundary"].as_str().unwrap().len() <= 688);
        store
            .conn
            .lock()
            .unwrap()
            .execute("DELETE FROM messages WHERE id=?", [&invalid])
            .unwrap();
        let cursor = serde_json::from_value(wire).unwrap();
        let next = store
            .search_saved("visible".into(), Some(cursor))
            .await
            .unwrap();
        let expected = if earlier.is_empty() {
            vec!["a"]
        } else {
            vec![earlier.as_str(), "a"]
        };
        assert_eq!(
            next.matches
                .iter()
                .map(|h| h.message_id.as_str())
                .collect::<Vec<_>>(),
            expected
        );
        assert!(next.next_cursor.is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[tokio::test]
async fn sparse_context_flags_only_sides_with_uninspected_rows() {
    let (store, dir) = test_store();
    store.upsert_contact(CHAT, None, None, None, 0).unwrap();
    store.add_message(&test_message("middle", 10)).unwrap();
    for side in ["b", "y"] {
        store.conn.lock().unwrap().execute(r#"
            WITH RECURSIVE batch(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM batch WHERE n<1000)
            INSERT INTO messages(id,contact_id,timestamp,is_from_me,content_type,content_json)
            SELECT ?1 || printf('%04d',n),'chat@example.test',10,0,'revoked','{"type":"revoked"}' FROM batch;"#,[side]).unwrap();
    }
    for (extra, earlier, later) in [
        (None, false, false),
        (Some("a"), true, false),
        (Some("z"), true, true),
    ] {
        if let Some(id) = extra {
            store.add_message(&test_message(id, 10)).unwrap();
        }
        let page = store
            .saved_context(target("middle", "middle"))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(page.messages.len(), 1);
        assert_eq!(
            (page.earlier_incomplete, page.later_incomplete),
            (earlier, later)
        );
    }
    for id in ["l1", "l2", "l3", "l4", "l5", "l6"] {
        store.add_message(&test_message(id, 10)).unwrap();
    }
    let page = store
        .saved_context(target("middle", "middle"))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(page.messages.len(), 7);
    assert!(!page.earlier_incomplete && page.later_incomplete);
    std::fs::remove_dir_all(dir).unwrap();
}
