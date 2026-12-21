//! Read-only message search. Counting exact matches for the MCP tool
//! requires scanning text, but only the requested page needs to survive it.
use super::*;
use rusqlite::{OpenFlags, Transaction};
use std::sync::Weak;

pub(crate) mod saved;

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
        self.search_snapshot(move |tx| search.run(tx)).await
    }

    async fn search_snapshot<T: Send + 'static>(
        &self,
        run: impl FnOnce(&Transaction<'_>) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        // Wait in the existing request future. Only active scans occupy
        // a blocking thread or open a snapshot.
        let permit = self.search_slots.clone().acquire_owned().await?;
        let store = self.clone();
        let client = Arc::new(());
        let active = Arc::downgrade(&client);
        let result = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let mut reader = store.search_reader(active)?;
            let snapshot = reader.transaction()?;
            run(&snapshot)
        })
        .await?;
        drop(client);
        result
    }

    // The normal store uses WAL. Hold its mutex only to obtain the path,
    // then use one independent snapshot for both the count and the page.
    fn search_reader(&self, client: Weak<()>) -> Result<Connection> {
        let path = self
            .conn
            .lock()
            .unwrap()
            .path()
            .filter(|path| !path.is_empty())
            .context("Missing search database")?
            .to_owned();
        let reader = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        // A cancelled caller drops the only strong reference. SQLite can
        // spend the whole query in one step if no rows pass the filters.
        reader.progress_handler(2048, Some(move || client.strong_count() == 0));
        Ok(reader)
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
    fn run(&self, tx: &Transaction<'_>) -> Result<Option<SearchPage>> {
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
        let upper = if self.before.is_some() {
            "AND m.timestamp < ?3"
        } else {
            ""
        };
        let sql = format!(
            r#"SELECT m.id,m.original_text,m.translated_text,
                CASE WHEN json_valid(m.content_json) THEN
                    CASE WHEN json_type(m.content_json,'$.body')='text'
                         THEN json_extract(m.content_json,'$.body') END
                END,m.sender_name
            FROM messages m WHERE {scope}
                AND m.timestamp >= ?2 {upper}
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

    impl MessageStore {
        pub(crate) fn hold_search_slots(&self) -> tokio::sync::SemaphorePermit<'_> {
            self.search_slots.try_acquire_many(2).unwrap()
        }
    }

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
        let client = Arc::new(());
        let mut reader = store.search_reader(Arc::downgrade(&client)).unwrap();
        assert!(reader
            .execute("UPDATE contacts SET name=NULL WHERE 0", [])
            .is_err());
        let tx = reader.transaction().unwrap();
        let mut stmt = tx.prepare("SELECT id FROM messages").unwrap();
        let mut rows = stmt.query([]).unwrap();
        assert!(rows.next().unwrap().is_some());
        store.add_message(&test_message("item B", 20)).unwrap();
        let page = search().run(&tx).unwrap().unwrap();
        assert_eq!(page.total, 1);
        assert_eq!(page.messages[0].id, "item A");
        drop(rows);
        drop(stmt);
        drop(tx);
        let tx = reader.transaction().unwrap();
        let later = search().run(&tx).unwrap().unwrap();
        assert_eq!(later.total, 2);
        assert_eq!(later.messages[0].id, "item B");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn held_search_slots_are_shared_by_clones_and_only_a_lean_page_returns() {
        let (store, dir) = test_store();
        let item = test_message("item A", 10);
        store
            .upsert_contact(&item.contact_id, None, None, None, 0)
            .unwrap();
        let slots = store.hold_search_slots();
        let other = store.clone();
        let pending = other.search_messages(search());
        tokio::pin!(pending);
        tokio::select! {
            biased;
            _ = &mut pending => panic!("a third search must wait for a slot"),
            _ = std::future::ready(()) => (),
        }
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
        let page = pending.await.unwrap().unwrap();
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
    #[test]
    fn cancelled_search_interrupts_sqlite_even_if_no_rows_qualify() {
        let (store, dir) = test_store();
        let item = test_message("item", 10);
        store
            .upsert_contact(&item.contact_id, None, None, None, 0)
            .unwrap();
        store
            .conn
            .lock()
            .unwrap()
            .execute(
                "WITH RECURSIVE items(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM items WHERE n<4096)
             INSERT INTO messages(id,contact_id,timestamp,is_from_me,content_type,content_json)
             SELECT 'item-'||n,?1,n,0,'text','{}' FROM items",
                [item.contact_id],
            )
            .unwrap();
        let client = Arc::new(());
        let mut reader = store.search_reader(Arc::downgrade(&client)).unwrap();
        let tx = reader.transaction().unwrap();
        let outgoing = MessageSearch {
            outgoing: Some(true),
            ..search()
        };
        assert_eq!(outgoing.run(&tx).unwrap().unwrap().total, 0);
        drop(client);
        let failure = outgoing.run(&tx).err().expect("cancelled scan should stop");
        let error = failure.downcast_ref::<rusqlite::Error>().unwrap();
        assert_eq!(
            error.sqlite_error_code(),
            Some(rusqlite::ErrorCode::OperationInterrupted)
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn dropping_the_caller_keeps_the_slot_until_the_worker_exits() {
        use std::future::Future;
        use std::task::{Context, Waker};
        let (store, dir) = test_store();
        {
            // Hold the path lookup so a real worker cannot finish between
            // launching the scan and dropping the request future.
            let _lock = store.conn.lock().unwrap();
            let mut request = Box::pin(store.search_messages(search()));
            let mut cx = Context::from_waker(Waker::noop());
            assert!(request.as_mut().poll(&mut cx).is_pending());
            assert_eq!(store.search_slots.available_permits(), 1);
            drop(request);
            assert_eq!(store.search_slots.available_permits(), 1);
        }
        let _both = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            store.search_slots.acquire_many(2),
        )
        .await
        .expect("abandoned search did not give its slot back")
        .unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }
}
