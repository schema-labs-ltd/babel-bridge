use super::*;

const ENQUEUE_TRANSLATION: &str = "
    INSERT OR IGNORE INTO translation_jobs(message_id)
    SELECT m.id FROM messages m JOIN contacts c ON c.id=m.contact_id
    WHERE m.id=? AND m.source_language IS NULL AND c.translation_enabled=1";

/// Ownership lasts for exactly one processing attempt. Recycled message IDs,
/// attempt counters, timestamps and even the original text can all coincide.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct TranslationClaim {
    pub message_id: String,
    token: String,
}

impl TranslationClaim {
    fn active(&self, conn: &Connection) -> Result<bool> {
        Ok(conn
            .prepare_cached(
                "SELECT EXISTS(SELECT 1 FROM translation_jobs
                 WHERE message_id=? AND status='processing' AND claim_token=?)",
            )?
            .query_row(params![self.message_id, self.token], |row| row.get(0))?)
    }
}

#[derive(PartialEq, Eq)]
pub(crate) struct TranslationKey {
    pub id: String,
    pub contact: String,
    pub text: Option<String>,
    pub revision: i64,
    timestamp: i64,
    kind: String,
    pub outgoing: bool,
    pub enabled: bool,
    pub language: Option<String>,
    pub style: Option<String>,
}

impl TranslationKey {
    fn new(message: StoredMessage, settings: ConversationSettings) -> Self {
        Self {
            revision: message.edit_revision(),
            id: message.id,
            contact: message.contact_id,
            outgoing: message.is_from_me,
            timestamp: message.timestamp,
            kind: message.content_type,
            text: message.original_text,
            enabled: settings.translation_enabled,
            language: settings.language_override,
            style: settings.translation_style,
        }
    }
}

/// Only live translations retain an input. Detect delete/reinsert or opt-out
/// followed by opt-in even when every value in the new row is identical.
pub(crate) struct TranslationSource {
    pub key: TranslationKey,
    pub processing: Option<TranslationClaim>,
    invalid: std::sync::atomic::AtomicBool,
}

impl TranslationSource {
    pub fn invalidate(&self) {
        self.invalid
            .store(true, std::sync::atomic::Ordering::Relaxed);
    }

    pub fn valid(&self) -> bool {
        !self.invalid.load(std::sync::atomic::Ordering::Relaxed)
    }

    fn matches(&self, conn: &Connection) -> Result<bool> {
        if !self.valid() {
            return Ok(false);
        }
        Ok(MessageStore::read_translation(conn, &self.key.id)?
            .is_some_and(|(message, settings)| TranslationKey::new(message, settings) == self.key))
    }
}

#[derive(Clone, Copy)]
pub(crate) enum TranslationTarget<'a> {
    Claimed(&'a TranslationClaim),
    Manual(&'a str),
    Active(&'a TranslationSource, Option<&'a TranslationClaim>),
}

impl<'a> TranslationTarget<'a> {
    fn checked_id(self, conn: &Connection) -> Result<Option<&'a str>> {
        match self {
            Self::Manual(id) => Ok(Some(id)),
            Self::Claimed(claim) => Ok(claim.active(conn)?.then_some(claim.message_id.as_str())),
            Self::Active(source, claim) => {
                let key = &source.key;
                if !source.matches(conn)? {
                    return Ok(None);
                }
                if let Some(claim) = claim {
                    return Ok((claim.message_id == key.id && claim.active(conn)?)
                        .then_some(key.id.as_str()));
                }
                // A worker that claimed this ID without joining the operation
                // owns a different attempt. A manual result cannot consume it.
                let processing: bool = conn.query_row(
                    "SELECT EXISTS(SELECT 1 FROM translation_jobs
                     WHERE message_id=? AND status='processing')",
                    [&key.id],
                    |row| row.get(0),
                )?;
                Ok((!processing).then_some(key.id.as_str()))
            }
        }
    }
}

impl MessageStore {
    pub fn enqueue_translation(&self, message_id: &str) -> Result<()> {
        self.conn
            .lock()
            .unwrap()
            .prepare_cached(ENQUEUE_TRANSLATION)?
            .execute([message_id])?;
        Ok(())
    }

