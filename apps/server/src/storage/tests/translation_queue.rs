use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

const CHAT: &str = "chat@example.test";

fn setup(count: usize) -> (MessageStore, PathBuf, Vec<StoredMessage>) {
    let (store, dir) = test_store();
    store.upsert_contact(CHAT, None, None, None, 0).unwrap();
    store
        .update_conversation_settings(
            CHAT,
            &ConversationSettings {
                translation_enabled: true,
                ..Default::default()
            },
        )
        .unwrap();
    let rows = (0..count)
        .map(|i| test_message(&format!("row-{i}"), i as i64))
        .collect::<Vec<_>>();
    for row in &rows {
        store.add_message(row).unwrap();
    }
    (store, dir, rows)
}

#[test]
fn claiming_a_ready_job_and_polling_a_deferred_backlog_take_bounded_work() {
    let (store, dir, rows) = setup(512);
    for row in &rows {
        store.enqueue_translation(&row.id).unwrap();
    }
    store
        .conn
        .lock()
        .unwrap()
        .execute_batch("ANALYZE translation_jobs")
        .unwrap();
    let steps = Arc::new(AtomicUsize::new(0));
    let timer = steps.clone();
    store.conn.lock().unwrap().progress_handler(
        100,
        Some(move || {
            timer.fetch_add(1, Ordering::Relaxed);
            false
        }),
    );
    assert_eq!(
        store.claim_translation().unwrap().unwrap().message_id,
        "row-511"
    );
    // Allow generous headroom for point lookups. A scan or sort of 512 jobs
    // exceeds this even with no disk I/O, so this test needs no timing limits.
    let ready = steps.load(Ordering::Relaxed);
    store
        .conn
        .lock()
        .unwrap()
        .execute(
            "UPDATE translation_jobs SET retry_at=5000000000 WHERE status='pending'",
            [],
        )
        .unwrap();
    store
        .conn
        .lock()
        .unwrap()
        .execute_batch("ANALYZE translation_jobs")
        .unwrap();
    steps.store(0, Ordering::Relaxed);
    assert!(store.claim_translation().unwrap().is_none());
    let idle = steps.load(Ordering::Relaxed);
    store
        .conn
        .lock()
        .unwrap()
        .execute_batch(
            "UPDATE translation_jobs SET attempts=1 WHERE status='pending';
             UPDATE translation_jobs SET retry_at=1 WHERE message_id='row-0';",
        )
        .unwrap();
    steps.store(0, Ordering::Relaxed);
    assert_eq!(
        store.claim_translation().unwrap().unwrap().message_id,
        "row-0"
    );
    let mixed = steps.load(Ordering::Relaxed);
    let waiting: usize = store.conn.lock().unwrap().query_row(
        "SELECT count(*) FROM translation_jobs WHERE status='pending' AND attempts=1 AND retry_at=5000000000",
        [], |row| row.get(0)
    ).unwrap();
    assert_eq!(waiting, 510);
    assert!(
        ready < 10 && idle < 10 && mixed < 10,
        "hundreds of VM steps for ready {ready}, idle {idle}, mixed {mixed}"
    );
    drop(store);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn idle_worker_needs_no_write_lock_even_if_retries_are_pending() {
    let (store, dir, rows) = setup(1);
    store.enqueue_page_translations(&rows).unwrap();
    {
        let db = store.conn.lock().unwrap();
        db.execute("UPDATE translation_jobs SET retry_at=5000000000", [])
            .unwrap();
        db.busy_timeout(std::time::Duration::ZERO).unwrap();
    }
    let other = Connection::open(dir.join("messages.db")).unwrap();
    other.execute_batch("BEGIN IMMEDIATE").unwrap();
    assert!(store.claim_translation().unwrap().is_none());
    other.execute_batch("ROLLBACK").unwrap();
    drop(other);
    drop(store);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn expired_retries_compete_in_attempt_then_newest_order_after_restart() {
    let (store, dir, rows) = setup(6);
    store.enqueue_page_translations(&rows).unwrap();
    store
        .conn
        .lock()
        .unwrap()
        .execute_batch(
            "UPDATE translation_jobs SET attempts=1, retry_at=1;
         UPDATE translation_jobs SET attempts=0, retry_at=0 WHERE message_id='row-0';
         UPDATE translation_jobs SET attempts=2 WHERE message_id='row-4';
         UPDATE translation_jobs SET status='failed', retry_at=2 WHERE message_id='row-3';
         UPDATE translation_jobs SET retry_at=5000000000 WHERE message_id='row-5';",
        )
        .unwrap();
    drop(store);
    let store = MessageStore::new(&dir).unwrap();
    store.recover_translations().unwrap();
    for id in ["row-0", "row-3", "row-2", "row-1", "row-4"] {
        assert_eq!(store.claim_translation().unwrap().unwrap().message_id, id);
    }
    assert!(store.claim_translation().unwrap().is_none());
    drop(store);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn removing_and_recovering_jobs_does_not_require_a_worker_poll() {
    let (store, dir, rows) = setup(3);
    for row in &rows {
        store.enqueue_translation(&row.id).unwrap();
    }
    assert_eq!(
        store.claim_translation().unwrap().unwrap().message_id,
        "row-2"
    );
    assert!(store.delete_message("row-2").unwrap());
    let count = |store: &MessageStore| -> usize {
        store
            .conn
            .lock()
            .unwrap()
            .query_row("SELECT count(*) FROM translation_jobs", [], |r| r.get(0))
            .unwrap()
    };
    assert_eq!(count(&store), 2);
    store
        .conn
        .lock()
        .unwrap()
        .execute_batch(
            "
        DROP INDEX IF EXISTS idx_translation_priority;
        DROP INDEX IF EXISTS idx_translation_due;
        INSERT INTO translation_jobs(message_id) VALUES ('orphan');
        UPDATE translation_jobs SET status='processing', attempts=2 WHERE message_id='row-1';
    ",
        )
        .unwrap();
    drop(store);
    let store = MessageStore::new(&dir).unwrap();
    store.recover_translations().unwrap();
    assert_eq!(count(&store), 2);
    assert_eq!(
        store.claim_translation().unwrap().unwrap().message_id,
        "row-0"
    );
    assert_eq!(
        store.claim_translation().unwrap().unwrap().message_id,
        "row-1"
    );
    store
        .conn
        .lock()
        .unwrap()
        .execute_batch(
            "
        UPDATE contacts SET translation_enabled=0;
        UPDATE translation_jobs SET status='pending';
    ",
        )
        .unwrap();
    assert!(store.claim_translation().unwrap().is_none());
    store.recover_translations().unwrap();
    assert_eq!(count(&store), 0);
    drop(store);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn page_inserts_are_bounded_and_replays_keep_priority_and_backoff() {
    let (store, dir, rows) = setup(257);
    let commits = Arc::new(AtomicUsize::new(0));
    let count = commits.clone();
    store.conn.lock().unwrap().commit_hook(Some(move || {
        count.fetch_add(1, Ordering::Relaxed);
        false
    }));
    store.enqueue_page_translations(&rows).unwrap();
    assert_eq!(commits.load(Ordering::Relaxed), 3);
    assert_eq!(
        store.claim_translation().unwrap().unwrap().message_id,
        "row-256"
    );
    let claim = store.claim_translation().unwrap().unwrap();
    assert_eq!(claim.message_id, "row-255");
    store.retry_translation(&claim).unwrap();
    store.enqueue_page_translations(&rows).unwrap();
    for row in rows[..255].iter().rev() {
        assert_eq!(
            store.claim_translation().unwrap().unwrap().message_id,
            row.id.as_str()
        );
    }
    assert!(store.claim_translation().unwrap().is_none());
    let state = store.conn.lock().unwrap().query_row(
        "SELECT status, attempts, retry_at > 0 FROM translation_jobs WHERE message_id='row-255'",
        [], |r| Ok((r.get::<_,String>(0)?,r.get::<_,usize>(1)?,r.get::<_,bool>(2)?))
    ).unwrap();
    assert_eq!(state, ("pending".into(), 1, true));
    drop(store);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn page_inserts_filter_before_locking_and_recheck_saved_language_and_opt_in() {
    let (store, dir, mut rows) = setup(8);
    rows[0].is_from_me = true;
    rows[1].original_text = Some(" \n\t".into());
    rows[2].original_text = None;
    rows[3].content_type = "Voice Note".into();
    rows[4].content_json = r#"{"type":"audio"}"#.into();
    rows[5].source_language = Some("English".into());
    store
        .update_message_translation("row-6", Some("Done"), Some("Spanish"))
        .unwrap();
    let mut disabled = test_message("disabled", 9);
    disabled.contact_id = "other@example.test".into();
    store
        .upsert_contact(&disabled.contact_id, None, None, None, 0)
        .unwrap();
    store.add_message(&disabled).unwrap();
    rows.push(disabled);
    rows.push(test_message("missing", 10));
    store.enqueue_page_translations(&[]).unwrap();
    store.enqueue_page_translations(&rows).unwrap();
    assert_eq!(
        store.claim_translation().unwrap().unwrap().message_id,
        "row-7"
    );
    assert!(store.claim_translation().unwrap().is_none());
    drop(store);
    std::fs::remove_dir_all(dir).unwrap();
}
