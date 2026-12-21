use super::*;
use TranslationTarget::{Claimed, Manual};

const ID: &str = "original";
const CHAT: &str = "chat@example.test";

fn enabled(store: &MessageStore, enabled: bool) {
    store
        .update_conversation_settings(
            CHAT,
            &ConversationSettings {
                translation_enabled: enabled,
                translation_style: Some("formal".into()),
                ..Default::default()
            },
        )
        .unwrap();
}

fn queue() -> (MessageStore, PathBuf) {
    let (store, dir) = test_store();
    insert_test_contact(&store);
    enabled(&store, true);
    store
        .add_message_with_notification(&test_message(ID, 1), Some(true))
        .unwrap();
    (store, dir)
}

fn job(store: &MessageStore) -> (String, i64, i64, Option<String>) {
    let conn = store.conn.lock().unwrap();
    conn.query_row(
        "SELECT status, attempts, retry_at, claim_token FROM translation_jobs WHERE message_id=?",
        [ID],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    )
    .unwrap()
}

fn take(store: &MessageStore) -> TranslationClaim {
    store.claim_translation().unwrap().unwrap()
}

fn finish(
    store: &MessageStore,
    target: TranslationTarget<'_>,
    text: &str,
    revision: i64,
) -> Option<StoredMessage> {
    store
        .finish_translation(
            target,
            Some("result"),
            "Spanish",
            true,
            Some(text),
            revision,
        )
        .unwrap()
}

fn reject_stale(store: &MessageStore, old: &TranslationClaim) {
    let before = job(store);
    assert!(store.translation_input(old).unwrap().is_none());
    store.retry_translation(old).unwrap();
    assert_eq!(job(store), before);
    store.discard_translation(old).unwrap();
    assert_eq!(job(store), before);
    assert!(finish(store, Claimed(old), ID, 0).is_none());
    assert_eq!(job(store), before);
    assert!(store
        .get_message_by_id(ID)
        .unwrap()
        .unwrap()
        .source_language
        .is_none());
}

#[test]
fn late_failure_and_discard_cannot_delay_an_edit_or_release_its_alert() {
    let (store, dir) = queue();
    let old = take(&store);
    let mut edit = test_message("revised", 2);
    edit.id = ID.into();
    store.record_message_edit(&edit, 42).unwrap().unwrap();
    assert_eq!(job(&store), ("pending".into(), 0, 0, None));
    reject_stale(&store, &old);
    assert!(store.ready_notification_ids().unwrap().is_empty());

    let current = take(&store);
    let processing = job(&store);
    assert_eq!(processing.0, "processing");
    assert_eq!((processing.1, processing.2), (1, 0));
    assert!(processing.3.is_some());
    reject_stale(&store, &old);
    assert!(store.ready_notification_ids().unwrap().is_empty());
    let (message, settings) = store.translation_input(&current).unwrap().unwrap();
    assert_eq!(message.original_text.as_deref(), Some("revised"));
    assert_eq!(settings.translation_style.as_deref(), Some("formal"));
    assert!(finish(&store, Manual(ID), "revised", 0).is_none());
    assert!(finish(&store, Claimed(&current), ID, 42).is_none());
    assert_eq!(job(&store), processing);
    assert!(finish(&store, Claimed(&current), "revised", 42).is_some());
    assert_eq!(store.ready_notification_ids().unwrap(), [ID]);
    drop(store);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn same_text_and_id_never_restore_ownership_after_replacement_or_recovery() {
    let (store, dir) = queue();
    let original = take(&store);
    store.finish_notification(ID).unwrap();
    assert!(store.delete_message(ID).unwrap());
    store
        .add_message_with_notification(&test_message(ID, 1), Some(true))
        .unwrap();
    let replacement = take(&store);
    reject_stale(&store, &original);

    store.recover_translations().unwrap();
    assert!(job(&store).3.is_none());
    let recovered = take(&store);
    reject_stale(&store, &replacement);
    assert!(store.ready_notification_ids().unwrap().is_empty());

    enabled(&store, false);
    assert_eq!(store.ready_notification_ids().unwrap(), [ID]);
    enabled(&store, true);
    store.enqueue_translation(ID).unwrap();
    let current = take(&store);
    reject_stale(&store, &recovered);
    let saved = finish(&store, Manual(ID), ID, 0).unwrap();
    assert_eq!(saved.translated_text.as_deref(), Some("result"));
    assert!(store
        .finish_translation(
            Claimed(&current),
            Some("late"),
            "Spanish",
            true,
            Some(ID),
            0
        )
        .unwrap()
        .is_none());
    assert_eq!(
        store
            .get_message_by_id(ID)
            .unwrap()
            .unwrap()
            .translated_text
            .as_deref(),
        Some("result")
    );
    assert!(store.claim_translation().unwrap().is_none());
    drop(store);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn retry_keeps_backoff_but_forgets_ownership_and_only_current_discard_releases_alert() {
    let (store, dir) = queue();
    let first = take(&store);
    let now = chrono::Utc::now().timestamp();
    store.retry_translation(&first).unwrap();
    let (status, attempts, retry, token) = job(&store);
    assert_eq!((status, attempts, token), ("pending".into(), 1, None));
    assert!((now + 20..=chrono::Utc::now().timestamp() + 20).contains(&retry));
    reject_stale(&store, &first);
    store
        .conn
        .lock()
        .unwrap()
        .execute("UPDATE translation_jobs SET retry_at=1", [])
        .unwrap();
    let current = take(&store);
    reject_stale(&store, &first);
    assert!(store.ready_notification_ids().unwrap().is_empty());
    store.discard_translation(&current).unwrap();
    assert_eq!(store.ready_notification_ids().unwrap(), [ID]);
    drop(store);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn existing_queue_upgrades_once_even_with_processing_and_deferred_jobs() {
    let (store, dir) = queue();
    let _old = take(&store);
    store
        .add_message_with_notification(&test_message("later", 2), Some(true))
        .unwrap();
    store
        .conn
        .lock()
        .unwrap()
        .execute_batch(
            "UPDATE translation_jobs SET attempts=2, retry_at=5000000000 WHERE message_id='later';
         ALTER TABLE translation_jobs DROP COLUMN claim_token;",
        )
        .unwrap();
    drop(store);
    let store = MessageStore::new(&dir).unwrap();
    assert_eq!(job(&store), ("processing".into(), 1, 0, None));
    store.recover_translations().unwrap();
    let first = take(&store);
    let before = job(&store);
    assert!(before.3.is_some());
    drop(store);
    let store = MessageStore::new(&dir).unwrap();
    assert_eq!(job(&store), before);
    store.recover_translations().unwrap();
    let current = take(&store);
    reject_stale(&store, &first);
    assert!(finish(&store, Claimed(&current), ID, 0).is_some());
    assert!(store.claim_translation().unwrap().is_none());
    let later: (i64, i64) = store
        .conn
        .lock()
        .unwrap()
        .query_row(
            "SELECT attempts,retry_at FROM translation_jobs WHERE message_id='later'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(later, (2, 5000000000));
    drop(store);
    std::fs::remove_dir_all(dir).unwrap();
}
