//! Read-only web search and a small context window. The cursor tracks raw
//! rows inspected, including rows that cannot be shown or have no match.
use super::*;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use regex::Regex;

#[cfg(test)]
mod tests;

const SCAN_LIMIT: usize = 1000;
const PAGE_SIZE: usize = 20;
const NEIGHBORS: usize = 6;

const ID_LIMIT: usize = 512;

pub(crate) fn valid_id(id: &str) -> bool {
    id.len() <= ID_LIMIT && !id.trim().is_empty() && !id.chars().any(char::is_control)
}

// SQLite orders IDs by UTF-8 bytes. Keep through the first whole character
// beyond the ID limit: no valid ID can sort between this prefix and the row.
// The exclusive cursor still works if the boundary row is then deleted.
fn boundary(id: &str) -> &str {
    let end = (ID_LIMIT + 1..=ID_LIMIT + 4)
        .find(|&i| id.is_char_boundary(i))
        .unwrap_or(id.len());
    &id[..end]
}

#[derive(Deserialize, Serialize)]
#[serde(untagged, deny_unknown_fields, rename_all_fields = "camelCase")]
enum WireCursor {
    Message { timestamp: i64, message_id: String },
    Boundary { timestamp: i64, boundary: String },
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(try_from = "WireCursor", into = "WireCursor")]
pub(crate) struct Cursor {
    timestamp: i64,
    message_id: String,
}

impl From<Cursor> for WireCursor {
    fn from(
        Cursor {
            timestamp,
            message_id,
        }: Cursor,
    ) -> Self {
        if valid_id(&message_id) {
            Self::Message {
                timestamp,
                message_id,
            }
        } else {
            Self::Boundary {
                timestamp,
                boundary: URL_SAFE_NO_PAD.encode(message_id),
            }
        }
    }
}

impl TryFrom<WireCursor> for Cursor {
    type Error = &'static str;

