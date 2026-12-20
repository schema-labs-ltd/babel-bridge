//! Two workers consume a persisted queue with bounded concurrency. The bridge loop never waits on AI.
use crate::storage::{TranslationClaim, TranslationTarget};
use crate::web::{AppState, WebSocketEvent};
use std::{
    sync::{atomic::Ordering, Arc},
    time::Duration,
};

pub fn start(state: Arc<AppState>, workers: &mut tokio::task::JoinSet<()>) -> anyhow::Result<()> {
    state.store.recover_translations()?;
    workers.spawn(notifications(state.clone()));
    if state.translator().is_none() {
        return Ok(());
    }
    for _ in 0..2 {
        let state = state.clone();
        workers.spawn(async move {
            loop {
                if *state.shutdown.borrow() {
                    break;
                }
                match translate_next(&state).await {
                    Ok(true) => {}
                    Ok(false) => {
                        if state.wait_for_shutdown(Duration::from_millis(500)).await {
                            break;
                        }
                    }
                    Err(error) => {
                        tracing::error!("Translation queue failed: {error}");
                        if state.wait_for_shutdown(Duration::from_secs(5)).await {
                            break;
                        }
                    }
                }
            }
        });
    }
    Ok(())
}

async fn notifications(state: Arc<AppState>) {
    // One consumer reloads the saved message; never use the original bridge
    // snapshot, which predates the asynchronous translation.
    while !*state.shutdown.borrow() {
        match state.store.ready_notification_ids() {
            Ok(ids) => {
                for id in ids {
                    if *state.shutdown.borrow() {
                        return;
                    }
                    if let Err(error) = deliver_notification(&state, &id).await {
                        tracing::warn!("Unable to process queued notification: {error}");
                    }
                }
            }
            Err(error) => tracing::warn!("Notification queue failed: {error}"),
        }
        if state.wait_for_shutdown(Duration::from_millis(250)).await {
            break;
        }
    }
}

pub(crate) enum NotificationDispatch {
    Complete,
    Reload,
}

pub(crate) async fn deliver_notification(state: &AppState, id: &str) -> anyhow::Result<()> {
    if let Some(message) = state.store.get_message_by_id(id)? {
        if let NotificationDispatch::Reload = state.send_push_notification(&message).await {
            return Ok(());
        }
    }
    state.store.finish_notification(id)
}

pub(crate) async fn translate_next(state: &AppState) -> anyhow::Result<bool> {
    let (epoch, claim) = {
        let _guard = state.translation_account.lock().unwrap();
        let epoch = state.voice_epoch.load(Ordering::SeqCst);
        let Some(claim) = state.store.claim_translation()? else {
            return Ok(false);
        };
        (epoch, claim)
    };
    if let Err(error) = translate(state, &claim, epoch).await {
        tracing::warn!("Background translation deferred: {error}");
        if let Some(_guard) = state.translation_session(epoch) {
            state.store.retry_translation(&claim)?;
        }
    }
    Ok(true)
}

async fn translate(state: &AppState, claim: &TranslationClaim, epoch: u64) -> anyhow::Result<()> {
    use anyhow::Context;
    let (message, settings) = {
        let Some(_guard) = state.translation_session(epoch) else {
            return Ok(());
        };
        let Some(input) = state.store.translation_input(claim)? else {
            return state.store.discard_translation(claim);
        };
        input
    };
    let text = message
        .original_text
        .as_deref()
        .context("No text to translate")?;
    let translator = state.translator().context("Translation unavailable")?;
    let result = tokio::time::timeout(
        Duration::from_secs(90),
        translator.process_text(
            text,
            settings.language_override.as_deref(),
            settings.translation_style.as_deref(),
        ),
    )
    .await??;
    let Some(_guard) = state.translation_session(epoch) else {
        return Ok(());
    };
    // A provider call is still billed if an edit or manual translation won.
    if result.usage.input_tokens > 0 {
        if let Err(error) = state.store.record_usage(
            Some(&message.contact_id),
            Some(&message.id),
            &result.usage,
            if result.needs_translation {
                "translate_incoming"
            } else {
                "detect_language"
            },
        ) {
            // Accounting failures must not trigger another billed request.
            tracing::warn!("Failed to record translation usage: {error}");
        }
    }
    anyhow::ensure!(
        !result.needs_translation
            || result
                .translated_text
                .as_deref()
                .is_some_and(|text| !text.trim().is_empty()),
        "Translation returned no translated text"
    );
    if let Some(message) = state.store.finish_translation(
        TranslationTarget::Claimed(claim),
        result.translated_text.as_deref(),
        &result.source_language,
        result.needs_translation,
        message.original_text.as_deref(),
        message.edit_revision(),
    )? {
        let _ = state
            .broadcast_tx
            .send(WebSocketEvent::MessageUpdated { message });
    }
    Ok(())
}

