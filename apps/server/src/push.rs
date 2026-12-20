use anyhow::{anyhow, bail, Context, Result};
use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};
use serde::Serialize;
use serde_json::{json, Value};

use crate::storage::{PushDevice, StoredMessage};

mod evidence;
mod payload;
pub(crate) use evidence::LivePushEvidence;
use evidence::PushFailure;

const SANDBOX_APNS_HOST: &str = "https://api.sandbox.push.apple.com";
const PRODUCTION_APNS_HOST: &str = "https://api.push.apple.com";
const MESSAGE_CATEGORY: &str = "MESSAGE_CATEGORY";
const DISPLAY_NAME_LIMIT: usize = 100;
const PROVIDER_TOKEN_REFRESH_SECONDS: i64 = 50 * 60;

pub struct ApnsClient {
    client: reqwest::Client,
    key_id: String,
    team_id: String,
    bundle_id: String,
    encoding_key: EncodingKey,
    provider_tokens: ProviderTokenCache,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApnsSendOutcome {
    Delivered,
    RemoveDevice,
    RemoveDeviceForTopic,
}

#[derive(Debug)]
enum ApnsRequestOutcome {
    Complete(ApnsSendOutcome),
    RefreshProviderToken,
    Rejected(PushFailure),
}

impl ApnsRequestOutcome {
    // Keep provider response text out of errors, including nested causes.
    fn rejection(status: reqwest::StatusCode, reason: Option<&str>) -> Self {
        match reason {
            Some("DeviceTokenNotForTopic") => Self::Complete(ApnsSendOutcome::RemoveDeviceForTopic),
            _ if status == reqwest::StatusCode::GONE => {
                Self::Complete(ApnsSendOutcome::RemoveDevice)
            }
            Some("BadDeviceToken" | "Unregistered") => {
                Self::Complete(ApnsSendOutcome::RemoveDevice)
            }
            Some("ExpiredProviderToken" | "InvalidProviderToken") => Self::RefreshProviderToken,
            Some("BadTopic" | "MissingTopic" | "TopicDisallowed") => {
                Self::Rejected(PushFailure::Topic)
            }
            Some(
                "MissingProviderToken"
                | "Forbidden"
                | "BadCertificate"
                | "BadCertificateEnvironment",
            ) => Self::Rejected(PushFailure::Authorization),
            _ if status == reqwest::StatusCode::FORBIDDEN => {
                Self::Rejected(PushFailure::Authorization)
            }
            _ => Self::Rejected(PushFailure::Rejected),
        }
    }

