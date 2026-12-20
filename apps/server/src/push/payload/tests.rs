use super::*;
use crate::message_tones::MessageTone;

fn group() -> StoredMessage {
    StoredMessage {
        id: "message".into(),
        contact_id: "group@g.us".into(),
        timestamp: 1,
        is_from_me: false,
        is_forwarded: false,
        sender_name: Some("Ana".into()),
        sender_phone: None,
        contact_name: Some("Group".into()),
        contact_phone: None,
        chat_type: "group".into(),
        content_type: "Text".into(),
        content_json: "{}".into(),
        content: None,
        original_text: Some("Hola".into()),
        translated_text: Some("Hello".into()),
        source_language: Some("Spanish".into()),
        is_translated: true,
        delivery_status: None,
    }
}

fn notification(
    message: &StoredMessage,
    avatar: Option<&str>,
    tone: MessageTone,
) -> PushNotification {
    PushNotification::from_message_with_avatar(message, 9, avatar)
        .with_recipient_count(Some(4))
        .with_message_tone(tone)
}

fn sent(notification: &PushNotification) -> Value {
    let bytes = notification.apns_body().unwrap();
    assert!(bytes.len() <= APNS_LIMIT, "encoded {} bytes", bytes.len());
    serde_json::from_slice(&bytes).unwrap()
}

#[test]
fn short_alerts_and_the_device_test_are_byte_identical() {
    for alert in [
        notification(
            &group(),
            Some("https://example.test/picture"),
            MessageTone::Orbit,
        ),
        PushNotification::test(),
    ] {
        assert_eq!(
            alert.apns_body().unwrap(),
            serde_json::to_vec(&alert.payload).unwrap()
        );
    }
}

#[test]
fn size_limit_is_inclusive_and_measured_after_tone_and_group_count() {
    let mut alert = notification(&group(), Some("https://example.test/"), MessageTone::Orbit);
    let padding = APNS_LIMIT - serde_json::to_vec(&alert.payload).unwrap().len();
    alert.payload["avatarUrl"] = json!(format!("https://example.test/{}", "a".repeat(padding)));
    assert_eq!(alert.apns_body().unwrap().len(), APNS_LIMIT);
    assert_eq!(sent(&alert), alert.payload);
    alert.payload["avatarUrl"] = json!(format!("https://example.test/{}", "a".repeat(padding + 1)));
    let body = sent(&alert);
    assert_eq!(body["aps"]["sound"], "bb-orbit.wav");
    assert_eq!(body["recipientCount"], 4);
    assert_eq!(body["aps"]["alert"]["body"], "Hello");
}

#[test]
fn a_literal_group_prefix_survives_when_only_the_duplicate_needs_to_go() {
    let mut message = group();
    let text = format!("[Group] {}", "👋".repeat(492));
    message.translated_text = Some(text.clone());
    let alert = notification(
        &message,
        Some("https://example.test/pic"),
        MessageTone::Default,
    );
    assert!(serde_json::to_vec(&alert.payload).unwrap().len() > APNS_LIMIT);
    let body = sent(&alert);
    assert_eq!(body["aps"]["alert"]["body"], text);
    assert_eq!(body["messageBodyIncludesGroup"], false);
    assert!(body.get("messageBody").is_none());
    assert_eq!(body["avatarUrl"], alert.payload["avatarUrl"]);
}

#[test]
fn a_long_direct_alert_keeps_the_full_preview_and_tap_target() {
    let mut message = group();
    message.chat_type = "direct".into();
    message.contact_id = "person@s.whatsapp.net".into();
    message.contact_name = Some("🎁".repeat(2048));
    let text = "👋".repeat(500);
    message.translated_text = Some(text.clone());
    let body = sent(&notification(&message, None, MessageTone::Default));
    let aps = &body["aps"];
    assert_eq!(aps["alert"]["title"], body["conversationName"]);
    assert!(aps["alert"].get("subtitle").is_none());
    assert_eq!(aps["alert"]["body"], text);
    assert_eq!(aps["sound"], "default");
    assert_eq!(body["contactId"], message.contact_id);
    assert_eq!(body["messageId"], message.id);
    assert!(body.get("recipientCount").is_none());
}