/// Resolve all automatic outgoing messages using the same direction rules.
pub async fn outgoing_language(
    state: &AppState,
    contact_id: &str,
    reply_id: Option<&str>,
) -> anyhow::Result<Option<String>> {
    outgoing_language_for_epoch(
        state,
        contact_id,
        reply_id,
        state.voice_epoch.load(Ordering::SeqCst),
    )
    .await
}

// Voice conversion may already have waited for the previous account.
pub(crate) async fn outgoing_language_for_epoch(
    state: &AppState,
    contact_id: &str,
    reply_id: Option<&str>,
    epoch: u64,
) -> anyhow::Result<Option<String>> {
    use anyhow::Context;
    let session = || {
        state
            .translation_session(epoch)
            .context("Session changed while detecting language. Please reconnect.")
    };
    let (reply, settings) = {
        let _account = session()?;
        let reply = if let Some(id) = reply_id {
            let message = state
                .store
                .get_message_by_id(id)?
                .context("Reply message not found")?;
            anyhow::ensure!(
                message.contact_id == contact_id,
                "Reply belongs to another conversation"
            );
            Some(message)
        } else {
            None
        };
        (reply, state.store.get_conversation_settings(contact_id)?)
    };
    // Keep reply ownership checks above, but bypass all AI detection and
    // translation for a conversation that has not explicitly opted in.
    if !settings.translation_enabled {
        return Ok(None);
    }
    if let Some(language) = settings.language_override.filter(|s| !s.trim().is_empty()) {
        return Ok(Some(language));
    }
    if let Some(message) = reply.filter(|m| !m.is_from_me) {
        if let Some(language) = message.source_language.filter(|s| usable_language(s)) {
            return Ok(Some(language));
        }
        if let Some(text) = message.original_text.filter(|s| !s.trim().is_empty()) {
            let translator = state
                .translator()
                .context("Translation is unavailable; message was not sent")?;
            let (language, usage) = translator.source_language(&text).await?;
            let _account = session()?;
            state.store.record_usage(
                Some(contact_id),
                Some(&message.id),
                &usage,
                "resolve_reply_language",
            )?;
            if usable_language(&language) {
                return Ok(Some(language));
            }
        }
    }
    let messages = {
        let _account = session()?;
        if let Some(language) = state.store.get_conversation_language(contact_id, 10)? {
            return Ok(Some(language));
        }
        state
            .store
            .get_messages_paginated(contact_id, Some(30), None, None, true)?
    };
    for message in messages.iter().rev().filter(|m| !m.is_from_me).take(5) {
        if let Some(text) = message
            .original_text
            .as_deref()
            .filter(|s| !s.trim().is_empty())
        {
            let translator = state
                .translator()
                .context("Translation is unavailable; message was not sent")?;
            let (language, usage) = translator.source_language(text).await?;
            let _account = session()?;
            state.store.record_usage(
                Some(contact_id),
                Some(&message.id),
                &usage,
                "resolve_chat_language",
            )?;
            if usable_language(&language) {
                return Ok(Some(language));
            }
        }
    }
    Ok(state.translator().map(|t| t.default_language().to_string()))
}

fn usable_language(language: &str) -> bool {
    !matches!(
        language.trim().to_lowercase().as_str(),
        "" | "unknown" | "undetermined" | "neutral" | "mixed"
    )
}
