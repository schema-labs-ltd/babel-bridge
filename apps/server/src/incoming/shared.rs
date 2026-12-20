//! Callers poll the same future. A disconnect drops just that subscription.
//! The registry holds a weak reference, so losing the last caller cancels work
//! and releases a processing claim, with no detached tasks or result cache.
use super::*;
use crate::storage::TranslationSource;
use crate::translation::{IncomingSettings, TranslationResult, TranslationService};
use futures::future::{BoxFuture, FutureExt, Shared, WeakShared};
use std::{collections::HashMap, sync::Mutex};
use uuid::Uuid;

#[derive(Debug, Clone, Copy)]
pub(crate) enum Failure {
    Unavailable,
    Missing,
    NoText,
    Disabled,
    Changed,
    Provider,
    Storage,
    Busy,
}

#[derive(Clone)]
struct Completed {
    output: Arc<TranslationResult>,
    settings: IncomingSettings,
    source: Arc<TranslationSource>,
}

type Outcome = Result<Completed, Failure>;
type Work = BoxFuture<'static, Outcome>;
type Request = Shared<Work>;

struct Active {
    epoch: u64,
    source: Arc<TranslationSource>,
    settings: IncomingSettings,
    worker: Option<TranslationClaim>,
    work: WeakShared<Work>,
}

#[derive(Default)]
pub(crate) struct Translations(Mutex<HashMap<Uuid, Active>>);

pub(crate) async fn manual(
    state: &Arc<AppState>,
    id: &str,
    contact: &str,
) -> Result<Arc<TranslationResult>, Failure> {
    let (epoch, work) = state.translation_snapshot(|| register(state, id, Some(contact), None));
    let result = work?.await;
    // Another caller may have completed the future before we were scheduled.
    let _guard = state.translation_session(epoch).ok_or(Failure::Changed)?;
    let completed = result?;
    let translator = state.translator().ok_or(Failure::Changed)?;
    translator.with_incoming_settings(|current| {
        if !completed.settings.matches(&current)
            || !state
                .store
                .translation_is_current(&completed.source)
                .map_err(|_| Failure::Storage)?
        {
            return Err(Failure::Changed);
        }
        Ok(completed.output)
    })
}

pub(crate) async fn translate_next(state: &Arc<AppState>) -> anyhow::Result<bool> {
    let work = {
        let _account = state.translation_account.lock().unwrap();
        if *state.shutdown.borrow() {
            return Ok(false);
        }
        let Some(claim) = state.store.claim_translation()? else {
            return Ok(false);
        };
        match register(state, &claim.message_id, None, Some(&claim)) {
            Ok(work) => work,
            Err(error) => {
                if *state.shutdown.borrow() {
                    return Ok(false);
                }
                match error {
                    Failure::Missing | Failure::Disabled => {
                        state.store.discard_translation(&claim)?
                    }
                    _ => state.store.retry_translation(&claim)?,
                }
                tracing::warn!("Could not start queued translation: {error:?}");
                return Ok(true);
            }
        }
    };
    if let Err(error) = work.await {
        tracing::warn!("Background translation deferred: {error:?}");
    }
    Ok(true)
}

// Claims and registration are serialized with logout and completion. An
// automatic caller can attach its freshly acquired claim to a manual request.
fn register(
    state: &Arc<AppState>,
    id: &str,
    contact: Option<&str>,
    worker: Option<&TranslationClaim>,
) -> Result<Request, Failure> {
    if *state.shutdown.borrow() {
        return Err(Failure::Unavailable);
    }
    let translator = state.translator().ok_or(Failure::Unavailable)?;
    let epoch = state.voice_epoch.load(Ordering::SeqCst);
    let target = worker.map_or(TranslationTarget::Manual(id), TranslationTarget::Claimed);
    let source = state
        .store
        .translation_source(target)
        .map_err(|_| Failure::Storage)?
        .ok_or(Failure::Missing)?;
    let key = &source.key;
    if key.outgoing || contact.is_some_and(|chat| chat != key.contact) {
        return Err(Failure::Missing);
    }
    if key.text.is_none() {
        return Err(Failure::NoText);
    }
    if !key.enabled {
        return Err(Failure::Disabled);
    }
    let settings = translator.with_incoming_settings(|current| current);
    let mut active = state.translations.0.lock().unwrap();
    for entry in active.values_mut() {
        let claim = entry.worker.as_ref().or(entry.source.processing.as_ref());
        if entry.epoch == epoch
            && entry.settings.matches(&settings)
            && entry.source.valid()
            && entry.source.key == *key
            && (claim == source.processing.as_ref() || (claim.is_none() && worker.is_some()))
        {
            if let Some(work) = entry.work.upgrade() {
                if let Some(worker) = worker {
                    entry.worker = Some(worker.clone());
                }
                return Ok(work);
            }
        }
    }

    // Bound even a burst of distinct manual translations. Matching callers
    // can still join at capacity. The two fixed workers keep draining the queue.
    if worker.is_none() && active.len() >= 64 {
        return Err(Failure::Busy);
    }

    // A fresh manual request can supersede a worker after a settings
    // change. Transfer only that exact live claim so the old operation
    // cannot move it to backoff while the new request is in progress.
    let worker = worker.cloned().or_else(|| {
        let claim = source.processing.as_ref()?;
        let previous = active
            .values_mut()
            .find(|entry| entry.epoch == epoch && entry.worker.as_ref() == Some(claim))?;
        previous.source.invalidate();
        previous.worker.take()
    });
    let id = Uuid::new_v4();
    let owner = Owner {
        id,
        state: state.clone(),
    };
    let work = owner
        .run(source.clone(), translator.clone(), settings.clone())
        .boxed()
        .shared();
    active.insert(
        id,
        Active {
            epoch,
            source,
            settings,
            worker,
            work: work.downgrade().unwrap(),
        },
    );
    Ok(work)
}

