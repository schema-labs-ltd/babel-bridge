use super::*;

#[derive(Debug)]
pub struct PendingReadReceipt {
    pub message_id: String,
    pub contact_id: String,
    pub sender_jid: Option<String>,
    pub viewed_at: i64,
}

/// A chat whose unread badge cleared because the user read it in WhatsApp.
#[derive(Debug, PartialEq, Eq)]
pub struct ReadElsewhere {
    pub chat_id: String,
    pub message_ids: Vec<String>,
    pub unread_count: i32,
}

/// Lower a chat's unread count by the `removed` ledger entries, and never
/// leave it above the incoming messages still in the unread ledger. A count
/// with nothing behind it (for example a WhatsApp history count for messages
/// that were never stored) could otherwise never reach zero.
fn settle_unread_count(
    tx: &rusqlite::Transaction,
    contact_id: &str,
    removed: usize,
) -> Result<i32> {
    tx.execute(
        unread_ledger::SETTLE_UNREAD_COUNT,
        params![removed as i64, contact_id],
    )?;
    Ok(tx
        .query_row(
            "SELECT unread_count FROM contacts WHERE id=?",
            [contact_id],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or(0))
}

/// Callers resolve named IDs against this chat in this transaction. A
/// reaction can have a pending alert even though it never had a badge.
fn clear_read_span(
    tx: &rusqlite::Transaction,
    chat: &str,
    before_ms: i64,
    named: &[&String],
) -> Result<Vec<String>> {
    let mut before = tx.prepare(unread_ledger::BEFORE_READ)?;
    let mut cleared = before
        .query_map(params![chat, before_ms], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut remove =
        tx.prepare("DELETE FROM unread_messages WHERE message_id=? AND contact_id=?")?;
    for id in &cleared {
        remove.execute(params![id, chat])?;
    }
    for id in named {
        if remove.execute(params![id, chat])? != 0 {
            cleared.push((*id).clone());
        }
        tx.execute("DELETE FROM pending_notifications WHERE message_id=?", [id])?;
    }
    // Work from pending alerts. A chat can have years of history but no
    // queued notifications at all.
    tx.execute(
        "DELETE FROM pending_notifications WHERE EXISTS(
            SELECT 1 FROM messages m WHERE m.id=pending_notifications.message_id
            AND m.contact_id=?1 AND m.timestamp<?2)",
        params![chat, before_ms],
    )?;
    Ok(cleared)
}

impl MessageStore {
    pub(super) fn init_read_receipts(&self) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute_batch("CREATE TABLE IF NOT EXISTS viewed_messages (
            message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
            contact_id TEXT NOT NULL, sender_jid TEXT, viewed_at INTEGER NOT NULL,
            sent_at INTEGER, attempted_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_pending_read_receipts ON viewed_messages(sent_at,attempted_at);
        CREATE TABLE IF NOT EXISTS unread_messages (
            message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
            contact_id TEXT,
            timestamp INTEGER
        );")?;
        unread_ledger::init(&tx)?;
        // Preserve the existing unread snapshot once, without treating old history as unread.
        if !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM app_settings WHERE key='message_read_ledger_v1')",
            [],
            |r| r.get::<_, bool>(0),
        )? {
            tx.execute("INSERT OR IGNORE INTO unread_messages(message_id,contact_id,timestamp)
                SELECT id,contact_id,timestamp FROM (SELECT m.id, m.contact_id, m.timestamp, c.unread_count,
                    ROW_NUMBER() OVER(PARTITION BY m.contact_id ORDER BY m.timestamp DESC,m.id DESC) AS position
                    FROM messages m JOIN contacts c ON c.id=m.contact_id
                    WHERE m.is_from_me=0 AND lower(m.content_type) NOT IN ('reaction','revoked','protocol','unknown'))
                WHERE position<=unread_count", [])?;
            tx.execute(
                "INSERT INTO app_settings(key,value) VALUES('message_read_ledger_v1','1')",
                [],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Validate the whole batch before recording any view. IDs alone never come from translation.
    pub fn record_message_views(&self, contact_id: &str, ids: &[String], now: i64) -> Result<i32> {
        anyhow::ensure!(
            !ids.is_empty() && ids.len() <= 200,
            "Supply between 1 and 200 viewed message IDs"
        );
        let contact_id = canonical_chat_id(contact_id);
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let mut targets = Vec::new();
        for id in ids {
            let (chat, own, kind, payload, phone):(String,bool,String,String,Option<String>)=tx.query_row(
                "SELECT contact_id,is_from_me,content_type,content_json,sender_phone FROM messages WHERE id=?", [id],
                |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?)))
                .with_context(|| "Unknown viewed message")?;
            let content: serde_json::Value = serde_json::from_str(&payload)?;
            let kind = content
                .get("type")
                .and_then(|v| v.as_str())
                .unwrap_or(&kind)
                .to_lowercase();
            anyhow::ensure!(
                canonical_chat_id(&chat) == contact_id
                    && !own
                    && !matches!(
                        kind.as_str(),
                        "reaction" | "revoked" | "protocol" | "unknown"
                    ),
                "Only incoming messages in this conversation can be marked viewed"
            );
            anyhow::ensure!(
                !chat.ends_with("@broadcast") && !chat.ends_with("@newsletter"),
                "Read receipts are supported for chats and groups"
            );
            let sender = content
                .get("receipt_sender_jid")
                .and_then(|v| v.as_str())
                .filter(|v| v.contains('@') && !v.starts_with('@'))
                .map(str::to_owned)
                .or_else(|| {
                    phone.filter(|v| !v.is_empty()).map(|v| {
                        if v.contains('@') {
                            v
                        } else {
                            format!("{v}@s.whatsapp.net")
                        }
                    })
                });
            targets.push((id, sender));
        }
        let mut removed = 0;
        for (id, sender) in targets {
            tx.execute("INSERT OR IGNORE INTO viewed_messages(message_id,contact_id,sender_jid,viewed_at) VALUES (?1,?2,?3,?4)",params![id,contact_id.as_ref(),sender,now])?;
            removed += tx.execute("DELETE FROM unread_messages WHERE message_id=?", [id])?;
            tx.execute("DELETE FROM pending_notifications WHERE message_id=?", [id])?;
        }
        let count = settle_unread_count(&tx, contact_id.as_ref(), removed)?;
        tx.commit()?;
        Ok(count)
    }

    /// Clear the unread badge for incoming messages the user already read in
    /// WhatsApp itself: on their phone or another linked device, or by sending
    /// a message in the chat. Every message before the newest one named
    /// counts as read, as in WhatsApp. Timestamps have one-second precision,
    /// so another message in that same second may have arrived later: it
    /// stays unread unless `ids_were_read` (a read receipt, which names each
    /// message it read) lists it. A reply passes false, since the reply itself
    /// is not an unread message. This only changes local unread state; it
    /// never queues a read receipt. Returns each chat whose unread state
    /// changed, with the cleared message IDs and the new count.
    pub fn record_read_elsewhere(
        &self,
        ids: &[String],
        ids_were_read: bool,
    ) -> Result<Vec<ReadElsewhere>> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let mut newest: std::collections::BTreeMap<String, (i64, Vec<&String>)> =
            Default::default();
        for id in ids {
            // Look up by message ID: the receipt's chat may be a LID or phone
            // alias of the chat the message is stored under.
            let found: Option<(String, i64)> = tx
                .query_row(
                    "SELECT contact_id,timestamp FROM messages WHERE id=?",
                    [id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            if let Some((chat, timestamp)) = found {
                let entry = newest.entry(chat).or_insert((timestamp, Vec::new()));
                entry.0 = entry.0.max(timestamp);
                if ids_were_read {
                    entry.1.push(id);
                }
            }
        }
        let mut changed = Vec::new();
        for (chat_id, (timestamp, read_ids)) in newest {
            let message_ids = clear_read_span(&tx, &chat_id, timestamp, &read_ids)?;
            let before: Option<i32> = tx
                .query_row(
                    "SELECT unread_count FROM contacts WHERE id=?",
                    [&chat_id],
                    |r| r.get(0),
                )
                .optional()?;
            let unread_count = settle_unread_count(&tx, &chat_id, message_ids.len())?;
            if !message_ids.is_empty() || before.is_some_and(|before| before != unread_count) {
                changed.push(ReadElsewhere {
                    chat_id,
                    message_ids,
                    unread_count,
                });
            }
        }
        tx.commit()?;
        Ok(changed)
    }

    /// Apply one boundary to a chat and its WhatsApp-confirmed phone/LID
    /// mapping. With second precision, only listed keys are safe to clear
    /// within the boundary second. Never infer an alias from a message ID.
    pub fn record_chat_read(
        &self,
        chat: &str,
        alternate: Option<&str>,
        last_second: Option<i64>,
        ids: &[String],
    ) -> Result<Vec<ReadElsewhere>> {
        let chat = canonical_chat_id(chat);
        let alternate = alternate.map(canonical_chat_id).filter(|alt| {
            let phone = |s: &str| s.ends_with("@s.whatsapp.net") || s.ends_with("@c.us");
            (phone(&chat) && alt.ends_with("@lid")) || (chat.ends_with("@lid") && phone(alt))
        });
        let mut chats = vec![(chat, Vec::new())];
        if let Some(other) = alternate {
            chats.push((other, Vec::new()));
        }
        let now = chrono::Utc::now().timestamp();
        let valid_time = |t: &i64| *t > 0 && *t <= now;
        let end = last_second.filter(valid_time);
        let mut latest = end;
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        {
            let mut lookup =
                tx.prepare("SELECT timestamp FROM messages WHERE id=?1 AND contact_id=?2")?;
            for (address, matched) in &mut chats {
                for id in ids {
                    let ms: Option<i64> = lookup
                        .query_row(params![id, address.as_ref()], |row| row.get(0))
                        .optional()?;
                    if let Some(ms) = ms {
                        let second = ms.div_euclid(1000);
                        if end.is_some_and(|t| second > t) {
                            continue;
                        }
                        matched.push(id);
                        // A missing clock can be inferred from local keys. An
                        // explicit invalid clock (skew or wrong units) means
                        // only exact keys are safe, even if one is known.
                        if last_second.is_none() && valid_time(&second) {
                            latest = Some(latest.map_or(second, |t| t.max(second)));
                        }
                    }
                }
            }
        }
        let before = latest.and_then(|s| s.checked_mul(1000)).unwrap_or(i64::MIN);
        let mut changes = Vec::new();
        for (address, matched) in chats {
            if latest.is_none() && matched.is_empty() {
                continue;
            }
            let message_ids = clear_read_span(&tx, &address, before, &matched)?;
            // History can carry a badge without local message IDs. Only
            // reconcile the excess when this read covers the latest known
            // activity. An unknown date or a key in the boundary second
            // cannot prove any missing messages in that second were read.
            let Some((count, last_time)) = tx
                .query_row(
                    "SELECT unread_count,last_message_time FROM contacts WHERE id=?",
                    [&address],
                    |row| Ok((row.get::<_, i32>(0)?, row.get::<_, i64>(1)?)),
                )
                .optional()?
            else {
                continue;
            };
            let covers_history = last_time > 0 && last_time < before;
            let unread_count = if covers_history {
                settle_unread_count(&tx, &address, message_ids.len())?
            } else if !message_ids.is_empty() {
                tx.query_row(
                    "UPDATE contacts SET unread_count=MAX(0,unread_count-?1)
                     WHERE id=?2 RETURNING unread_count",
                    params![message_ids.len() as i64, address],
                    |row| row.get(0),
                )?
            } else {
                count
            };
            if !message_ids.is_empty() || count != unread_count {
                changes.push(ReadElsewhere {
                    chat_id: address.into_owned(),
                    message_ids,
                    unread_count,
                });
            }
        }
        tx.commit()?;
        Ok(changes)
    }

    /// The user sent message `id` from any device: as in WhatsApp, that reads
    /// the chat before it. Reactions and deletions, which can target an old
    /// message, do not. Unknown IDs and other people's messages change nothing.
    pub fn record_reply(&self, id: &str) -> Result<Vec<ReadElsewhere>> {
        let found: Option<(bool, String, String)> = self
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT is_from_me,content_type,content_json FROM messages WHERE id=?",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let Some((own, label, payload)) = found else {
            return Ok(Vec::new());
        };
        let kind = serde_json::from_str::<serde_json::Value>(&payload)
            .ok()
            .and_then(|content| content.get("type")?.as_str().map(str::to_lowercase))
            .unwrap_or_else(|| label.to_lowercase());
        if !own
            || matches!(
                kind.as_str(),
                "reaction" | "revoked" | "protocol" | "unknown"
            )
        {
            return Ok(Vec::new());
        }
        self.record_read_elsewhere(&[id.to_owned()], false)
    }

    pub fn pending_read_receipts(&self, now: i64) -> Result<Vec<PendingReadReceipt>> {
        let conn = self.conn.lock().unwrap();
        let mut statement=conn.prepare("SELECT v.message_id,m.contact_id,v.sender_jid,v.viewed_at FROM viewed_messages v JOIN messages m ON m.id=v.message_id
            WHERE v.sent_at IS NULL AND v.attempted_at<=?1 AND (m.contact_id NOT LIKE '%@g.us' OR v.sender_jid IS NOT NULL)
            AND m.is_from_me=0 AND lower(COALESCE(json_extract(m.content_json,'$.type'),m.content_type)) NOT IN ('reaction','revoked','protocol','unknown')
            ORDER BY v.viewed_at,v.message_id LIMIT 50")?;
        let rows = statement.query_map([now - 15], |r| {
            Ok(PendingReadReceipt {
                message_id: r.get(0)?,
                contact_id: r.get(1)?,
                sender_jid: r.get(2)?,
                viewed_at: r.get(3)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }
    pub fn read_receipt_attempted(&self, id: &str, now: i64) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "UPDATE viewed_messages SET attempted_at=?1 WHERE message_id=?2",
            params![now, id],
        )?;
        Ok(())
    }
    pub fn read_receipt_sent(&self, id: &str, now: i64) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "UPDATE viewed_messages SET sent_at=?1 WHERE message_id=?2",
            params![now, id],
        )?;
        Ok(())
    }
}