    /// History is oldest first. Keep that insertion order for the newest-first
    /// worker and release the shared connection between batches, even for limit=0.
    pub fn enqueue_page_translations(&self, messages: &[StoredMessage]) -> Result<()> {
        let mut eligible = messages.iter().filter(|message| {
            !message.is_from_me
                && message.source_language.is_none()
                && message
                    .original_text
                    .as_deref()
                    .is_some_and(|text| !text.trim().is_empty())
                && !message.is_audio()
        });
        loop {
            // Do all message inspection (including parsing content) outside the lock.
            let batch: Vec<_> = eligible.by_ref().take(128).collect();
            if batch.is_empty() {
                return Ok(());
            }
            let mut conn = self.conn.lock().unwrap();
            let tx = conn.transaction()?;
            {
                let mut insert = tx.prepare_cached(ENQUEUE_TRANSLATION)?;
                for message in batch {
                    insert.execute([&message.id])?;
                }
            }
            tx.commit()?;
        }
    }

    pub fn recover_translations(&self) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        // Removing messages and disabling translation now prune their own jobs.
        // Reconcile earlier databases here, once per restart, not on every poll.
        tx.execute(
            "DELETE FROM translation_jobs WHERE NOT EXISTS(
                SELECT 1 FROM messages m JOIN contacts c ON c.id=m.contact_id
                WHERE m.id=translation_jobs.message_id AND c.translation_enabled=1)",
            [],
        )?;
        tx.execute(
            "UPDATE translation_jobs SET status='pending', claim_token=NULL WHERE status IN ('processing','failed')",
            [],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub(crate) fn claim_translation(&self) -> Result<Option<TranslationClaim>> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let now = chrono::Utc::now().timestamp();
        // Move expired retries from the deadline index into the ready index
        // once, retaining attempts and rowid. Even when only the oldest job
        // is due, the worker never walks the jobs still waiting to retry.
        // An UPDATE that matches nothing still needs a write lock on SQLite.
        let retries_due: bool = tx
            .prepare_cached(
                "SELECT EXISTS(SELECT 1 FROM translation_jobs
                 WHERE status='pending' AND retry_at<>0 AND retry_at<=?)",
            )?
            .query_row([now], |row| row.get(0))?;
        if retries_due {
            tx.prepare_cached(
                "UPDATE translation_jobs SET retry_at=0
                 WHERE status='pending' AND retry_at<>0 AND retry_at<=?",
            )?
            .execute([now])?;
        }
        // After ANALYZE, SQLite can choose to sort the whole ready queue.
        // Scan the priority index backwards to stop at the first eligible job.
        let id = tx
            .prepare_cached(
                "SELECT message_id FROM translation_jobs INDEXED BY idx_translation_priority
                 WHERE status='pending' AND retry_at=0 AND EXISTS(
                    SELECT 1 FROM messages m JOIN contacts c ON c.id=m.contact_id
                    WHERE m.id=translation_jobs.message_id AND c.translation_enabled=1)
                 ORDER BY attempts ASC, rowid DESC LIMIT 1",
            )?
            .query_row([], |row| row.get::<_, String>(0))
            .optional()?;
        let claim = id.map(|message_id| TranslationClaim {
            message_id,
            token: uuid::Uuid::new_v4().to_string(),
        });
        if let Some(claim) = &claim {
            tx.prepare_cached(
                "UPDATE translation_jobs SET status='processing', attempts=attempts+1, claim_token=?
                 WHERE message_id=?",
            )?
            .execute(params![claim.token, claim.message_id])?;
        }
        tx.commit()?;
        Ok(claim)
    }

    // Called after a successful mutation while still holding the connection.
    pub(super) fn invalidate_translations(&self, matches: impl Fn(&TranslationSource) -> bool) {
        for input in self
            .translation_sources
            .lock()
            .unwrap()
            .iter()
            .filter_map(std::sync::Weak::upgrade)
        {
            if matches(&input) {
                input.invalidate();
            }
        }
    }

    fn read_translation(
        conn: &Connection,
        id: &str,
    ) -> Result<Option<(StoredMessage, ConversationSettings)>> {
        let Some(message) = Self::message_by_id(conn, id)? else {
            return Ok(None);
        };
        let settings = Self::conversation_settings(conn, &message.contact_id)?;
        Ok(Some((message, settings)))
    }

    #[cfg(test)]
    pub(crate) fn translation_input(
        &self,
        claim: &TranslationClaim,
    ) -> Result<Option<(StoredMessage, ConversationSettings)>> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let Some(id) = TranslationTarget::Claimed(claim).checked_id(&tx)? else {
            return Ok(None);
        };
        Ok(Self::read_translation(&tx, id)?.filter(|(_, s)| s.translation_enabled))
    }

    // A successful operation has already consumed its job. A delayed reader
    // only needs to verify the original message and conversation settings.
    pub(crate) fn translation_is_current(&self, source: &TranslationSource) -> Result<bool> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        source.matches(&tx)
    }

    pub(crate) fn translation_source(
        &self,
        target: TranslationTarget<'_>,
    ) -> Result<Option<Arc<TranslationSource>>> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let Some(id) = target.checked_id(&tx)? else {
            return Ok(None);
        };
        let Some((message, settings)) = Self::read_translation(&tx, id)? else {
            return Ok(None);
        };
        let processing = match target {
            TranslationTarget::Claimed(claim) => Some(claim.clone()),
            _ => tx
                .query_row(
                    "SELECT claim_token FROM translation_jobs
                     WHERE message_id=? AND status='processing'",
                    [id],
                    |row| {
                        Ok(TranslationClaim {
                            message_id: id.to_owned(),
                            token: row.get(0)?,
                        })
                    },
                )
                .optional()?,
        };
        tx.commit()?;
        let source = Arc::new(TranslationSource {
            key: TranslationKey::new(message, settings),
            processing,
            invalid: Default::default(),
        });
        let mut active = self.translation_sources.lock().unwrap();
        active.retain(|input| input.strong_count() > 0);
        active.push(Arc::downgrade(&source));
        Ok(Some(source))
    }

    pub(crate) fn retry_translation(&self, claim: &TranslationClaim) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "UPDATE translation_jobs SET status='pending', claim_token=NULL,
             retry_at=? + MIN(3600, 10 * (1 << MIN(attempts, 8)))
             WHERE message_id=? AND status='processing' AND claim_token=?",
            params![
                chrono::Utc::now().timestamp(),
                claim.message_id,
                claim.token
            ],
        )?;
        Ok(())
    }

    pub(crate) fn discard_translation(&self, claim: &TranslationClaim) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        if tx.execute(
            "DELETE FROM translation_jobs WHERE message_id=? AND status='processing' AND claim_token=?",
            params![claim.message_id, claim.token],
        )? == 1 {
            tx.execute(
                "UPDATE pending_notifications SET requires_translation=0 WHERE message_id=?",
                [&claim.message_id],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub(crate) fn finish_translation(
        &self,
        target: TranslationTarget<'_>,
        translated: Option<&str>,
        language: &str,
        needs_translation: bool,
        expected_original: Option<&str>,
        expected_edit_revision: i64,
    ) -> Result<Option<StoredMessage>> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let Some(id) = target.checked_id(&tx)? else {
            return Ok(None);
        };
        let updated = tx.execute(
            "UPDATE messages SET translated_text=?, source_language=?, is_translated=?
             WHERE id=? AND original_text IS ?
             AND COALESCE(json_extract(content_json,'$.edited_at_ms'),0)=?
             AND EXISTS(SELECT 1 FROM contacts c WHERE c.id=messages.contact_id AND c.translation_enabled=1)",
            params![translated, language, needs_translation, id, expected_original, expected_edit_revision],
        )?;
        if updated == 0 {
            return Ok(None);
        }
        // Snapshot exactly what was written, before another edit or message
        // with the same ID can replace the row used for a live update.
        let saved = Self::message_by_id(&tx, id)?.context("Missing translated message")?;
        Self::refresh_contact_last_message(&tx, &saved.contact_id)?;
        tx.execute("DELETE FROM translation_jobs WHERE message_id=?", [id])?;
        tx.commit()?;
        Ok(Some(saved))
    }
}