struct Owner {
    id: Uuid,
    state: Arc<AppState>,
}

impl Owner {
    fn retire(&self) -> Option<Active> {
        self.state.translations.0.lock().unwrap().remove(&self.id)
    }

    async fn run(
        self,
        source: Arc<TranslationSource>,
        translator: Arc<TranslationService>,
        settings: IncomingSettings,
    ) -> Outcome {
        let state = &self.state;
        let key = &source.key;
        let translate = settings.track(translator.process_text(
            key.text.as_deref().expect("checked when registering"),
            key.language.as_deref(),
            key.style.as_deref(),
        ));
        // Prevent one provider panic from poisoning every caller of Shared.
        let result = tokio::select! {
            biased;
            _ = state.wait_for_shutdown(Duration::from_secs(90)) => Err(Failure::Provider),
            result = std::panic::AssertUnwindSafe(translate).catch_unwind() => {
                match result {
                    Ok(Ok(output)) => Ok(output),
                    _ => Err(Failure::Provider),
                }
            },
        };
        let _account = state.translation_account.lock().unwrap();
        let entry = self.retire().unwrap();
        if entry.epoch != state.voice_epoch.load(Ordering::SeqCst) {
            return Err(Failure::Changed);
        }
        let outcome = result.and_then(|result| finish(state, &entry, &translator, result));
        if outcome.is_err() {
            retry(state, &entry);
        }
        outcome
    }
}

impl Drop for Owner {
    fn drop(&mut self) {
        // Only cancellation or unwinding can leave an entry here. Always
        // drop the registry lock before taking the account lock.
        if let Some(entry) = self.retire() {
            if let Some(_account) = self.state.translation_session(entry.epoch) {
                retry(&self.state, &entry);
            }
        }
    }
}

fn retry(state: &AppState, entry: &Active) {
    // Startup recovers interrupted processing immediately. Shutdown isn't a
    // failed provider attempt and must not introduce a retry delay.
    if *state.shutdown.borrow() {
        return;
    }
    if let Some(claim) = &entry.worker {
        if let Err(error) = state.store.retry_translation(claim) {
            tracing::error!("Could not retry queued translation: {error}");
        }
    }
}

fn finish(
    state: &AppState,
    entry: &Active,
    translator: &TranslationService,
    result: TranslationResult,
) -> Outcome {
    let key = &entry.source.key;
    // Same-account work can be billed even when its input changed in flight.
    if result.usage.input_tokens > 0 {
        let operation = if !result.needs_translation {
            "detect_language"
        } else if entry.worker.is_some() {
            "translate_incoming"
        } else {
            "manual_translate"
        };
        if let Err(error) =
            state
                .store
                .record_usage(Some(&key.contact), Some(&key.id), &result.usage, operation)
        {
            tracing::warn!("Could not record translation usage: {error}");
        }
    }
    if *state.shutdown.borrow() || !translator.is_configured() {
        return Err(Failure::Changed);
    }
    if result.needs_translation
        && result
            .translated_text
            .as_deref()
            .is_none_or(|text| text.trim().is_empty())
    {
        return Err(Failure::Provider);
    }
    translator.with_incoming_settings(|current| {
        if !entry.settings.matches(&current) {
            return Err(Failure::Changed);
        }
        let claim = entry.worker.as_ref().or(entry.source.processing.as_ref());
        let message = state
            .store
            .finish_translation(
                TranslationTarget::Active(&entry.source, claim),
                result.translated_text.as_deref(),
                &result.source_language,
                result.needs_translation,
                key.text.as_deref(),
                key.revision,
            )
            .map_err(|_| Failure::Storage)?
            .ok_or(Failure::Changed)?;
        let _ = state
            .broadcast_tx
            .send(WebSocketEvent::MessageUpdated { message });
        Ok(Completed {
            output: Arc::new(result),
            settings: entry.settings.clone(),
            source: entry.source.clone(),
        })
    })
}
