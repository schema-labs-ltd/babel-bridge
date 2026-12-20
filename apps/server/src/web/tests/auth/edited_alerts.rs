//! Control edits at the boundaries between selecting, preparing and sending an alert.
use super::*;
use crate::storage::TranslationTarget;
use crate::{incoming::deliver_notification, storage::PushDevice};
use std::sync::Mutex;

const CHAT: &str = "edits@g.us";
const ID: &str = "queued-edit";

struct Provider {
    edit_during_first_send: Option<MessageStore>,
    sent: Mutex<Vec<(String, PushNotification)>>,
}

#[async_trait::async_trait]
impl PushSender for Provider {
    async fn send(
        &self,
        device: &PushDevice,
        notification: &PushNotification,
    ) -> anyhow::Result<ApnsSendOutcome> {
        self.sent
            .lock()
            .unwrap()
            .push((device.installation_id.clone(), notification.clone()));
        if let Some(store) = &self.edit_during_first_send {
            if device.installation_id == "first" && self.sent.lock().unwrap().len() == 1 {
                edit(store);
                tokio::task::yield_now().await;
            }
        }
        Ok(ApnsSendOutcome::Delivered)
    }
}

fn setup(translate: bool, edit_on_send: bool) -> (Arc<AppState>, Arc<Provider>, PathBuf) {
    let mut message = feed_test_message(ID, CHAT, 1);
    message.original_text = Some(ID.into());
    setup_message(message, translate, edit_on_send)
}

fn setup_message(
    mut message: StoredMessage,
    translate: bool,
    edit_on_send: bool,
) -> (Arc<AppState>, Arc<Provider>, PathBuf) {
    let (mut state, dir) = test_state(None);
    let store = &state.store;
    store
        .upsert_contact(CHAT, None, None, Some("group"), 1)
        .unwrap();
    if translate {
        store
            .update_conversation_settings(
                CHAT,
                &ConversationSettings {
                    translation_enabled: true,
                    ..Default::default()
                },
            )
            .unwrap();
    }
    message.sender_phone = Some("sender@example.test".into());
    store
        .add_message_with_notification(&message, Some(translate))
        .unwrap();
    if translate {
        assert!(store
            .finish_translation(
                TranslationTarget::Manual(ID),
                Some("Earlier"),
                "Spanish",
                true,
                Some(ID),
                0
            )
            .unwrap()
            .is_some());
    }
    assert_eq!(store.ready_notification_ids().unwrap(), [ID]);
    for (name, prefix) in [("first", "ab"), ("second", "cd")] {
        store
            .register_push_device(name, &prefix.repeat(32), "sandbox")
            .unwrap();
    }
    let provider = Arc::new(Provider {
        edit_during_first_send: edit_on_send.then(|| store.clone()),
        sent: Mutex::default(),
    });
    Arc::get_mut(&mut state).unwrap().push_notifications = Some(provider.clone());
    (state, provider, dir)
}

fn edit(store: &MessageStore) {
    let mut edit = store.get_message_by_id(ID).unwrap().unwrap();
    edit.original_text = Some("Ahora".into());
    edit.content_json = serde_json::json!({"type":"text","body":"Ahora"}).to_string();
    assert!(store.record_message_edit(&edit, 42).unwrap().is_some());
}

fn assert_previews(provider: &Provider, first: &str, second: &str) {
    let sent = provider.sent.lock().unwrap();
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[0].0, "first");
    sent[0].1.assert_preview(first);
    assert_eq!(sent[1].0, "second");
    sent[1].1.assert_preview(second);
}

