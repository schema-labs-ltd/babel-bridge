use super::*;
use crate::storage::unread_ledger::{BEFORE_READ, FILL_HISTORY_UNREAD, SETTLE_UNREAD_COUNT};
use rusqlite::StatementStatus;

const CHAT: &str = "chat@example.test";

fn fill_steps(conn: &Connection, id: &str) -> i32 {
    let mut fill = conn.prepare(FILL_HISTORY_UNREAD).unwrap();
    assert_eq!(fill.execute([CHAT, id]).unwrap(), 0);
    fill.get_status(StatementStatus::VmStep)
}

fn settle_steps(conn: &Connection) -> i32 {
    let mut settle = conn.prepare(SETTLE_UNREAD_COUNT).unwrap();
    assert_eq!(settle.execute(params![0, CHAT]).unwrap(), 1);
    settle.get_status(StatementStatus::VmStep)
}

fn before_read_steps(conn: &Connection) -> i32 {
    let mut read = conn.prepare(BEFORE_READ).unwrap();
    assert!(read
        .query(params![CHAT, 1])
        .unwrap()
        .next()
        .unwrap()
        .is_none());
    read.get_status(StatementStatus::VmStep)
}

fn short_ledger_steps(conn: &Connection) -> i32 {
    let mut fill = conn.prepare(FILL_HISTORY_UNREAD).unwrap();
    assert_eq!(fill.execute([CHAT, "arriving"]).unwrap(), 1);
    let steps = fill.get_status(StatementStatus::VmStep);
    conn.execute(
        "DELETE FROM unread_messages WHERE message_id='arriving'",
        [],
    )
    .unwrap();
    steps
}

#[test]
fn large_same_chat_badges_do_not_require_a_recount_for_each_arrival_or_view() {
    let (store, dir) = test_store();
    insert_test_contact(&store);
    store.add_message(&test_message("arriving", 1)).unwrap();
    let conn = store.conn.lock().unwrap();
    let settle_before = settle_steps(&conn);
    conn.execute("UPDATE contacts SET unread_count=1", [])
        .unwrap();
    let fill_before = short_ledger_steps(&conn);
    let before_read = before_read_steps(&conn);
    conn.execute_batch(
        "
        WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<4096)
        INSERT INTO messages(id, contact_id, timestamp, is_from_me, content_type, content_json)
            SELECT 'incoming-'||n, 'chat@example.test', n+1, 0, 'text', '{}' FROM seq;
        INSERT INTO unread_messages(message_id,contact_id,timestamp)
            SELECT id,contact_id,timestamp FROM messages WHERE id!='arriving';
        UPDATE contacts SET unread_count=4097;
    ",
    )
    .unwrap();
    let fill_after = short_ledger_steps(&conn);
    assert!(before_read_steps(&conn) <= before_read + 100);
    let settle_after = settle_steps(&conn);
    assert!(
        fill_after <= fill_before + 100 && settle_after <= settle_before + 100,
        "Fill steps {fill_before} to {fill_after}, settle steps {settle_before} to {settle_after}"
    );
    drop(conn);
    assert_eq!(store.get_contact(CHAT).unwrap().unwrap().unread_count, 4096);
    drop(store);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn complete_history_ledger_skips_archived_messages_and_other_chats() {
    let (store, dir) = test_store();
    insert_test_contact(&store);
    store
        .upsert_contact("other@g.us", None, None, Some("group"), 1)
        .unwrap();
    store
        .add_message_with_notification(&test_message("latest", 10000), Some(false))
        .unwrap();
    store.add_message(&test_message("candidate", 5000)).unwrap();
    let conn = store.conn.lock().unwrap();
    let before = fill_steps(&conn, "candidate");
    let settle_before = settle_steps(&conn);
    // Reconciliation runs for every incoming history item. An index range
    // scan of the entire conversation is still linear, so measure VM work.
    conn.execute_batch(
        "
        WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<4096)
        INSERT INTO messages(id, contact_id, timestamp, is_from_me, content_type, content_json)
            SELECT 'old-'||n, 'chat@example.test', n, 0, 'text', '{}' FROM seq
            UNION ALL SELECT 'other-'||n, 'other@g.us', n, 0, 'text', '{}' FROM seq;
    ",
    )
    .unwrap();
    drop(conn);
    store.set_unread_count("other@g.us", 4096).unwrap();
    let after = fill_steps(&store.conn.lock().unwrap(), "candidate");
    let settle_after = settle_steps(&store.conn.lock().unwrap());
    assert!(
        settle_after <= settle_before + 100,
        "View VM steps grew from {settle_before} to {settle_after}"
    );
    assert!(
        after <= before + 100,
        "SQLite VM steps grew from {before} to {after}"
    );
    assert_eq!(
        store
            .record_message_views(CHAT, &["latest".into()], 10001)
            .unwrap(),
        0
    );
    assert!(fill_steps(&store.conn.lock().unwrap(), "candidate") <= before + 100);
    assert_eq!(
        store
            .get_contact("other@g.us")
            .unwrap()
            .unwrap()
            .unread_count,
        4096
    );
    drop(store);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn incomplete_history_checks_only_the_new_item_and_skips_ineligible_rows() {
    let (store, dir) = test_store();
    insert_test_contact(&store);
    store.add_message(&test_message("seen", 100)).unwrap();
    store
        .record_message_views(CHAT, &["seen".into()], 101)
        .unwrap();
    store.set_unread_count(CHAT, 2).unwrap();
    let mut reaction = test_message("reaction", 80);
    reaction.content_json = r#"{"type":"reaction"}"#.into();
    store.add_message(&reaction).unwrap();
    let conn = store.conn.lock().unwrap();
    let before = fill_steps(&conn, "reaction");
    conn.execute_batch(
        "
        WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<4096)
        INSERT INTO messages(id, contact_id, timestamp, is_from_me, content_type, content_json)
            SELECT 'own-'||n, 'chat@example.test', n, 1, 'text', '{}' FROM seq;
    ",
    )
    .unwrap();
    assert!(fill_steps(&conn, "reaction") <= before + 100);
    drop(conn);
    for id in ["seen", "own-1"] {
        fill_steps(&store.conn.lock().unwrap(), id);
    }
    assert!(unread_ids(&store, CHAT).is_empty());
    for id in ["first", "second", "third"] {
        store
            .add_history_message(&test_message(id, 70), None)
            .unwrap();
    }
    assert_eq!(unread_ids(&store, CHAT), ["first", "second"]);
    store.set_unread_count(CHAT, 2).unwrap();
    assert_eq!(unread_ids(&store, CHAT), ["second", "third"]);
    drop(store);
    std::fs::remove_dir_all(dir).unwrap();
}

