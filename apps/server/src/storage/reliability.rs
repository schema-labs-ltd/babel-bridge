use super::*;

const ENQUEUE_TRANSLATION: &str = "
    INSERT OR IGNORE INTO translation_jobs(message_id)
    SELECT m.id FROM messages m JOIN contacts c ON c.id=m.contact_id
    WHERE m.id=? AND m.source_language IS NULL AND c.translation_enabled=1";

// Both the initial batch and the last check before each send must agree.
pub(super) const NOTIFICATION_READY: &str = "n.requires_translation=0 OR
    NOT EXISTS(SELECT 1 FROM contacts c WHERE c.id=m.contact_id AND c.translation_enabled=1) OR
    (m.source_language IS NOT NULL AND
      (m.is_translated=0 OR LENGTH(TRIM(COALESCE(m.translated_text,'')))>0))";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxEntry {
    pub id: String,
    #[serde(skip_serializing)]
    pub fingerprint: String,
    pub path: String,
    pub state: String,
    pub status_code: Option<u16>,
    pub response: Option<String>,
    pub created_at: i64,
}

impl MessageStore {
    /// Only release an alert after language detection has finished and, when
    /// needed, a nonempty translation has been saved. AI failures stay queued.
    pub fn ready_notification_ids(&self) -> Result<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM pending_notifications WHERE message_id NOT IN (SELECT id FROM messages)",
            [],
        )?;
        let mut query = conn.prepare(&format!(
            "SELECT n.message_id FROM pending_notifications n JOIN messages m ON m.id=n.message_id
             WHERE {NOTIFICATION_READY}
             ORDER BY m.timestamp, n.rowid LIMIT 20",
        ))?;
        let ids = query
            .query_map([], |row| row.get(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(ids)
    }

    pub fn finish_notification(&self, id: &str) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "DELETE FROM pending_notifications WHERE message_id=?",
            params![id],
        )?;
        Ok(())
    }

    pub fn unfinished_outbox_ids(&self) -> Result<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        let mut query = conn.prepare("SELECT id FROM outbox WHERE state='uncertain'")?;
        let rows = query
            .query_map([], |row| row.get(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }
    pub fn recoverable_send_receipts(&self) -> Result<Vec<(Option<String>, String)>> {
        let conn = self.conn.lock().unwrap();
        let mut query=conn.prepare("SELECT temp_message_id,result FROM outbox_attempts WHERE state='confirmed' AND result IS NOT NULL AND (outbox_id IN (SELECT id FROM outbox WHERE state='uncertain') OR temp_message_id IN (SELECT id FROM messages))")?;
        let rows = query
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }
    pub fn mcp_send_record(&self, id: &str) -> Result<Option<serde_json::Value>> {
        let payload: Option<String> = self
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT payload FROM mcp_send_records WHERE id=?",
                params![id],
                |row| row.get(0),
            )
            .optional()?;
        payload
            .map(|value| serde_json::from_str(&value).map_err(Into::into))
            .transpose()
    }
    pub fn claim_mcp_send(&self, id: &str, payload: &serde_json::Value) -> Result<bool> {
        Ok(self.conn.lock().unwrap().execute(
            "INSERT OR IGNORE INTO mcp_send_records(id,payload) VALUES(?,?)",
            params![id, payload.to_string()],
        )? == 1)
    }
    pub fn update_mcp_send(&self, id: &str, payload: &serde_json::Value) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "UPDATE mcp_send_records SET payload=? WHERE id=?",
            params![payload.to_string(), id],
        )?;
        Ok(())
    }
    pub fn recover_outbox(&self) -> Result<i32> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE outbox SET state='uncertain' WHERE state='sending'",
            [],
        )?;
        conn.execute(
            "UPDATE outbox_attempts SET state='uncertain' WHERE state='sending'",
            [],
        )?;
        conn.execute("UPDATE messages SET delivery_status='uncertain' WHERE id IN (SELECT temp_message_id FROM outbox_attempts WHERE state='uncertain')", [])?;
        Ok(conn.query_row(
            "SELECT COALESCE(MAX(request_id),0)+1 FROM outbox_attempts",
            [],
            |row| row.get(0),
        )?)
    }
    pub fn claim_outbox(&self, id: &str, fingerprint: &str, path: &str) -> Result<bool> {
        Ok(self.conn.lock().unwrap().execute(
            "INSERT OR IGNORE INTO outbox(id,fingerprint,path,created_at) VALUES(?,?,?,?)",
            params![id, fingerprint, path, chrono::Utc::now().timestamp()],
        )? == 1)
    }
    pub fn outbox_entry(&self, id: &str) -> Result<Option<OutboxEntry>> {
        Ok(self.conn.lock().unwrap().query_row("SELECT id,fingerprint,path,state,status_code,response,created_at FROM outbox WHERE id=?", params![id], |row| Ok(OutboxEntry { id:row.get(0)?,fingerprint:row.get(1)?,path:row.get(2)?,state:row.get(3)?,status_code:row.get(4)?,response:row.get(5)?,created_at:row.get(6)? })).optional()?)
    }
    pub fn finish_outbox(&self, id: &str, status: u16, response: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let uncertain: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM outbox_attempts WHERE outbox_id=? AND state IN ('sending','uncertain'))",params![id],|row| row.get(0))?;
        let state = if uncertain {
            "uncertain"
        } else if status < 300 {
            "confirmed"
        } else {
            "failed"
        };
        // A late confirmation may have arrived between the handler timeout and this write.
        conn.execute(
            "UPDATE outbox SET state=?,status_code=?,response=? WHERE id=? AND state!='confirmed'",
            params![state, status, response, id],
        )?;
        Ok(())
    }
    pub fn register_outbox_attempt(
        &self,
        request_id: i32,
        outbox_id: Option<&str>,
        temp_id: Option<&str>,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        if let Some(id) = outbox_id.filter(|id| !id.is_empty()) {
            let exists: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM outbox WHERE id=?)",
                params![id],
                |row| row.get(0),
            )?;
            anyhow::ensure!(
                exists,
                "Send operation expired after logout; nothing was sent."
            );
        }
        conn.execute(
            "INSERT INTO outbox_attempts(request_id,outbox_id,temp_message_id) VALUES(?,?,?)",
            params![request_id, outbox_id, temp_id],
        )?;
        Ok(())
    }
    pub fn uncertain_attempt(&self, request_id: i32) -> Result<Option<String>> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE outbox_attempts SET state='uncertain' WHERE request_id=? AND state='sending'",
            params![request_id],
        )?;
        conn.execute("UPDATE outbox SET state='uncertain' WHERE id=(SELECT outbox_id FROM outbox_attempts WHERE request_id=?) AND state='sending'",params![request_id])?;
        let temp: Option<String> = conn
            .query_row(
                "SELECT temp_message_id FROM outbox_attempts WHERE request_id=?",
                params![request_id],
                |row| row.get(0),
            )
            .optional()?
            .flatten();
        if let Some(temp) = &temp {
            conn.execute(
                "UPDATE messages SET delivery_status='uncertain' WHERE id=?",
                params![temp],
            )?;
        }
        Ok(temp)
    }
    pub fn complete_attempt(
        &self,
        request_id: i32,
        success: bool,
        result: &str,
    ) -> Result<Option<(Option<String>, Option<String>)>> {
        let conn = self.conn.lock().unwrap();
        let metadata = conn
            .query_row(
                "SELECT outbox_id,temp_message_id FROM outbox_attempts WHERE request_id=?",
                params![request_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        conn.execute(
            "UPDATE outbox_attempts SET state=?,result=? WHERE request_id=?",
            params![
                if success { "confirmed" } else { "uncertain" },
                result,
                request_id
            ],
        )?;
        Ok(metadata)
    }
    pub fn has_outbox_attempt(&self, request_id: i32) -> Result<bool> {
        Ok(self.conn.lock().unwrap().query_row(
            "SELECT EXISTS(SELECT 1 FROM outbox_attempts WHERE request_id=?)",
            params![request_id],
            |row| row.get(0),
        )?)
    }
    pub fn set_expected_send_count(&self, request_id: i32, count: usize) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "UPDATE outbox_attempts SET expected_count=? WHERE request_id=?",
            params![count, request_id],
        )?;
        Ok(())
    }
    pub fn expected_send_count(&self, request_id: i32) -> Result<usize> {
        Ok(self
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT expected_count FROM outbox_attempts WHERE request_id=?",
                params![request_id],
                |row| row.get(0),
            )
            .optional()?
            .unwrap_or(1))
    }
    pub fn attach_voice_attempt(
        &self,
        request_id: i32,
        note_id: &str,
        original: bool,
    ) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "UPDATE outbox_attempts SET voice_note_id=?,voice_original=? WHERE request_id=?",
            params![note_id, original, request_id],
        )?;
        Ok(())
    }
    pub fn voice_attempt(&self, request_id: i32) -> Result<Option<(String, bool)>> {
        Ok(self.conn.lock().unwrap().query_row("SELECT voice_note_id,voice_original FROM outbox_attempts WHERE request_id=? AND voice_note_id IS NOT NULL",params![request_id],|row|Ok((row.get(0)?,row.get(1)?))).optional()?)
    }
    pub fn cancel_outbox_attempt(&self, request_id: i32) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "UPDATE outbox_attempts SET state='failed' WHERE request_id=?",
            params![request_id],
        )?;
        Ok(())
    }
    pub fn outbox_results(&self, id: &str) -> Result<Vec<serde_json::Value>> {
        let conn = self.conn.lock().unwrap();
        let mut statement = conn
            .prepare("SELECT result FROM outbox_attempts WHERE outbox_id=? ORDER BY request_id")?;
        let rows = statement
            .query_map(params![id], |row| row.get::<_, Option<String>>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows
            .into_iter()
            .filter_map(|row| row.and_then(|row| serde_json::from_str(&row).ok()))
            .collect())
    }
    pub fn confirm_late_outbox(&self, id: &str, response: &str) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "UPDATE outbox SET state='confirmed',status_code=200,response=? WHERE id=?",
            params![response, id],
        )?;
        Ok(())
    }
    pub fn set_delivery_status(&self, id: &str, status: &str) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "UPDATE messages SET delivery_status=? WHERE id=?",
            params![status, id],
        )?;
        Ok(())
    }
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
            "UPDATE translation_jobs SET status='pending' WHERE status IN ('processing','failed')",
            [],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn claim_translation(&self) -> Result<Option<String>> {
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
        if let Some(id) = &id {
            tx.prepare_cached(
                "UPDATE translation_jobs SET status='processing', attempts=attempts+1
                 WHERE message_id=?",
            )?
            .execute([id])?;
        }
        tx.commit()?;
        Ok(id)
    }
    pub fn retry_translation(&self, id: &str) -> Result<()> {
        self.conn.lock().unwrap().execute("UPDATE translation_jobs SET status='pending', retry_at=? + MIN(3600, 10 * (1 << MIN(attempts, 8))) WHERE message_id=?", params![chrono::Utc::now().timestamp(),id])?;
        Ok(())
    }
    pub fn finish_translation(
        &self,
        id: &str,
        translated: Option<&str>,
        language: &str,
        needs_translation: bool,
        expected_original: Option<&str>,
        expected_edit_revision: i64,
    ) -> Result<bool> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let updated = tx.execute(
            "UPDATE messages SET translated_text=?, source_language=?, is_translated=? WHERE id=? AND original_text IS ? AND COALESCE(json_extract(content_json,'$.edited_at_ms'),0)=? AND EXISTS(SELECT 1 FROM contacts c WHERE c.id=messages.contact_id AND c.translation_enabled=1)",
            params![translated, language, needs_translation, id, expected_original, expected_edit_revision],
        )?;
        if updated == 0 {
            return Ok(false);
        }
        let contact: Option<String> = tx
            .query_row(
                "SELECT contact_id FROM messages WHERE id=?",
                params![id],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(contact) = contact {
            Self::refresh_contact_last_message(&tx, &contact)?;
        }
        tx.execute(
            "DELETE FROM translation_jobs WHERE message_id=?",
            params![id],
        )?;
        tx.commit()?;
        Ok(true)
    }

    pub fn discard_translation(&self, id: &str) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute(
            "DELETE FROM translation_jobs WHERE message_id=?",
            params![id],
        )?;
        tx.execute(
            "UPDATE pending_notifications SET requires_translation=0 WHERE message_id=?",
            params![id],
        )?;
        tx.commit()?;
        Ok(())
    }
}
