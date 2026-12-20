use super::*;
use crate::bridge::BridgeEvent;
use serde_json::json;

const CHAT: &str = "family@g.us";
const OTHER: &str = "neighbours@g.us";

fn queue(state: &AppState, id: &str, chat: &str, timestamp: i64, reaction: bool) {
    state
        .store
        .upsert_contact(chat, None, None, Some("group"), timestamp)
        .unwrap();
    let mut item = feed_test_message(id, chat, timestamp);
    if reaction {
        item.content_json =
            json!({"type":"reaction","target_message_id":"original","emoji":"👍"}).to_string();
    }
    state
        .store
        .add_message_with_notification(&item, Some(false))
        .unwrap();
}

async fn mark(state: &Arc<AppState>, event: serde_json::Value) {
    let event: BridgeEvent = serde_json::from_value(event).unwrap();
    crate::handle_web_event(event, state, &state.store, None)
        .await
        .unwrap();
}

fn badge(state: &AppState, chat: &str) -> i32 {
    state.store.get_contact(chat).unwrap().unwrap().unread_count
}

#[tokio::test]
async fn delayed_chat_mark_preserves_newer_and_same_second_arrivals() {
    let (state, dir) = test_state(None);
    for (id, ts, reaction) in [
        ("older", 90000, false),
        ("older-reaction", 93211, true),
        ("seen", 100000, false),
        ("seen-reaction", 100612, true),
        ("same-second", 100000, false),
        ("other-reaction", 100701, true),
        ("newer", 101000, false),
    ] {
        queue(&state, id, CHAT, ts, reaction);
    }
    queue(&state, "unrelated", OTHER, 88000, false);
    let mut events = state.broadcast_tx.subscribe();
    let event = json!({"type":"mark_as_read","chat_id":CHAT,"last_message_timestamp":100,
        "message_ids":["seen","seen-reaction","seen","unknown","newer","unrelated"]});
    mark(&state, event.clone()).await;
    assert_eq!(badge(&state, CHAT), 2);
    assert_eq!(badge(&state, OTHER), 1);
    assert_eq!(
        state.store.ready_notification_ids().unwrap(),
        ["unrelated", "same-second", "other-reaction", "newer"]
    );
    let WebSocketEvent::MessagesViewed {
        chat_id,
        mut message_ids,
        unread_count,
    } = events.try_recv().unwrap()
    else {
        panic!("partial read must broadcast the remaining count")
    };
    message_ids.sort();
    assert_eq!(chat_id, CHAT);
    assert_eq!(message_ids, ["older", "seen"]);
    assert_eq!(unread_count, 2);
    mark(&state, event).await;
    assert_eq!(badge(&state, CHAT), 2);
    assert!(events.try_recv().is_err());
    assert!(state
        .store
        .pending_read_receipts(i64::MAX)
        .unwrap()
        .is_empty());
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn timestamp_without_keys_clears_only_strictly_earlier_messages() {
    let (state, dir) = test_state(None);
    queue(&state, "before", CHAT, 49999, false);
    queue(&state, "boundary", CHAT, 50000, false);
    mark(
        &state,
        json!({"type":"mark_as_read","chat_id":CHAT,"last_message_timestamp":50}),
    )
    .await;
    assert_eq!(badge(&state, CHAT), 1);
    assert_eq!(state.store.ready_notification_ids().unwrap(), ["boundary"]);
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn read_keys_without_a_clock_are_limited_to_the_named_chat() {
    let (state, dir) = test_state(None);
    queue(&state, "before", CHAT, 40000, false);
    queue(&state, "seen", CHAT, 50000, false);
    queue(&state, "newer", CHAT, 60000, false);
    queue(&state, "unrelated", OTHER, 90000, false);
    for keys in [vec!["unrelated"], vec!["missing"]] {
        mark(
            &state,
            json!({"type":"mark_as_read","chat_id":CHAT,"message_ids":keys}),
        )
        .await;
        assert_eq!(badge(&state, CHAT), 3);
    }
    mark(
        &state,
        json!({"type":"mark_as_read","chat_id":CHAT,"message_ids":["seen","unrelated"]}),
    )
    .await;
    assert_eq!(badge(&state, CHAT), 1);
    assert_eq!(badge(&state, OTHER), 1);
    assert_eq!(
        state.store.ready_notification_ids().unwrap(),
        ["newer", "unrelated"]
    );
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn invalid_read_times_never_clear_a_chat_and_legacy_marks_remain_badge_only() {
    let (state, dir) = test_state(None);
    queue(&state, "newer", CHAT, 60000, false);
    for timestamp in [-1, 0, i64::MAX, 1_800_000_000_000] {
        mark(
            &state,
            json!({"type":"mark_as_read","chat_id":CHAT,"last_message_timestamp":timestamp}),
        )
        .await;
        assert_eq!(badge(&state, CHAT), 1);
    }
    let mut events = state.broadcast_tx.subscribe();
    mark(&state, json!({"type":"mark_as_read","chat_id":CHAT})).await;
    assert_eq!(badge(&state, CHAT), 0);
    assert!(
        matches!(events.try_recv().unwrap(), WebSocketEvent::MarkAsRead { chat_id } if chat_id == CHAT)
    );
    assert_eq!(state.store.ready_notification_ids().unwrap(), ["newer"]);
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn a_known_phone_and_lid_resolve_one_shared_read_boundary() {
    let (state, dir) = test_state(None);
    let phone = "123@s.whatsapp.net";
    let lid = "987@lid";
    queue(&state, "history", lid, 33000, false);
    queue(&state, "reaction", lid, 34000, true);
    queue(&state, "seen", phone, 50000, false);
    queue(&state, "same", lid, 50000, false);
    queue(&state, "after", phone, 51000, false);
    queue(&state, "group", OTHER, 12000, false);
    let mut events = state.broadcast_tx.subscribe();
    mark(
        &state,
        json!({"type":"mark_as_read","chat_id":phone,"alternate_chat_id":lid,
        "message_ids":["seen","group"]}),
    )
    .await;
    assert_eq!(badge(&state, phone), 1);
    assert_eq!(badge(&state, lid), 1);
    assert_eq!(
        state.store.ready_notification_ids().unwrap(),
        ["group", "same", "after"]
    );
    let mut updated = vec![];
    while let Ok(WebSocketEvent::MessagesViewed {
        chat_id,
        unread_count,
        ..
    }) = events.try_recv()
    {
        updated.push(chat_id);
        assert_eq!(unread_count, 1);
    }
    updated.sort();
    assert_eq!(updated, [phone, lid]);
    mark(
        &state,
        json!({"type":"mark_as_read","chat_id":phone,"alternate_chat_id":OTHER,
        "last_message_timestamp":40}),
    )
    .await;
    assert_eq!(badge(&state, OTHER), 1);
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn skewed_clocks_only_clear_known_keys_in_the_chat() {
    for timestamp in [chrono::Utc::now().timestamp() + 30, 0, 1_800_000_000_000] {
        let (state, dir) = test_state(None);
        queue(&state, "unnamed", CHAT, 10000, false);
        queue(&state, "seen", CHAT, 20000, false);
        queue(&state, "reaction", CHAT, 20001, true);
        queue(&state, "new", CHAT, 22000, false);
        mark(
            &state,
            json!({"type":"mark_as_read","chat_id":CHAT,"last_message_timestamp":timestamp,
            "message_ids":["seen","reaction"]}),
        )
        .await;
        assert_eq!(badge(&state, CHAT), 2);
        assert_eq!(
            state.store.ready_notification_ids().unwrap(),
            ["unnamed", "new"]
        );
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[tokio::test]
async fn valid_range_reconciles_an_unbacked_history_badge_only_when_covered() {
    let (state, dir) = test_state(None);
    state
        .store
        .upsert_contact(CHAT, None, None, Some("group"), 100_000)
        .unwrap();
    state.store.set_unread_count(CHAT, 3).unwrap();
    let mut events = state.broadcast_tx.subscribe();
    for timestamp in [99, 100, 0, i64::MAX] {
        mark(
            &state,
            json!({"type":"mark_as_read","chat_id":CHAT,"last_message_timestamp":timestamp}),
        )
        .await;
        assert_eq!(badge(&state, CHAT), 3);
    }
    assert!(events.try_recv().is_err());
    let covered = json!({"type":"mark_as_read","chat_id":CHAT,"last_message_timestamp":101});
    mark(&state, covered.clone()).await;
    assert_eq!(badge(&state, CHAT), 0);
    assert!(
        matches!(events.try_recv().unwrap(), WebSocketEvent::MessagesViewed{chat_id, message_ids, unread_count:0} if chat_id==CHAT && message_ids.is_empty())
    );
    mark(&state, covered).await;
    assert!(events.try_recv().is_err());
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn partial_reads_subtract_known_ids_until_the_missing_history_is_covered() {
    let (state, dir) = test_state(None);
    queue(&state, "early", CHAT, 100_000, false);
    queue(&state, "last", CHAT, 200_000, false);
    state.store.set_unread_count(CHAT, 5).unwrap();
    let earlier = json!({"type":"mark_as_read","chat_id":CHAT,"last_message_timestamp":150});
    mark(&state, earlier.clone()).await;
    assert_eq!(badge(&state, CHAT), 4);
    mark(&state, earlier).await;
    assert_eq!(badge(&state, CHAT), 4);
    assert_eq!(state.store.ready_notification_ids().unwrap(), ["last"]);
    mark(&state, json!({"type":"mark_as_read","chat_id":CHAT,"last_message_timestamp":200,"message_ids":["last"]})).await;
    assert_eq!(badge(&state, CHAT), 3);
    mark(
        &state,
        json!({"type":"mark_as_read","chat_id":CHAT,"last_message_timestamp":201}),
    )
    .await;
    assert_eq!(badge(&state, CHAT), 0);
    assert!(state.store.ready_notification_ids().unwrap().is_empty());
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn a_named_outgoing_message_and_an_unknown_date_cannot_prove_missing_history() {
    let (state, dir) = test_state(None);
    state
        .store
        .upsert_contact(CHAT, None, None, Some("group"), 100_000)
        .unwrap();
    state
        .store
        .upsert_contact(OTHER, None, None, Some("group"), 0)
        .unwrap();
    let mut own = feed_test_message("own", CHAT, 100_000);
    own.is_from_me = true;
    state.store.add_message(&own).unwrap();
    for chat in [CHAT, OTHER] {
        state.store.set_unread_count(chat, 3).unwrap();
        mark(
            &state,
            json!({"type":"mark_as_read","chat_id":chat,"last_message_timestamp":100,
            "message_ids":["own"]}),
        )
        .await;
        assert_eq!(badge(&state, chat), 3);
    }
    std::fs::remove_dir_all(dir).unwrap();
}
