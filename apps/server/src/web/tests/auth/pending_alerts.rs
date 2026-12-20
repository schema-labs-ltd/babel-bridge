//! Change the queue while the avatar lookup or a previous send is in flight.

use super::*;
use crate::storage::PushDevice;
use std::sync::Mutex;

const CHAT: &str = "feed@g.us";
const MESSAGE: &str = "queued";

enum DuringFirstSend {
    Read,
    Delete,
    ChangeDevices,
    Nothing,
}

struct Provider {
    store: MessageStore,
    action: DuringFirstSend,
    recipients: Mutex<Vec<String>>,
}

#[async_trait::async_trait]
impl PushSender for Provider {
    async fn send(
        &self,
        device: &PushDevice,
        _: &PushNotification,
    ) -> anyhow::Result<ApnsSendOutcome> {
        self.recipients
            .lock()
            .unwrap()
            .push(device.installation_id.clone());
        if device.installation_id == "first" {
            match self.action {
                DuringFirstSend::Read => {
                    self.store.record_read_elsewhere(&[MESSAGE.into()], true)?;
                }
                DuringFirstSend::Delete => {
                    assert!(self.store.delete_message(MESSAGE)?);
                }
                DuringFirstSend::ChangeDevices => {
                    self.store.delete_push_installation("removed")?;
                    self.store
                        .register_push_device("rotated", &"99".repeat(32), "sandbox")?;
                    self.store
                        .register_push_device("switched", &"44".repeat(32), "production")?;
                    // A refreshed registration for the same destination is still eligible.
                    self.store
                        .register_push_device("unchanged", &"55".repeat(32), "sandbox")?;
                }
                DuringFirstSend::Nothing => {}
            }
        }
        Ok(ApnsSendOutcome::Delivered)
    }
}

fn setup(action: DuringFirstSend) -> (Arc<AppState>, Arc<Provider>, StoredMessage, PathBuf) {
    let (mut state, dir) = test_state(None);
    let provider = Arc::new(Provider {
        store: state.store.clone(),
        action,
        recipients: Mutex::default(),
    });
    Arc::get_mut(&mut state).unwrap().push_notifications = Some(provider.clone());
    for (i, id) in ["first", "removed", "rotated", "switched", "unchanged"]
        .iter()
        .enumerate()
    {
        state
            .store
            .register_push_device(id, &(i + 1).to_string().repeat(64), "sandbox")
            .unwrap();
    }
    state
        .store
        .upsert_contact(CHAT, None, None, Some("group"), 1)
        .unwrap();
    let message = feed_test_message(MESSAGE, CHAT, 1);
    state
        .store
        .add_message_with_notification(&message, Some(false))
        .unwrap();
    assert_eq!(state.store.ready_notification_ids().unwrap(), [MESSAGE]);
    (state, provider, message, dir)
}

#[tokio::test(start_paused = true)]
async fn missing_avatar_reply_releases_the_lookup_and_still_sends_the_alert() {
    let (state, provider, mut message, dir) = setup(DuringFirstSend::Nothing);
    message.sender_phone = Some("sender@example.test".into());
    let (tx, mut commands) = mpsc::channel(1);
    state.set_command_tx(tx).await;
    let mut send = Box::pin(state.send_push_notification(&message));
    assert!(futures::poll!(&mut send).is_pending());
    assert!(matches!(
        commands.try_recv(),
        Ok(BridgeCommand::GetProfilePicture { .. })
    ));
    // Step across the two-second deadline, allowing for timer resolution.
    tokio::time::advance(Duration::from_millis(1999)).await;
    assert!(futures::poll!(&mut send).is_pending());
    assert!(provider.recipients.lock().unwrap().is_empty());
    tokio::time::advance(Duration::from_millis(2)).await;
    assert!(futures::poll!(&mut send).is_ready());
    assert_eq!(provider.recipients.lock().unwrap().len(), 5);
    assert!(state.avatar_cache.read().await.is_empty());
    assert!(state.pending_avatar_requests.lock().unwrap().is_empty());
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn viewed_while_loading_the_avatar_cancels_the_alert() {
    let (state, provider, mut message, dir) = setup(DuringFirstSend::Nothing);
    message.sender_phone = Some("sender@example.test".into());
    let (tx, mut rx) = mpsc::channel(1);
    state.set_command_tx(tx).await;
    let lookup = async {
        let Some(BridgeCommand::GetProfilePicture { request_id, .. }) = rx.recv().await else {
            panic!("expected the avatar request");
        };
        state
            .store
            .record_message_views(CHAT, &[MESSAGE.into()], 2)
            .unwrap();
        state.handle_profile_picture_response(request_id, None);
    };
    tokio::time::timeout(Duration::from_secs(3), async {
        tokio::join!(state.send_push_notification(&message), lookup);
    })
    .await
    .unwrap();
    assert!(state.store.ready_notification_ids().unwrap().is_empty());
    assert!(provider.recipients.lock().unwrap().is_empty());
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn read_or_deleted_after_one_send_cancels_the_rest() {
    for action in [DuringFirstSend::Read, DuringFirstSend::Delete] {
        let (state, provider, message, dir) = setup(action);
        state.send_push_notification(&message).await;
        assert_eq!(*provider.recipients.lock().unwrap(), ["first"]);
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[tokio::test]
async fn recheck_each_live_destination_without_redirecting_the_alert() {
    let (state, provider, message, dir) = setup(DuringFirstSend::ChangeDevices);
    state.send_push_notification(&message).await;
    assert_eq!(*provider.recipients.lock().unwrap(), ["first", "unchanged"]);
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn broadcast_test_also_skips_stale_destinations() {
    let (state, provider, _, dir) = setup(DuringFirstSend::ChangeDevices);
    let response = send_test_push_notification(State(state)).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(*provider.recipients.lock().unwrap(), ["first", "unchanged"]);
    let bytes = axum::body::to_bytes(response.into_body(), 1024)
        .await
        .unwrap();
    let result: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(result["delivered"], 2);
    assert_eq!(result["removed"], 0);
    std::fs::remove_dir_all(dir).unwrap();
}