    fn try_from(cursor: WireCursor) -> Result<Self, Self::Error> {
        const INVALID: &str = "invalid cursor";
        match cursor {
            WireCursor::Message {
                timestamp,
                message_id,
            } if valid_id(&message_id) => Ok(Self {
                timestamp,
                message_id,
            }),
            WireCursor::Boundary {
                timestamp,
                boundary: encoded,
            } => {
                let bytes = URL_SAFE_NO_PAD.decode(encoded).map_err(|_| INVALID)?;
                let message_id = String::from_utf8(bytes).map_err(|_| INVALID)?;
                if valid_id(&message_id) || boundary(&message_id) != message_id {
                    return Err(INVALID);
                }
                Ok(Self {
                    timestamp,
                    message_id,
                })
            }
            _ => Err(INVALID),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Target {
    pub contact_id: String,
    pub message_id: String,
    pub timestamp: i64,
    pub edited_at_ms: Option<i64>,
    pub query: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Page {
    matches: Vec<Hit>,
    next_cursor: Option<Cursor>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Hit {
    contact_id: String,
    message_id: String,
    timestamp: i64,
    edited_at_ms: Option<i64>,
    excerpt: String,
    source: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MessageContext {
    contact_id: String,
    message_id: String,
    messages: Vec<Line>,
    earlier_incomplete: bool,
    later_incomplete: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Line {
    message_id: String,
    timestamp: i64,
    edited_at_ms: Option<i64>,
    is_from_me: bool,
    kind: String,
    original_text: Option<String>,
    translated_text: Option<String>,
    sender_name: Option<String>,
}

// Keep the left join: an orphan must consume scan budget too. Only fetch
// fields used for display; never copy attachment or quoted JSON into Rust.
const COLUMNS: &str = r#"SELECT m.timestamp,m.id,c.id,m.is_from_me,lower(m.content_type),
    CASE WHEN json_valid(m.content_json) THEN json_extract(m.content_json,
      '$.type','$.edited_at_ms','$.body','$.caption','$.is_voice_note','$.isVoiceNote') END,
    m.original_text,m.translated_text,
    CASE WHEN lower(m.chat_type)='group' AND NOT m.is_from_me THEN substr(m.sender_name,1,80) END,
    m.is_translated IS 1
    FROM messages m"#;
const CONTACT: &str = "LEFT JOIN contacts c ON c.id=m.contact_id";

#[derive(Deserialize)]
struct Content(
    String,
    Option<i64>,
    Option<String>,
    Option<String>,
    serde_json::Value,
    serde_json::Value,
);

fn visible(row: &rusqlite::Row<'_>) -> rusqlite::Result<Option<(String, Line)>> {
    let Some(chat) = row.get::<_, Option<String>>(2)? else {
        return Ok(None);
    };
    let message_id = row.get_ref(1)?.as_str()?;
    if chat.eq_ignore_ascii_case("status@broadcast") || !valid_id(&chat) || !valid_id(message_id) {
        return Ok(None);
    }
    let Some(json) = row.get_ref(5)?.as_str_or_null()? else {
        return Ok(None);
    };
    let Ok(Content(wire, edited_at_ms, body, caption, voice, camel_voice)) =
        serde_json::from_str(json)
    else {
        return Ok(None);
    };
    let kind = wire.to_ascii_lowercase();
    let declared: String = row.get(4)?;
    if declared != kind && !(declared == "voice note" && kind == "audio") {
        return Ok(None);
    }
    // The incoming audio worker can save a transcript even when the
    // bridge did not mark the recording as a voice note.
    let searchable_audio = kind == "audio"
        && (declared == "voice note"
            || voice == true
            || camel_voice == true
            || row.get::<_, bool>(9)?);
    let (original_text, translated_text) = if searchable_audio
        || matches!(kind.as_str(), "text" | "image" | "video" | "document")
    {
        // Only persisted transcript fields are searchable for audio.
        let field = match kind.as_str() {
            "audio" => None,
            "text" => body,
            _ => caption,
        };
        let original = row
            .get::<_, Option<String>>(6)?
            .filter(|s| !s.trim().is_empty());
        let translated = row
            .get::<_, Option<String>>(7)?
            .filter(|s| !s.trim().is_empty());
        // Outgoing media stores the translated caption in content.
        // Prefer the user's saved original, not a second translation.
        let original = original
            .or_else(|| field.filter(|s| !s.trim().is_empty() && Some(s) != translated.as_ref()));
        if kind == "text" && original.is_none() && translated.is_none() {
            return Ok(None);
        }
        (original, translated)
    } else if matches!(
        kind.as_str(),
        "audio" | "sticker" | "location" | "contact" | "poll"
    ) {
        (None, None)
    } else {
        return Ok(None);
    };
    Ok(Some((
        chat,
        Line {
            message_id: message_id.to_owned(),
            timestamp: row.get(0)?,
            edited_at_ms,
            is_from_me: row.get(3)?,
            kind,
            original_text,
            translated_text,
            sender_name: row.get(8)?,
        },
    )))
}

fn literal(query: &str) -> Result<Regex> {
    Ok(regex::RegexBuilder::new(&regex::escape(query))
        .case_insensitive(true)
        .build()?)
}

fn excerpt(text: &str, query: &Regex, side: usize) -> Option<String> {
    // The literal Unicode matcher gives byte offsets in the original string,
    // even when the upper and lower case spellings differ in length.
    let found = query.find(text)?;
    let left = text[..found.start()]
        .char_indices()
        .rev()
        .nth(side - 1)
        .map_or(0, |(i, _)| i);
    let right = text[found.end()..]
        .char_indices()
        .nth(side)
        .map_or(text.len(), |(i, _)| found.end() + i);
    let mut out = String::new();
    if left > 0 {
        out.push('…');
    }
    out.push_str(&text[left..right]);
    if right < text.len() {
        out.push('…');
    }
    Some(out)
}

impl Line {
    fn hit(self, contact_id: String, query: &Regex) -> Option<Hit> {
        let labels = if matches!(self.kind.as_str(), "text" | "audio") {
            ["original", "translation"]
        } else {
            ["caption", "translatedCaption"]
        };
        let (source, excerpt) = labels
            .into_iter()
            .zip([self.original_text, self.translated_text])
            .find_map(|(source, value)| Some((source, excerpt(&value?, query, 48)?)))?;
        Some(Hit {
            contact_id,
            message_id: self.message_id,
            timestamp: self.timestamp,
            edited_at_ms: self.edited_at_ms,
            source,
            excerpt,
        })
    }

    // With a phrase, the target must still match (a saved translation can
    // change independently of the edit revision). Keep the match in view.
    fn bounded(mut self, query: Option<&Regex>) -> Option<Self> {
        let mut matched = query.is_none();
        for text in [&mut self.original_text, &mut self.translated_text]
            .into_iter()
            .flatten()
        {
            if let Some(window) = query.and_then(|q| excerpt(text, q, 450)) {
                *text = window;
                matched = true;
            } else if let Some((end, _)) = text.char_indices().nth(1024) {
                text.truncate(end);
                text.push('…');
            }
        }
        matched.then_some(self)
    }
}

fn search(tx: &Transaction<'_>, query: &Regex, cursor: Option<Cursor>) -> Result<Page> {
    let before = if cursor.is_some() {
        "WHERE (m.timestamp,m.id)<(?1,?2)"
    } else {
        ""
    };
    let sql = format!(
        "{COLUMNS} INDEXED BY idx_messages_feed_cursor {CONTACT} {before}
        ORDER BY m.timestamp DESC,m.id DESC LIMIT {SCAN_LIMIT}"
    );
    let mut stmt = tx.prepare(&sql)?;
    let mut rows = match cursor {
        Some(key) => stmt.query(params![key.timestamp, key.message_id])?,
        None => stmt.query([])?,
    };
    let mut page = Page {
        matches: Vec::new(),
        next_cursor: None,
    };
    for scanned in 1..=SCAN_LIMIT {
        let Some(row) = rows.next()? else { break };
        if let Some((id, line)) = visible(row)? {
            if let Some(hit) = line.hit(id, query) {
                page.matches.push(hit);
            }
        }
        if page.matches.len() == PAGE_SIZE || scanned == SCAN_LIMIT {
            let key = Cursor {
                timestamp: row.get(0)?,
                message_id: boundary(row.get_ref(1)?.as_str()?).to_owned(),
            };
            let more: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM messages INDEXED BY idx_messages_feed_cursor WHERE (timestamp,id)<(?1,?2))",
                params![key.timestamp, key.message_id],
                |r| r.get(0),
            )?;
            page.next_cursor = more.then_some(key);
            break;
        }
    }
    Ok(page)
}

fn context(tx: &Transaction<'_>, target: Target) -> Result<Option<MessageContext>> {
    let index = "INDEXED BY idx_messages_contact_timestamp_id_desc";
    let scope = format!("{COLUMNS} {index} {CONTACT} WHERE m.contact_id=?1 AND (m.timestamp,m.id)");
    let args = params![target.contact_id, target.timestamp, target.message_id];
    let exact = tx
        .query_row(&format!("{scope}=(?2,?3)"), args, visible)
        .optional()?
        .flatten();
    let Some((contact_id, line)) = exact else {
        return Ok(None);
    };
    if line.edited_at_ms != target.edited_at_ms
        || (line.original_text.is_none() && line.translated_text.is_none())
    {
        return Ok(None);
    }
    let query = target.query.as_deref().map(literal).transpose()?;
    let Some(line) = line.bounded(query.as_ref()) else {
        return Ok(None);
    };
    let neighbors = |op: &str, order: &str| -> Result<(Vec<Line>, bool)> {
        let mut stmt = tx.prepare(&format!(
            "{scope}{op}(?2,?3) ORDER BY m.timestamp {order},m.id {order} LIMIT {SCAN_LIMIT}"
        ))?;
        let mut rows = stmt.query(args)?;
        let mut lines = Vec::new();
        for scanned in 1..=SCAN_LIMIT {
            let Some(row) = rows.next()? else { break };
            if let Some((_, line)) = visible(row)? {
                lines.extend(line.bounded(None));
                if lines.len() == NEIGHBORS {
                    break;
                }
            }
            if scanned == SCAN_LIMIT {
                // The scan budget ran out before filling this side. Probe
                // one index key without loading another message body.
                let more = tx.query_row(
                    &format!("SELECT EXISTS(SELECT 1 FROM messages {index} WHERE contact_id=?1 AND (timestamp,id){op}(?2,?3))"),
                    params![contact_id, row.get::<_, i64>(0)?, row.get_ref(1)?.as_str()?],
                    |r| r.get(0),
                )?;
                return Ok((lines, more));
            }
        }
        Ok((lines, false))
    };
    let (mut messages, earlier_incomplete) = neighbors("<", "DESC")?;
    messages.reverse();
    messages.push(line);
    let (later, later_incomplete) = neighbors(">", "ASC")?;
    messages.extend(later);
    Ok(Some(MessageContext {
        contact_id,
        message_id: target.message_id,
        messages,
        earlier_incomplete,
        later_incomplete,
    }))
}

impl MessageStore {
    pub(crate) async fn search_saved(&self, query: String, cursor: Option<Cursor>) -> Result<Page> {
        self.search_snapshot(move |tx| search(tx, &literal(&query)?, cursor))
            .await
    }

    pub(crate) async fn saved_context(&self, target: Target) -> Result<Option<MessageContext>> {
        self.search_snapshot(move |tx| context(tx, target)).await
    }
}
