//! Read-only message search for the MCP tool. Counting exact matches
//! requires scanning text, but only the requested page needs to survive it.
use super::*;
use rusqlite::{OpenFlags, Transaction};
use tokio::sync::oneshot;

pub(crate) struct MessageSearch {
    pub contact: Option<String>,
    pub query: String,
    pub after: Option<i64>,
    pub before: Option<i64>,
    pub outgoing: Option<bool>,
    pub offset: usize,
    pub limit: usize,
}

pub(crate) struct SearchPage {
    pub messages: Vec<StoredMessage>,
    pub total: usize,
}

impl MessageStore {
    pub(crate) async fn search_messages(
        &self,
        search: MessageSearch,
    ) -> Result<Option<SearchPage>> {
        // Limit concurrent snapshots, including when an abandoned request
        // is still unwinding on a blocking thread. Do not queue more scans.
        let permit = self
            .search_slots
            .clone()
            .try_acquire_owned()
            .context("Message search is busy")?;
        let store = self.clone();
        let (cancel, client) = oneshot::channel::<()>();
        let result = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let mut reader = store.search_reader()?;
            let snapshot = reader.transaction()?;
            search.run(&snapshot, || cancel.is_closed())
        })
        .await?;
        drop(client);
        result
    }

    // The normal store uses WAL. Hold its mutex only to obtain the path,
    // then use one independent snapshot for both the count and the page.
    fn search_reader(&self) -> Result<Connection> {
        let path = self
            .conn
            .lock()
            .unwrap()
            .path()
            .filter(|path| !path.is_empty())
            .context("Missing search database")?
            .to_owned();
        Ok(Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY,
        )?)
    }
}

// Keep the column order of row_to_stored_message. Only these three content
// fields contribute to MessageInfo. Never retain attachment data in a hit.
const HIT: &str = r#"SELECT id,contact_id,timestamp,is_from_me,is_forwarded,sender_name,
        sender_phone,chat_type,content_type,
        CASE WHEN json_valid(content_json) THEN json_object(
            'body',json_extract(content_json,'$.body'),
            'caption',json_extract(content_json,'$.caption'),
            'reply_context',json_extract(content_json,'$.reply_context')
        ) ELSE '{}' END,
        original_text,translated_text,source_language,is_translated,delivery_status
    FROM messages WHERE id=?1"#;

impl MessageSearch {
    fn run(
        &self,
        tx: &Transaction<'_>,
        cancelled: impl Fn() -> bool,
    ) -> Result<Option<SearchPage>> {
        let chat = self.contact.as_deref().map(canonical_chat_id);
        if let Some(chat) = &chat {
            let known: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM contacts WHERE id=?1)",
                [chat],
                |row| row.get(0),
            )?;
            if !known {
                return Ok(None);
            }
        }
        // The two shapes allow SQLite to walk the existing feed or chat
        // (timestamp, id) index directly. No sorting or media in Rust.
        let scope = if chat.is_some() {
            "m.contact_id=?1"
        } else {
            "EXISTS (SELECT 1 FROM contacts c WHERE c.id=m.contact_id)"
        };
        let sql = format!(
            r#"SELECT m.id,m.original_text,m.translated_text,
                CASE WHEN json_valid(m.content_json) THEN
                    CASE WHEN json_type(m.content_json,'$.body')='text'
                         THEN json_extract(m.content_json,'$.body') END
                END,m.sender_name
            FROM messages m WHERE {scope}
                AND m.timestamp >= ?2 AND (?3 IS NULL OR m.timestamp < ?3)
                AND (?4 IS NULL OR m.is_from_me=?4)
            ORDER BY m.timestamp DESC,m.id DESC"#
        );
        let mut stmt = tx.prepare(&sql)?;
        let mut rows = stmt.query(params![
            chat,
            self.after.unwrap_or(i64::MIN),
            self.before,
            self.outgoing
        ])?;
        let mut hit = tx.prepare(HIT)?;
        let mut page = SearchPage {
            messages: Vec::new(),
            total: 0,
        };
        let mut text = String::new();
        while let Some(row) = rows.next()? {
            anyhow::ensure!(!cancelled(), "Message search cancelled");
            // Preserve the exact original/translation/body/sender separator
            // semantics and Unicode lowercasing of the tool.
            text.clear();
            for i in 1..=4 {
                if i > 1 {
                    text.push(' ');
                }
                if let Some(value) = row.get_ref(i)?.as_str_or_null()? {
                    text.push_str(value);
                }
            }
            if !text.to_lowercase().contains(&self.query) {
                continue;
            }
            if page.total >= self.offset && page.messages.len() < self.limit {
                let message = hit.query_row([row.get_ref(0)?.as_str()?], |row| {
                    MessageStore::row_to_stored_message(row, None, None)
                })?;
                page.messages.push(message);
            }
            page.total += 1;
        }
        Ok(Some(page))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::tests::{test_message, test_store};
    use std::cell::Cell;

    fn search() -> MessageSearch {
        MessageSearch {
            contact: None,
            query: "item".to_owned(),
            after: None,
            before: None,
            outgoing: None,
            offset: 0,
            limit: 1,
        }
    }

    #[test]
    fn snapshots_are_read_only_and_do_not_block_incoming_writes() {
        let (store, dir) = test_store();
        let item = test_message("item A", 10);
        store
            .upsert_contact(&item.contact_id, None, None, None, 0)
            .unwrap();
        store.add_message(&item).unwrap();
        let mut reader = store.search_reader().unwrap();
        assert!(reader
            .execute("UPDATE contacts SET name=NULL WHERE 0", [])
            .is_err());
        let wrote = Cell::new(false);
        let tx = reader.transaction().unwrap();
        let page = search()
            .run(&tx, || {
                if !wrote.replace(true) {
                    store.add_message(&test_message("item B", 20)).unwrap();
                }
                false
            })
            .unwrap()
            .unwrap();
        assert_eq!(page.total, 1);
        assert_eq!(page.messages[0].id, "item A");
        drop(tx);
        let tx = reader.transaction().unwrap();
        let later = search().run(&tx, || false).unwrap().unwrap();
        assert_eq!(later.total, 2);
        assert_eq!(later.messages[0].id, "item B");
        assert!(search().run(&tx, || true).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn held_search_slots_are_shared_by_clones_and_only_a_lean_page_returns() {
        let (store, dir) = test_store();
        let item = test_message("item A", 10);
        store
            .upsert_contact(&item.contact_id, None, None, None, 0)
            .unwrap();
        let slots = store.search_slots.try_acquire_many(2).unwrap();
        assert!(store.clone().search_messages(search()).await.is_err());
        drop(slots);
        let media = serde_json::json!({
            "type":"image","caption":"from a photo","media_data":"X".repeat(128*1024)
        })
        .to_string();
        for i in 0..16 {
            let mut message = test_message(&format!("item {i}"), i);
            message.content_json = media.clone();
            message.content_type = "image".into();
            store.add_message(&message).unwrap();
        }
        let page = store.search_messages(search()).await.unwrap().unwrap();
        assert_eq!(page.total, 16);
        assert_eq!(page.messages.len(), 1);
        assert!(page.messages[0].content_json.len() < 128);
        assert!(!page.messages[0].content_json.contains("media_data"));
        assert_eq!(
            page.messages[0].content.as_ref().unwrap()["caption"],
            "from a photo"
        );
        assert_eq!(store.search_slots.available_permits(), 2);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