#[test]
fn multibyte_and_escaped_alerts_keep_the_translated_body() {
    for text in [
        "👋".repeat(500),
        "\u{0001}".repeat(500),
        "日本語".repeat(165),
    ] {
        let mut message = group();
        message.translated_text = Some(text.clone());
        let alert = notification(&message, Some(&"a".repeat(8192)), MessageTone::Silent);
        let body = sent(&alert);
        assert_eq!(body["aps"]["alert"]["body"], text);
        assert!(body.get("messageBody").is_none() || body["messageBody"] == text);
        assert_eq!(body["messageBodyIncludesGroup"], false);
        assert_eq!(body["aps"]["alert"]["subtitle"], "Group");
        assert_eq!(body["aps"]["thread-id"], message.contact_id);
        assert_eq!(body["contactId"], message.contact_id);
        assert_eq!(body["messageId"], message.id);
        assert_eq!(body["aps"]["badge"], 9);
        assert!(body["aps"].get("sound").is_none());
        assert!(body.get("avatarUrl").is_none());
        assert_eq!(message.translated_text.as_deref(), Some(text.as_str()));
    }
}

#[test]
fn huge_names_and_escaped_text_keep_the_chat_and_a_valid_preview() {
    let mut message = group();
    message.sender_name = Some("🎉".repeat(2000));
    message.contact_name = Some("🌞".repeat(2000));
    message.translated_text = Some("a\u{0002}".repeat(250));
    let body = sent(&notification(&message, None, MessageTone::Orbit));
    let aps = &body["aps"];
    assert_eq!(aps["thread-id"], message.contact_id);
    assert_eq!(body["contactId"], message.contact_id);
    assert_eq!(body["messageId"], message.id);
    assert_eq!(aps["sound"], "bb-orbit.wav");
    assert_eq!(aps["badge"], 9);
    assert_eq!(aps["alert"]["title"], body["senderName"]);
    assert_eq!(aps["alert"]["subtitle"], body["conversationName"]);
    let preview = aps["alert"]["body"]
        .as_str()
        .unwrap()
        .strip_suffix('…')
        .unwrap();
    assert!(!preview.is_empty());
    assert!(message
        .translated_text
        .as_deref()
        .unwrap()
        .starts_with(preview));
}

#[test]
fn keep_both_routing_ids_if_dropping_the_duplicate_contact_is_enough() {
    let mut message = group();
    message.contact_id = "c".repeat(2100);
    message.sender_phone = Some("s".repeat(8192));
    let body = sent(&notification(&message, None, MessageTone::Silent));
    assert!(body.get("senderId").is_none());
    assert_eq!(body["contactId"], message.contact_id);
    assert_eq!(body["messageId"], message.id);
    assert!(body["aps"].get("thread-id").is_none());
    assert_eq!(body["aps"]["alert"]["body"], "Hello");
}

#[test]
fn large_names_cannot_displace_a_chat_target_that_would_otherwise_fit() {
    let mut message = group();
    message.contact_id = "c".repeat(2100);
    message.sender_name = Some("🎉".repeat(2000));
    message.contact_name = Some("🌞".repeat(2000));
    let body = sent(&notification(&message, None, MessageTone::Orbit));
    assert_eq!(body["contactId"], message.contact_id);
    assert_eq!(body["messageId"], message.id);
    assert_eq!(body["aps"]["alert"]["body"], "Hello");
    assert_eq!(body["aps"]["alert"]["title"], body["senderName"]);
    assert_eq!(body["aps"]["alert"]["subtitle"], body["conversationName"]);
    assert_eq!(body["aps"]["sound"], "bb-orbit.wav");
}

#[test]
fn oversized_identifiers_never_route_to_a_truncated_chat_or_message() {
    let mut message = group();
    message.id = "m".repeat(8192);
    let body = sent(&notification(&message, None, MessageTone::Default));
    assert_eq!(body["contactId"], message.contact_id);
    assert_eq!(body["aps"]["thread-id"], message.contact_id);
    assert!(body.get("messageId").is_none());
    message.contact_id = "c".repeat(8192);
    let body = sent(&notification(&message, None, MessageTone::Silent));
    assert!(body.get("contactId").is_none());
    assert!(body.get("messageId").is_none());
    let aps = &body["aps"];
    assert_eq!(aps["badge"], 9);
    assert!(aps.get("thread-id").is_none());
    assert!(aps.get("category").is_none());
    assert!(aps.get("sound").is_none());
    assert_eq!(aps["alert"]["body"], "New message");
}