fn unread_ids(store: &MessageStore, chat: &str) -> Vec<String> {
    let conn = store.conn.lock().unwrap();
    let inconsistent: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM contacts c WHERE c.unread_ledger_count !=
         (SELECT COUNT(*) FROM unread_messages u WHERE u.contact_id=c.id)",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(inconsistent, 0);
    let mismatched: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM unread_messages u JOIN messages m ON m.id=u.message_id
         WHERE u.contact_id IS NOT m.contact_id OR u.timestamp IS NOT m.timestamp",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(mismatched, 0);
    let mut stmt = conn
        .prepare("SELECT message_id FROM unread_messages WHERE contact_id=? ORDER BY message_id")
        .unwrap();
    stmt.query_map([chat], |r| r.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
}

#[test]
fn upgrade_and_restart_repair_only_the_existing_unread_rows() {
    let (store, dir) = test_store();
    insert_test_contact(&store);
    for i in 1..=3 {
        store.add_message(&test_message(&i.to_string(), i)).unwrap();
    }
    // A previous install already preserved an older unread item. Rebuilding
    // from the badge would replace it with a newer, already read message.
    store.conn.lock().unwrap().execute_batch("
        DROP TRIGGER unread_move_chat;
        DROP TABLE unread_messages;
        ALTER TABLE contacts DROP COLUMN unread_ledger_count;
        CREATE TABLE unread_messages(message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE);
        INSERT INTO unread_messages(message_id) VALUES ('1');
        UPDATE contacts SET unread_count=1;
    ").unwrap();
    drop(store);
    let store = MessageStore::new(&dir).unwrap();
    assert_eq!(unread_ids(&store, CHAT), ["1"]);
    store
        .add_history_message(&test_message("older", 0), None)
        .unwrap();
    assert_eq!(unread_ids(&store, CHAT), ["1"]);
    // A rollback can write another ID without a contact before upgrading again.
    store
        .conn
        .lock()
        .unwrap()
        .execute_batch(
            "
        INSERT INTO unread_messages(message_id) VALUES ('2');
        UPDATE contacts SET unread_count=2;
    ",
        )
        .unwrap();
    drop(store);
    let store = MessageStore::new(&dir).unwrap();
    assert_eq!(unread_ids(&store, CHAT), ["1", "2"]);
    assert_eq!(
        store.record_message_views(CHAT, &["1".into()], 50).unwrap(),
        1
    );
    assert_eq!(unread_ids(&store, CHAT), ["2"]);
    store.delete_message("2").unwrap();
    assert!(unread_ids(&store, CHAT).is_empty());
    drop(store);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn failed_history_insert_keeps_the_previous_message_set_and_badge() {
    let (store, dir) = test_store();
    insert_test_contact(&store);
    store
        .add_history_message(&test_message("original", 80), Some(2))
        .unwrap();
    store
        .conn
        .lock()
        .unwrap()
        .execute_batch(
            "CREATE TEMP TRIGGER reject_unread BEFORE INSERT ON unread_messages
         WHEN NEW.message_id='interrupted'
         BEGIN SELECT RAISE(ABORT,'injected interruption'); END;",
        )
        .unwrap();
    let interrupted = test_message("interrupted", 100);
    for badge in [None, Some(1)] {
        assert!(store.add_history_message(&interrupted, badge).is_err());
        assert!(store.get_message_by_id("interrupted").unwrap().is_none());
        assert_eq!(store.get_contact(CHAT).unwrap().unwrap().unread_count, 2);
        assert_eq!(unread_ids(&store, CHAT), ["original"]);
    }
    store
        .conn
        .lock()
        .unwrap()
        .execute_batch("DROP TRIGGER reject_unread")
        .unwrap();
    store.add_history_message(&interrupted, None).unwrap();
    assert_eq!(unread_ids(&store, CHAT), ["interrupted", "original"]);
    assert!(store.ready_notification_ids().unwrap().is_empty());
    drop(store);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn oversized_badge_preserves_eligible_rows_and_stays_representable() {
    let (store, dir) = test_store();
    insert_test_contact(&store);
    store
        .add_history_message(&test_message("history", 100), Some(u32::MAX))
        .unwrap();
    store
        .add_message_with_notification(&test_message("live", 101), Some(false))
        .unwrap();
    store
        .upsert_contact("other@g.us", None, None, Some("group"), 1)
        .unwrap();
    store.set_unread_count("other@g.us", 1).unwrap();
    assert_eq!(unread_ids(&store, CHAT), ["history", "live"]);
    assert_eq!(
        store.get_contact(CHAT).unwrap().unwrap().unread_count,
        i32::MAX
    );
    assert_eq!(store.total_unread_count().unwrap(), i32::MAX);
    assert_eq!(
        store
            .record_message_views(CHAT, &["history".into()], 102)
            .unwrap(),
        1
    );
    drop(store);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn local_incoming_insert_refreshes_the_next_history_selection_without_restart() {
    let (store, dir) = test_store();
    insert_test_contact(&store);
    store.set_unread_count(CHAT, 1).unwrap();
    store.add_message(&test_message("newer", 100)).unwrap();
    store
        .add_history_message(&test_message("older", 90), None)
        .unwrap();
    assert_eq!(unread_ids(&store, CHAT), ["newer"]);
    drop(store);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn resumed_history_fills_a_gap_from_the_newest_eligible_stored_item() {
    let (store, dir) = test_store();
    insert_test_contact(&store);
    store.set_unread_count(CHAT, 1).unwrap();
    // Simulate an older server interrupted after storing a message but
    // before recording it in the unread ledger.
    store.add_message(&test_message("newer", 100)).unwrap();
    drop(store);
    let store = MessageStore::new(&dir).unwrap();
    assert!(unread_ids(&store, CHAT).is_empty());
    store
        .add_history_message(&test_message("older", 90), None)
        .unwrap();
    assert_eq!(unread_ids(&store, CHAT), ["newer"]);
    store.delete_message("newer").unwrap();
    store
        .add_history_message(&test_message("oldest", 80), None)
        .unwrap();
    assert_eq!(unread_ids(&store, CHAT), ["older"]);
    drop(store);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn moving_and_clearing_a_chat_keeps_unread_rows_separate() {
    let (store, dir) = test_store();
    insert_test_contact(&store);
    store
        .upsert_contact("other@g.us", None, None, Some("group"), 1)
        .unwrap();
    for id in ["moved", "left"] {
        store
            .add_message_with_notification(&test_message(id, 3), Some(false))
            .unwrap();
    }
    // The device alias repair changes message ownership in place.
    store
        .conn
        .lock()
        .unwrap()
        .execute(
            "UPDATE messages SET contact_id='other@g.us' WHERE id='moved'",
            [],
        )
        .unwrap();
    assert_eq!(unread_ids(&store, CHAT), ["left"]);
    assert_eq!(unread_ids(&store, "other@g.us"), ["moved"]);
    store.mark_as_read(CHAT).unwrap();
    assert_eq!(unread_ids(&store, "other@g.us"), ["moved"]);
    assert!(unread_ids(&store, CHAT).is_empty());
    store.clear_all().unwrap();
    assert!(unread_ids(&store, "other@g.us").is_empty());
    drop(store);
    std::fs::remove_dir_all(dir).unwrap();
}
