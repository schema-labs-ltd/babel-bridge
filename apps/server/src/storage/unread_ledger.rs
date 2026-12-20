//! Per-chat unread membership and stored counts during WhatsApp history sync.
use super::*;
use rusqlite::Transaction;

const SEED_HISTORY_UNREAD: &str = "INSERT OR IGNORE INTO unread_messages(message_id,contact_id,timestamp)
    SELECT id,contact_id,timestamp FROM messages WHERE contact_id=?1 AND is_from_me=0
       AND lower(COALESCE(json_extract(content_json,'$.type'),content_type)) NOT IN ('reaction','revoked','protocol','unknown')
       AND id NOT IN (SELECT message_id FROM viewed_messages)
       AND id NOT IN (SELECT message_id FROM unread_messages)
    ORDER BY timestamp DESC,id DESC
    LIMIT COALESCE((SELECT MAX(0,unread_count-unread_ledger_count) FROM contacts WHERE id=?1),0)";

pub(super) const FILL_HISTORY_UNREAD: &str = "INSERT OR IGNORE INTO unread_messages(message_id,contact_id,timestamp)
    SELECT id,contact_id,timestamp FROM messages WHERE id=?2 AND contact_id=?1 AND is_from_me=0
        AND lower(COALESCE(json_extract(content_json,'$.type'),content_type)) NOT IN ('reaction','revoked','protocol','unknown')
        AND id NOT IN (SELECT message_id FROM viewed_messages)
        AND EXISTS(SELECT 1 FROM contacts WHERE id=?1 AND unread_count>unread_ledger_count)";

pub(super) const SETTLE_UNREAD_COUNT: &str =
    "UPDATE contacts SET unread_count=MIN(MAX(0,unread_count-?1),unread_ledger_count)
     WHERE id=?2";

pub(super) const BEFORE_READ: &str = "SELECT message_id FROM unread_messages
     WHERE contact_id=?1 AND timestamp<?2 ORDER BY timestamp DESC,message_id DESC";

pub(super) fn init(tx: &Transaction<'_>) -> Result<()> {
    // Keep both lookup keys next to the unread ID. Joining to messages
    // first used to visit the entire chat on each history item or view.
    if !tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('unread_messages') WHERE name='contact_id')",
        [],
        |row| row.get::<_, bool>(0),
    )? {
        tx.execute_batch(
            "ALTER TABLE unread_messages ADD COLUMN contact_id TEXT;
             ALTER TABLE unread_messages ADD COLUMN timestamp INTEGER;",
        )?;
    }

    // Older binaries only insert message IDs. A rollback can therefore leave
    // more rows to backfill, and a device alias repair can transfer rows.
    tx.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_unread_contact
             ON unread_messages(contact_id,timestamp DESC,message_id DESC);
         UPDATE unread_messages SET (contact_id,timestamp)=(
             SELECT contact_id,timestamp FROM messages WHERE id=message_id
         ) WHERE contact_id IS NULL;
         CREATE TRIGGER IF NOT EXISTS unread_move_chat AFTER UPDATE OF contact_id,timestamp ON messages
         WHEN OLD.contact_id != NEW.contact_id OR OLD.timestamp != NEW.timestamp
         BEGIN
             UPDATE unread_messages SET contact_id=NEW.contact_id,timestamp=NEW.timestamp WHERE message_id=NEW.id;
         END;",
    )?;
    // The badge may exceed the number of stored unread messages during
    // sync. Keep that second count in step with ledger writes, cascading
    // deletes and alias repairs. Counting the index per arrival still makes
    // imports with many unread messages quadratic.
    if !tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('contacts') WHERE name='unread_ledger_count')",
        [],
        |row| row.get::<_, bool>(0),
    )? {
        tx.execute_batch(
            "ALTER TABLE contacts ADD COLUMN unread_ledger_count INTEGER NOT NULL DEFAULT 0;
             UPDATE contacts SET unread_ledger_count=(
                 SELECT COUNT(*) FROM unread_messages WHERE contact_id=contacts.id
             ) WHERE id IN (SELECT contact_id FROM unread_messages);",
        )?;
    }
    tx.execute_batch(
        "CREATE TRIGGER IF NOT EXISTS unread_add AFTER INSERT ON unread_messages
         BEGIN
             UPDATE contacts SET unread_ledger_count=unread_ledger_count+1 WHERE id=NEW.contact_id;
         END;
         CREATE TRIGGER IF NOT EXISTS unread_remove AFTER DELETE ON unread_messages
         BEGIN
             UPDATE contacts SET unread_ledger_count=unread_ledger_count-1 WHERE id=OLD.contact_id;
         END;
         CREATE TRIGGER IF NOT EXISTS unread_transfer AFTER UPDATE OF contact_id ON unread_messages
         WHEN OLD.contact_id IS NOT NEW.contact_id
         BEGIN
             UPDATE contacts SET unread_ledger_count=unread_ledger_count-1 WHERE id=OLD.contact_id;
             UPDATE contacts SET unread_ledger_count=unread_ledger_count+1 WHERE id=NEW.contact_id;
         END;",
    )?;

    // The first history item after restart can follow an interrupted older
    // import. Never mark additional items unread just by opening the store.
    tx.execute_batch(
        "
        CREATE TEMP TABLE IF NOT EXISTS history_scanned(contact_id TEXT PRIMARY KEY);
        CREATE TEMP TRIGGER IF NOT EXISTS unread_deleted AFTER DELETE ON unread_messages
        BEGIN
            DELETE FROM history_scanned WHERE contact_id=OLD.contact_id;
        END;
        CREATE TEMP TRIGGER IF NOT EXISTS history_moved AFTER UPDATE OF contact_id ON messages
        WHEN OLD.contact_id != NEW.contact_id
        BEGIN
            DELETE FROM history_scanned WHERE contact_id IN (OLD.contact_id, NEW.contact_id);
        END;
    ",
    )?;
    Ok(())
}

/// WhatsApp sends the badge once, on the first item of a batch.
pub(super) fn set_badge(tx: &Transaction<'_>, chat: &str, count: u32) -> Result<()> {
    tx.execute(
        "UPDATE contacts SET unread_count=? WHERE id=?",
        params![i32::try_from(count).unwrap_or(i32::MAX), chat],
    )?;
    tx.execute("DELETE FROM unread_messages WHERE contact_id=?", [chat])?;
    tx.execute(SEED_HISTORY_UNREAD, [chat])?;
    tx.execute(
        "INSERT OR IGNORE INTO history_scanned(contact_id) VALUES (?)",
        [chat],
    )?;
    Ok(())
}

/// Once the newest eligible stored messages have been selected, only the
/// newly inserted item can fill a gap. A deletion or move invalidates that
/// assumption, so recheck the archive once when the next item arrives.
pub(super) fn fill(tx: &Transaction<'_>, chat: &str, id: &str) -> Result<()> {
    let first = tx.execute(
        "INSERT OR IGNORE INTO history_scanned(contact_id) VALUES (?)",
        [chat],
    )?;
    if first > 0 {
        tx.execute(SEED_HISTORY_UNREAD, [chat])?;
    } else {
        tx.execute(FILL_HISTORY_UNREAD, params![chat, id])?;
    }
    Ok(())
}
