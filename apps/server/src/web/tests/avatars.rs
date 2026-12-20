use super::*;

fn request_id(commands: &mut mpsc::Receiver<BridgeCommand>) -> i32 {
    let BridgeCommand::GetProfilePicture { request_id, .. } = commands.try_recv().unwrap() else {
        panic!("expected a picture request");
    };
    request_id
}

#[tokio::test]
async fn cancelling_one_lookup_ignores_its_late_reply_and_keeps_the_other_lookup() {
    let (state, dir) = test_state(None);
    let (tx, mut commands) = mpsc::channel(2);
    state.set_command_tx(tx).await;
    let jid = "first@example.test";
    let mut cancelled = Box::pin(state.get_profile_picture(jid));
    let mut current = Box::pin(state.get_profile_picture(jid));
    assert!(futures::poll!(&mut cancelled).is_pending());
    assert!(futures::poll!(&mut current).is_pending());
    let old_id = request_id(&mut commands);
    let current_id = request_id(&mut commands);
    drop(cancelled);
    assert_eq!(state.pending_avatar_requests.lock().unwrap().len(), 1);
    state.handle_profile_picture_response(old_id, Some("late".into()));
    assert!(futures::poll!(&mut current).is_pending());
    assert!(state.avatar_cache.read().await.is_empty());
    state.handle_profile_picture_response(current_id, Some("current".into()));
    assert_eq!(current.await.as_deref(), Some("current"));
    assert_eq!(
        state.get_profile_picture(jid).await.as_deref(),
        Some("current")
    );
    assert!(commands.is_empty());
    assert!(state.pending_avatar_requests.lock().unwrap().is_empty());
    drop(state);
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn cancellation_while_waiting_for_queue_space_and_send_failure_both_clean_up() {
    let (state, dir) = test_state(None);
    let (tx, commands) = mpsc::channel(1);
    let permit = tx.clone().reserve_owned().await.unwrap();
    state.set_command_tx(tx).await;
    let jid = "queued@example.test";
    let mut lookup = Box::pin(state.get_profile_picture(jid));
    assert!(futures::poll!(&mut lookup).is_pending());
    assert_eq!(state.pending_avatar_requests.lock().unwrap().len(), 1);
    drop(lookup);
    assert!(state.pending_avatar_requests.lock().unwrap().is_empty());
    drop(permit);
    assert!(commands.is_empty());
    drop(commands);
    assert_eq!(state.get_profile_picture(jid).await, None);
    assert!(state.pending_avatar_requests.lock().unwrap().is_empty());
    assert!(state.avatar_cache.read().await.is_empty());
    drop(state);
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn a_bridge_reply_without_a_picture_is_still_cached() {
    let (state, dir) = test_state(None);
    let (tx, mut commands) = mpsc::channel(1);
    state.set_command_tx(tx).await;
    let jid = "empty@example.test";
    let mut lookup = Box::pin(state.get_profile_picture(jid));
    assert!(futures::poll!(&mut lookup).is_pending());
    state.handle_profile_picture_response(request_id(&mut commands), None);
    assert_eq!(lookup.await, None);
    assert_eq!(state.get_profile_picture(jid).await, None);
    assert!(commands.is_empty());
    assert!(state.pending_avatar_requests.lock().unwrap().is_empty());
    drop(state);
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test(start_paused = true)]
async fn the_normal_lookup_still_allows_ten_seconds_for_a_reply() {
    let (state, dir) = test_state(None);
    let (tx, mut commands) = mpsc::channel(1);
    state.set_command_tx(tx).await;
    let mut lookup = Box::pin(state.get_profile_picture("slow@example.test"));
    assert!(futures::poll!(&mut lookup).is_pending());
    let id = request_id(&mut commands);
    tokio::time::advance(Duration::from_millis(9999)).await;
    assert!(futures::poll!(&mut lookup).is_pending());
    tokio::time::advance(Duration::from_millis(2)).await;
    assert_eq!(futures::poll!(&mut lookup), std::task::Poll::Ready(None));
    assert!(state.pending_avatar_requests.lock().unwrap().is_empty());
    state.handle_profile_picture_response(id, Some("late".into()));
    assert!(state.avatar_cache.read().await.is_empty());
    drop(lookup);
    drop(state);
    std::fs::remove_dir_all(dir).unwrap();
}
