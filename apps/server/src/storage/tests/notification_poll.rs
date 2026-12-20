use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

const CHAT: &str = "chat@example.test";

fn setup() -> (MessageStore, PathBuf) {
    let (store, dir) = test_store();
    insert_test_contact(&store);
    store
        .update_conversation_settings(
            CHAT,
            &ConversationSettings {
                translation_enabled: true,
                ..Default::default()
            },
        )
        .unwrap();
    (store, dir)
}

#[test]
fn notification_poll_work_is_bounded_as_unrelated_history_grows() {
    for (history, analyze_first) in [(32, false), (10_000, false), (10_000, true)] {
        let (store, dir) = setup();
        let latest = test_message("latest", history + 1);
        let initial_stats = if analyze_first {
            // Statistics for a single message can favor a scan even after a large import.
            store
                .add_message_with_notification(&latest, Some(true))
                .unwrap();
            store.conn.lock().unwrap().execute_batch("ANALYZE").unwrap();
            store.finish_notification(&latest.id).unwrap();
            "before growth"
        } else {
            store.add_message(&latest).unwrap();
            "none"
        };
        store
            .conn
            .lock()
            .unwrap()
            .execute(
                "WITH RECURSIVE history(i) AS (
                VALUES(1) UNION ALL SELECT i+1 FROM history WHERE i<?1
             )
             INSERT INTO messages(id,contact_id,timestamp,is_from_me,content_type,content_json)
             SELECT 'older-'||i, ?2, i, 0, 'Text', '{}' FROM history",
                params![history, CHAT],
            )
            .unwrap();
        let steps = Arc::new(AtomicUsize::new(0));
        let counter = steps.clone();
        store.conn.lock().unwrap().progress_handler(
            100,
            Some(move || {
                counter.fetch_add(1, Ordering::Relaxed);
                false
            }),
        );
        // Include orphan cleanup in every measurement. Collect statistics both
        // with and without a pending row, since SQLite can choose different plans.
        for (stats, prepare_stats) in [
            (initial_stats, ""),
            ("empty", "DELETE FROM pending_notifications; ANALYZE"),
            ("populated", "ANALYZE; DELETE FROM pending_notifications"),
        ] {
            store
                .conn
                .lock()
                .unwrap()
                .execute_batch(prepare_stats)
                .unwrap();
            let poll = |expected: &[&str]| {
                steps.store(0, Ordering::Relaxed);
                assert_eq!(store.ready_notification_ids().unwrap(), expected);
                steps.load(Ordering::Relaxed)
            };
            let empty = poll(&[]);
            store.conn.lock().unwrap().execute(
                "INSERT INTO pending_notifications(message_id,requires_translation) VALUES ('latest',1)",
                []
            ).unwrap();
            let held = poll(&[]);
            store
                .conn
                .lock()
                .unwrap()
                .execute(
                    "UPDATE pending_notifications SET requires_translation=0",
                    [],
                )
                .unwrap();
            let ready = poll(&["latest"]);
            assert!(
                empty < 10 && held < 10 && ready < 10,
                "{history} messages, stats {stats}, hundreds of VM steps: empty {empty}, held {held}, ready {ready}"
            );
        }
        drop(store);
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[test]
fn notification_poll_orders_by_time_then_pending_row_across_batches() {
    let (store, dir) = setup();
    store
        .add_message_with_notification(&test_message("held", 0), Some(true))
        .unwrap();
    let mut rows = Vec::new();
    for i in 0..23 {
        let id = format!("ready-{i:02}");
        let timestamp = 1 + (3 * i) % 5;
        store.add_message(&test_message(&id, timestamp)).unwrap();
        rows.push((timestamp, id));
    }
    // Tie order must come from pending rows, independent of message IDs
    // and the order in which the underlying messages arrived.
    rows.reverse();
    for (_, id) in &rows {
        store
            .conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO pending_notifications(message_id,requires_translation) VALUES (?,0)",
                [id],
            )
            .unwrap();
    }
    rows.sort_by_key(|(timestamp, _)| *timestamp);
    let ids: Vec<_> = rows.into_iter().map(|(_, id)| id).collect();
    assert_eq!(store.ready_notification_ids().unwrap(), ids[..20]);
    for id in &ids[..20] {
        store.finish_notification(id).unwrap();
    }
    assert_eq!(store.ready_notification_ids().unwrap(), ids[20..]);
    drop(store);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn notification_poll_removes_orphans_and_keeps_incomplete_translations() {
    let (store, dir) = setup();
    for (id, language, translated, text) in [
        ("undetected", None, false, None),
        ("detected", Some("English"), false, None),
        ("missing", Some("Spanish"), true, None),
        ("blank", Some("Spanish"), true, Some("   ")),
        ("translated", Some("Spanish"), true, Some("hello")),
    ] {
        let mut message = test_message(id, 1);
        message.source_language = language.map(str::to_owned);
        message.is_translated = translated;
        message.translated_text = text.map(str::to_owned);
        store
            .add_message_with_notification(&message, Some(true))
            .unwrap();
    }
    store.conn.lock().unwrap().execute(
        "INSERT INTO pending_notifications(message_id,requires_translation) VALUES ('orphan',0)", []
    ).unwrap();
    assert_eq!(
        store.ready_notification_ids().unwrap(),
        ["detected", "translated"]
    );
    {
        let db = store.conn.lock().unwrap();
        let orphan: bool = db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM pending_notifications WHERE message_id='orphan')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(!orphan);
        // Emulate a change in chat settings with the original queue flags intact.
        db.execute(
            "UPDATE contacts SET translation_enabled=0 WHERE id=?",
            [CHAT],
        )
        .unwrap();
    }
    assert_eq!(
        store.ready_notification_ids().unwrap(),
        ["undetected", "detected", "missing", "blank", "translated"]
    );
    drop(store);
    std::fs::remove_dir_all(dir).unwrap();
}
