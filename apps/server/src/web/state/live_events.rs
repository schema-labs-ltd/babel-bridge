use super::*;
use crate::{incoming::NotificationDispatch, storage::QueuedPush};

impl AppState {
    /// Broadcast a new message
    pub fn broadcast_message(&self, message: StoredMessage) {
        let _ = self
            .broadcast_tx
            .send(live_event_for_message(message, false));
    }

    /// Broadcast a message from a WhatsApp history sync. The apps show it like
    /// a new one; the flag travels with the event so MCP events skip it.
    pub fn broadcast_history_message(&self, message: StoredMessage) {
        let _ = self
            .broadcast_tx
            .send(live_event_for_message(message, true));
    }

    pub fn broadcast_receipt(&self, message_ids: Vec<String>, status: String) {
        let _ = self.broadcast_tx.send(WebSocketEvent::Receipt {
            message_ids,
            status,
        });
    }

    pub async fn send_push_notification(&self, message: &StoredMessage) -> NotificationDispatch {
        let Some(client) = &self.push_notifications else {
            return NotificationDispatch::Complete;
        };
        let reaction_target = if message.content_type.eq_ignore_ascii_case("reaction") {
            let id = message
                .content
                .as_ref()
                .and_then(|content| content.get("target_message_id"))
                .and_then(serde_json::Value::as_str);
            match id.map(|id| self.store.get_message_by_id(id)).transpose() {
                Ok(target) => target.flatten(),
                Err(_) => {
                    warn!("Could not check the queued reaction target");
                    return NotificationDispatch::Reload;
                }
            }
        } else {
            None
        };
        if !should_send_push_notification(message, reaction_target.as_ref()) {
            tracing::debug!("Skipping reaction push because its target was not sent by the user");
            return NotificationDispatch::Complete;
        }
        let devices = match self.store.list_push_registrations() {
            Ok(devices) => devices,
            Err(_) => {
                self.live_push_evidence.registration_error();
                return NotificationDispatch::Reload;
            }
        };
        if devices.is_empty() {
            self.live_push_evidence.no_registrations();
            return NotificationDispatch::Complete;
        }

        let badge = self.store.total_unread_count().unwrap_or_default().max(0);
        let avatar_jid = if message.chat_type == "group" {
            message.sender_phone.as_deref().map(|value| {
                if value.contains('@') {
                    value.to_string()
                } else {
                    format!("{value}@s.whatsapp.net")
                }
            })
        } else {
            Some(message.contact_id.clone())
        };
        let avatar_url = match avatar_jid {
            Some(jid) => tokio::time::timeout(
                std::time::Duration::from_secs(2),
                self.get_profile_picture(&jid),
            )
            .await
            .ok()
            .flatten(),
            None => None,
        };
        let notification = PushNotification::from_message_with_context(
            message,
            badge,
            avatar_url.as_deref(),
            reaction_target.as_ref(),
        )
        .with_recipient_count(
            self.store
                .notification_recipient_count(&message.contact_id)
                .unwrap_or_else(|error| {
                    warn!("Unable to load group notification context: {error}");
                    None
                }),
        )
        .with_message_tone(
            self.store
                .message_tone_settings(Some(&message.contact_id))
                .map(|settings| settings.effective_tone)
                .unwrap_or_else(|error| {
                    warn!("Unable to load message ringtone: {error}");
                    // A storage failure must not unexpectedly make a silenced chat audible.
                    crate::message_tones::MessageTone::Silent
                }),
        );
        for registration in devices {
            // The avatar lookup or another device's send can outlast a
            // read, deletion, edit or unregister. Check again after each wait.
            match self.store.claim_queued_push(
                &registration.device,
                message,
                reaction_target.as_ref(),
            ) {
                Ok(QueuedPush::Send) => {}
                Ok(QueuedPush::Skip) => continue,
                Ok(QueuedPush::Reload) => return NotificationDispatch::Reload,
                Err(_) => {
                    self.live_push_evidence.registration_error();
                    return NotificationDispatch::Reload;
                }
            }
            let result = client.send(&registration.device, &notification).await;
            self.live_push_evidence
                .record(&registration.device.environment, &result);
            if matches!(
                result,
                Ok(ApnsSendOutcome::RemoveDevice | ApnsSendOutcome::RemoveDeviceForTopic)
            ) && self
                .store
                .remove_rejected_registration(&registration)
                .is_err()
            {
                self.live_push_evidence.registration_error();
            }
        }
        NotificationDispatch::Complete
    }