    fn into_send_result(self) -> Result<ApnsSendOutcome> {
        match self {
            Self::Complete(outcome) => Ok(outcome),
            Self::RefreshProviderToken => Err(PushFailure::Authorization.into()),
            Self::Rejected(failure) => Err(failure.into()),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct PushNotification {
    payload: Value,
}

#[derive(Serialize)]
struct ProviderTokenClaims<'a> {
    iss: &'a str,
    iat: i64,
}

#[derive(Debug, Clone)]
struct CachedProviderToken {
    value: String,
    issued_at: i64,
}

#[derive(Debug, Default)]
struct ProviderTokenCache {
    cached: tokio::sync::Mutex<Option<CachedProviderToken>>,
}

impl ProviderTokenCache {
    async fn get_or_create<F>(&self, now: i64, sign: F) -> Result<String>
    where
        F: FnOnce(i64) -> Result<String>,
    {
        let mut cached = self.cached.lock().await;
        if let Some(token) = cached.as_ref() {
            if now.saturating_sub(token.issued_at) < PROVIDER_TOKEN_REFRESH_SECONDS {
                return Ok(token.value.clone());
            }
        }

        let value = sign(now)?;
        *cached = Some(CachedProviderToken {
            value: value.clone(),
            issued_at: now,
        });
        Ok(value)
    }

    async fn invalidate_if_matches(&self, value: &str) {
        let mut cached = self.cached.lock().await;
        if cached.as_ref().is_some_and(|token| token.value == value) {
            *cached = None;
        }
    }
}

impl ApnsClient {
    fn http_client() -> reqwest::ClientBuilder {
        reqwest::Client::builder()
            .http2_prior_knowledge()
            .http2_adaptive_window(true)
            .timeout(std::time::Duration::from_secs(15))
    }

    pub fn from_env() -> Result<Option<Self>> {
        let key_id = std::env::var("APNS_KEY_ID").ok();
        let team_id = std::env::var("APNS_TEAM_ID").ok();
        let bundle_id = std::env::var("APNS_BUNDLE_ID").ok();
        let private_key_base64 = std::env::var("APNS_PRIVATE_KEY_BASE64").ok();

        if key_id.is_none()
            && team_id.is_none()
            && bundle_id.is_none()
            && private_key_base64.is_none()
        {
            return Ok(None);
        }

        let key_id = key_id.ok_or_else(|| anyhow!("APNS_KEY_ID is required"))?;
        let team_id = team_id.ok_or_else(|| anyhow!("APNS_TEAM_ID is required"))?;
        let bundle_id = bundle_id.ok_or_else(|| anyhow!("APNS_BUNDLE_ID is required"))?;
        let private_key = BASE64_STANDARD
            .decode(
                private_key_base64.ok_or_else(|| anyhow!("APNS_PRIVATE_KEY_BASE64 is required"))?,
            )
            .context("APNS_PRIVATE_KEY_BASE64 is not valid base64")?;
        let encoding_key = EncodingKey::from_ec_pem(&private_key)
            .context("APNS private key is not a valid EC PKCS#8 key")?;

        Ok(Some(Self {
            client: Self::http_client()
                .build()
                .context("Failed to create APNs HTTP client")?,
            key_id,
            team_id,
            bundle_id,
            encoding_key,
            provider_tokens: ProviderTokenCache::default(),
        }))
    }

    fn sign_provider_token(&self, issued_at: i64) -> Result<String> {
        let mut header = Header::new(Algorithm::ES256);
        header.kid = Some(self.key_id.clone());
        encode(
            &header,
            &ProviderTokenClaims {
                iss: &self.team_id,
                iat: issued_at,
            },
            &self.encoding_key,
        )
        .context("Failed to sign APNs provider token")
    }

    async fn provider_token(&self) -> Result<String> {
        self.provider_tokens
            .get_or_create(chrono::Utc::now().timestamp(), |issued_at| {
                self.sign_provider_token(issued_at)
            })
            .await
            .map_err(|_| PushFailure::Authorization.into())
    }

    async fn send_with_provider_token(
        &self,
        host: &str,
        device: &PushDevice,
        notification: &PushNotification,
        provider_token: &str,
    ) -> Result<ApnsRequestOutcome> {
        let response = self
            .client
            .post(format!("{host}/3/device/{}", device.token))
            .bearer_auth(provider_token)
            .header("apns-topic", &self.bundle_id)
            .header("apns-push-type", "alert")
            .header("apns-priority", "10")
            .header("apns-expiration", "0")
            .header("apns-id", uuid::Uuid::new_v4().to_string())
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(notification.apns_body()?)
            .send()
            .await
            .map_err(PushFailure::from_request)?;

        if response.status().is_success() {
            return Ok(ApnsRequestOutcome::Complete(ApnsSendOutcome::Delivered));
        }

        let status = response.status();
        let body = response.json::<Value>().await.ok();
        let reason = body.as_ref().and_then(|v| v["reason"].as_str());
        Ok(ApnsRequestOutcome::rejection(status, reason))
    }
}

#[async_trait::async_trait]
pub trait PushSender: Send + Sync {
    async fn send(
        &self,
        device: &PushDevice,
        notification: &PushNotification,
    ) -> Result<ApnsSendOutcome>;
}

#[async_trait::async_trait]
impl PushSender for ApnsClient {
    async fn send(
        &self,
        device: &PushDevice,
        notification: &PushNotification,
    ) -> Result<ApnsSendOutcome> {
        let host = match device.environment.as_str() {
            "sandbox" => SANDBOX_APNS_HOST,
            "production" => PRODUCTION_APNS_HOST,
            _ => bail!("Unsupported APNs environment"),
        };
        let provider_token = self.provider_token().await?;

        match self
            .send_with_provider_token(host, device, notification, &provider_token)
            .await?
        {
            ApnsRequestOutcome::RefreshProviderToken => {
                self.provider_tokens
                    .invalidate_if_matches(&provider_token)
                    .await;
                let refreshed_token = self.provider_token().await?;
                self.send_with_provider_token(host, device, notification, &refreshed_token)
                    .await?
                    .into_send_result()
            }
            outcome => outcome.into_send_result(),
        }
    }
}

impl PushNotification {
    pub fn with_message_tone(mut self, tone: crate::message_tones::MessageTone) -> Self {
        if let Some(aps) = self.payload.get_mut("aps").and_then(Value::as_object_mut) {
            match tone.sound_name() {
                Some(name) => {
                    aps.insert("sound".into(), Value::String(name.into()));
                }
                None => {
                    aps.remove("sound");
                }
            }
        }
        self
    }

    pub fn test() -> Self {
        Self {
            payload: json!({
                "aps": {
                    "alert": {
                        "title": "WhatsApp Translator",
                        "body": "Notifications are ready on this iPhone."
                    },
                    "sound": "default"
                },
                "notificationTest": true
            }),
        }
    }

    #[cfg(test)]
    pub fn from_message_with_avatar(
        message: &StoredMessage,
        badge: i32,
        avatar_url: Option<&str>,
    ) -> Self {
        Self::from_message_with_context(message, badge, avatar_url, None)
    }

    pub fn from_message_with_context(
        message: &StoredMessage,
        badge: i32,
        avatar_url: Option<&str>,
        reaction_target: Option<&StoredMessage>,
    ) -> Self {
        let is_group = message.chat_type == "group" || message.contact_id.ends_with("@g.us");
        let conversation_name = message
            .contact_name
            .as_deref()
            .or(message.contact_phone.as_deref())
            .unwrap_or("WhatsApp chat");
        let sender_name = message
            .sender_name
            .as_deref()
            .or(message.sender_phone.as_deref())
            .or(message.contact_name.as_deref())
            .or(message.contact_phone.as_deref())
            .unwrap_or("New WhatsApp message");
        let title = truncate(
            if is_group {
                sender_name
            } else {
                conversation_name
            },
            DISPLAY_NAME_LIMIT,
        );
        let subtitle = if is_group {
            Some(truncate(conversation_name, DISPLAY_NAME_LIMIT))
        } else {
            None
        };
        let body = truncate(&notification_body(message, reaction_target), 500);

        let mut alert = json!({
            "title": title,
            "body": body.clone(),
        });
        if let Some(subtitle) = subtitle {
            alert["subtitle"] = Value::String(subtitle);
        }

        let mut payload = json!({
            "aps": {
                "alert": alert,
                "sound": "default",
                "badge": badge,
                "thread-id": message.contact_id,
                "content-available": 1,
                "mutable-content": 1,
                "category": MESSAGE_CATEGORY,
                "summary-arg": conversation_name,
            },
            "contactId": message.contact_id,
            "messageId": message.id,
            "senderId": message.sender_phone,
            "senderName": sender_name,
            "conversationName": conversation_name,
            "chatType": message.chat_type,
            "messageBody": body,
            "messageBodyIncludesGroup": false,
        });
        if let Some(avatar_url) = avatar_url.filter(|value| !value.trim().is_empty()) {
            payload["avatarUrl"] = Value::String(avatar_url.to_string());
        }
        Self { payload }
    }

    pub fn with_recipient_count(mut self, recipient_count: Option<u32>) -> Self {
        let is_group = self.payload["chatType"] == "group"
            || self.payload["contactId"]
                .as_str()
                .is_some_and(|id| id.ends_with("@g.us"));
        if is_group {
            if let Some(count) = recipient_count.filter(|value| *value > 0) {
                self.payload["recipientCount"] = json!(count);
            }
        }
        self
    }
}

fn notification_body(message: &StoredMessage, reaction_target: Option<&StoredMessage>) -> String {
    if let Some(text) = message
        .translated_text
        .as_deref()
        .filter(|text| !text.trim().is_empty())
    {
        return text.to_string();
    }
    if let Some(text) = message
        .original_text
        .as_deref()
        .filter(|text| !text.trim().is_empty())
    {
        return text.to_string();
    }

    let content = message
        .content
        .clone()
        .or_else(|| serde_json::from_str(&message.content_json).ok());
    if let Some(text) = content.as_ref().and_then(|content| {
        content
            .get("body")
            .or_else(|| content.get("caption"))
            .and_then(Value::as_str)
    }) {
        if !text.trim().is_empty() {
            return text.to_string();
        }
    }

    match message.content_type.to_ascii_lowercase().as_str() {
        "reaction" => {
            let emoji = content
                .as_ref()
                .and_then(|content| content.get("emoji"))
                .and_then(Value::as_str)
                .filter(|emoji| !emoji.trim().is_empty());
            let target = reaction_target
                .map(|target| truncate(&notification_body(target, None), 100))
                .filter(|text| text != "New message");
            match (emoji, target) {
                (Some(emoji), Some(target)) => {
                    format!("Reacted {emoji} to \u{201c}{target}\u{201d}")
                }
                (None, Some(target)) => format!("Reacted to \u{201c}{target}\u{201d}"),
                (Some(emoji), None) => format!("Reacted {emoji} to a message"),
                (None, None) => "Reacted to a message".to_string(),
            }
        }
        "image" => "Photo".to_string(),
        "video" => "Video".to_string(),
        "audio" | "voice note" => "Voice message".to_string(),
        "document" => "Document".to_string(),
        "sticker" => "Sticker".to_string(),
        "location" => "Location".to_string(),
        "contact" => "Contact".to_string(),
        "poll" => "Poll".to_string(),
        "revoked" => "This message was deleted".to_string(),
        _ => "New message".to_string(),
    }
}

fn truncate(value: &str, maximum_characters: usize) -> String {
    let mut characters = value.chars();
    let truncated: String = characters.by_ref().take(maximum_characters).collect();
    if characters.next().is_some() {
        format!("{truncated}…")
    } else {
        truncated
    }
}

#[cfg(test)]
mod tests;