async fn during_picture_wait(state: &Arc<AppState>, change: impl FnOnce(&MessageStore)) {
    let (tx, mut commands) = mpsc::channel(1);
    state.set_command_tx(tx).await;
    let mut delivery = Box::pin(deliver_notification(state, ID));
    assert!(futures::poll!(&mut delivery).is_pending());
    let BridgeCommand::GetProfilePicture { request_id, .. } = commands.try_recv().unwrap() else {
        panic!("expected a photo lookup");
    };
    change(&state.store);
    crate::web_events::handle_web_event(
        crate::bridge::BridgeEvent::ProfilePicture {
            request_id,
            jid: "sender@example.test".into(),
            url: None,
            id: None,
            error: None,
        },
        state,
        &state.store,
        None,
    )
    .await
    .unwrap();
    delivery.await.unwrap();
}

#[tokio::test]
async fn edit_during_the_picture_wait_uses_the_updated_preview() {
    let (state, provider, dir) = setup(false, false);
    during_picture_wait(&state, edit).await;
    assert!(provider.sent.lock().unwrap().is_empty());
    assert_eq!(state.store.ready_notification_ids().unwrap(), [ID]);
    deliver_notification(&state, ID).await.unwrap();
    assert_previews(&provider, "Ahora", "Ahora");
    assert!(state.store.ready_notification_ids().unwrap().is_empty());
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn a_new_edit_after_batch_selection_waits_for_translation_and_respects_read() {
    let (state, provider, dir) = setup(true, false);
    edit(&state.store);
    assert!(state.store.ready_notification_ids().unwrap().is_empty());
    deliver_notification(&state, ID).await.unwrap();
    assert!(provider.sent.lock().unwrap().is_empty());
    state
        .store
        .record_message_views(CHAT, &[ID.into()], 2)
        .unwrap();
    assert!(state
        .store
        .finish_translation(
            TranslationTarget::Manual(ID),
            Some("Now"),
            "Spanish",
            true,
            Some("Ahora"),
            42
        )
        .unwrap()
        .is_some());
    assert!(state.store.ready_notification_ids().unwrap().is_empty());
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn edit_between_devices_waits_for_translation_without_repeating_the_first_alert() {
    let (state, provider, dir) = setup(true, true);
    deliver_notification(&state, ID).await.unwrap();
    assert_eq!(provider.sent.lock().unwrap().len(), 1);
    assert!(state.store.ready_notification_ids().unwrap().is_empty());
    assert!(state
        .store
        .finish_translation(
            TranslationTarget::Manual(ID),
            Some("Now"),
            "Spanish",
            true,
            Some("Ahora"),
            42
        )
        .unwrap()
        .is_some());
    assert_eq!(state.store.ready_notification_ids().unwrap(), [ID]);
    deliver_notification(&state, ID).await.unwrap();
    assert_previews(&provider, "Earlier", "Now");
    assert!(state.store.ready_notification_ids().unwrap().is_empty());
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn a_saved_edit_loaded_before_translation_stays_queued_until_the_new_text_is_ready() {
    let (state, provider, dir) = setup(true, false);
    edit(&state.store);
    deliver_notification(&state, ID).await.unwrap();
    assert!(provider.sent.lock().unwrap().is_empty());
    assert!(state
        .store
        .finish_translation(
            TranslationTarget::Manual(ID),
            Some("Now"),
            "Spanish",
            true,
            Some("Ahora"),
            42
        )
        .unwrap()
        .is_some());
    assert_eq!(state.store.ready_notification_ids().unwrap(), [ID]);
    deliver_notification(&state, ID).await.unwrap();
    assert_previews(&provider, "Now", "Now");
    assert!(state.store.ready_notification_ids().unwrap().is_empty());
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn interrupted_send_after_an_edit_does_not_repeat_the_first_alert() {
    let (state, provider, dir) = setup(false, true);
    let mut delivery = Box::pin(deliver_notification(&state, ID));
    assert!(futures::poll!(&mut delivery).is_pending());
    assert_eq!(provider.sent.lock().unwrap().len(), 1);
    drop(delivery);
    assert_eq!(state.store.ready_notification_ids().unwrap(), [ID]);
    deliver_notification(&state, ID).await.unwrap();
    assert_previews(&provider, ID, "Ahora");
    assert!(state.store.ready_notification_ids().unwrap().is_empty());
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn removing_a_caption_before_dispatch_never_shows_the_old_text() {
    let mut photo = feed_test_message(ID, CHAT, 1);
    photo.content_type = "Image".into();
    photo.content_json = serde_json::json!({"type":"image","caption":"Removed"}).to_string();
    photo.original_text = Some("Removed".into());
    let (state, provider, dir) = setup_message(photo, false, false);
    let mut edit = state.store.get_message_by_id(ID).unwrap().unwrap();
    let old = edit.clone();
    edit.content_json = serde_json::json!({"type":"image","caption":null}).to_string();
    edit.original_text = None;
    assert!(state.store.record_message_edit(&edit, 1).unwrap().is_some());
    state.send_push_notification(&old).await;
    assert!(provider.sent.lock().unwrap().is_empty());
    deliver_notification(&state, ID).await.unwrap();
    assert_previews(&provider, "Photo", "Photo");
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn a_reaction_quotes_the_edited_target_even_if_the_reaction_did_not_change() {
    let mut reaction = feed_test_message(ID, CHAT, 2);
    reaction.content_type = "reaction".into();
    reaction.content_json = serde_json::json!({
        "type":"reaction","target_message_id":"mine","emoji":"👍"
    })
    .to_string();
    let (state, provider, dir) = setup_message(reaction, false, false);
    let mut target = feed_test_message("mine", CHAT, 1);
    target.is_from_me = true;
    target.original_text = Some("mine".into());
    state.store.add_message(&target).unwrap();
    during_picture_wait(&state, |store| {
        target.content_json = serde_json::json!({"type":"text","body":"updated"}).to_string();
        target.original_text = Some("updated".into());
        assert!(store.record_message_edit(&target, 17).unwrap().is_some());
    })
    .await;
    assert!(provider.sent.lock().unwrap().is_empty());
    assert_eq!(state.store.ready_notification_ids().unwrap(), [ID]);
    deliver_notification(&state, ID).await.unwrap();
    let expected = "Reacted 👍 to “updated”";
    assert_previews(&provider, expected, expected);
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn device_lookup_failure_during_reload_preserves_the_remaining_alert() {
    let (state, provider, dir) = setup(false, true);
    deliver_notification(&state, ID).await.unwrap();
    assert_eq!(provider.sent.lock().unwrap().len(), 1);
    let db = rusqlite::Connection::open(dir.join("messages.db")).unwrap();
    db.execute_batch("ALTER TABLE push_devices RENAME TO unavailable_registrations;")
        .unwrap();
    deliver_notification(&state, ID).await.unwrap();
    assert_eq!(state.store.ready_notification_ids().unwrap(), [ID]);
    db.execute_batch("ALTER TABLE unavailable_registrations RENAME TO push_devices;")
        .unwrap();
    deliver_notification(&state, ID).await.unwrap();
    assert_previews(&provider, ID, "Ahora");
    assert!(state.store.ready_notification_ids().unwrap().is_empty());
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn failed_reservation_does_not_dispatch_or_lose_the_alert() {
    let (state, provider, dir) = setup(false, false);
    let db = rusqlite::Connection::open(dir.join("messages.db")).unwrap();
    db.execute_batch(
        "CREATE TRIGGER block_reservation BEFORE UPDATE OF attempted_installations
        ON pending_notifications BEGIN SELECT RAISE(ABORT, 'interrupted write'); END;",
    )
    .unwrap();
    deliver_notification(&state, ID).await.unwrap();
    assert!(provider.sent.lock().unwrap().is_empty());
    assert_eq!(state.store.ready_notification_ids().unwrap(), [ID]);
    db.execute_batch("DROP TRIGGER block_reservation;").unwrap();
    deliver_notification(&state, ID).await.unwrap();
    assert_previews(&provider, ID, ID);
    assert!(state.store.ready_notification_ids().unwrap().is_empty());
    std::fs::remove_dir_all(dir).unwrap();
}