    /// Broadcast a typing indicator
    pub fn broadcast_typing(&self, chat_id: String, user_id: String, state: String) {
        tracing::info!(state = %state, "Broadcasting typing event");
        let result = self.broadcast_tx.send(WebSocketEvent::Typing {
            chat_id,
            user_id,
            state,
        });
        if let Err(e) = result {
            tracing::warn!("Failed to broadcast typing event: {}", e);
        }
    }

    /// Broadcast a mark-as-read event (chat was read from another device)
    /// Tell clients which chats' unread badges cleared because the user read
    /// or answered them.
    pub fn broadcast_read_elsewhere(&self, chats: Vec<crate::storage::ReadElsewhere>) {
        for chat in chats {
            let _ = self.broadcast_tx.send(WebSocketEvent::MessagesViewed {
                chat_id: chat.chat_id,
                message_ids: chat.message_ids,
                unread_count: chat.unread_count,
            });
        }
    }

    /// The user's message `id` was sent, here or on another device, so the
    /// chat is read up to it. A failure only leaves a badge up, so it is logged.
    pub fn read_chat_before_reply(&self, id: &str) {
        match self.store.record_reply(id) {
            Ok(chats) => self.broadcast_read_elsewhere(chats),
            Err(error) => warn!("Could not clear unread messages before a reply: {error}"),
        }
    }

    pub fn broadcast_mark_as_read(&self, chat_id: String) {
        let _ = self
            .broadcast_tx
            .send(WebSocketEvent::MarkAsRead { chat_id });
    }

    /// Get next request ID
    pub fn next_request_id(&self) -> i32 {
        self.request_id_counter.fetch_add(1, Ordering::SeqCst)
    }
}

impl AppState {
    /// An app came to the front of the user, or left it. The first one in front marks the
    /// account online, as WhatsApp Web does, because WhatsApp only sends typing indicators to
    /// an online device. When none is left the account goes offline again, so the phone gets
    /// its notifications back.
    pub fn app_presence_changed(self: &Arc<Self>, active: bool) {
        let mut apps = self.active_apps.lock().unwrap_or_else(|e| e.into_inner());
        if active {
            *apps += 1;
            if *apps == 1 {
                self.want_presence(true);
            }
        } else if *apps > 0 {
            *apps -= 1;
            if *apps == 0 {
                self.want_presence(false);
            }
        }
    }

    /// Resend the presence the apps need, after the bridge reconnects.
    pub fn refresh_presence(self: &Arc<Self>) {
        let apps = self.active_apps.lock().unwrap_or_else(|e| e.into_inner());
        if *apps > 0 {
            self.want_presence(true);
        }
    }

    /// Hands the wanted presence to the worker, which sends the latest one once the bridge
    /// takes commands. Changes made meanwhile collapse into that latest one, in order.
    fn want_presence(self: &Arc<Self>, available: bool) {
        self.presence_worker.call_once(|| {
            let mut wanted = self.presence.subscribe();
            let state = Arc::downgrade(self);
            tokio::spawn(async move {
                while wanted.changed().await.is_ok() {
                    let Some(available) = *wanted.borrow_and_update() else {
                        continue;
                    };
                    let Some(state) = state.upgrade() else { break };
                    if let Err(error) = state
                        .send_bridge_command(BridgeCommand::SetPresence { available })
                        .await
                    {
                        tracing::debug!(%error, "Presence not sent");
                    }
                }
            });
        });
        self.presence.send_replace(Some(available));
    }
}
