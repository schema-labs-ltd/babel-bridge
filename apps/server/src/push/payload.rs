//! Bound the final, uncompressed JSON sent to APNs. A character count alone
//! misses UTF-8, escaping, and the copies of text used by the Apple extension.

use super::*;

const APNS_LIMIT: usize = 4096;

impl PushNotification {
    pub(super) fn apns_body(&self) -> Result<Vec<u8>> {
        if let Some(body) = encode_if_fits(&self.payload)? {
            return Ok(body);
        }
        let mut compact = self.payload.clone();
        // NotificationMessagePresentation uses the alert's body when the
        // duplicate is absent. Keep messageBodyIncludesGroup so a literal
        // "[Group] " at the start of a message is never mistaken for a prefix.
        if compact["messageBody"] == compact["aps"]["alert"]["body"]
            && remove(&mut compact, "messageBody").is_some()
        {
            if let Some(body) = encode_if_fits(&compact)? {
                return Ok(body);
            }
        }
        remove(&mut compact, "avatarUrl");
        // Keep extension and summary names in step with the visible alert.
        shorten_names(&mut compact, DISPLAY_NAME_LIMIT);
        compact["aps"]["summary-arg"] = compact["conversationName"].clone();
        if let Some(body) = fit_preview(&mut compact)? {
            return Ok(body);
        }

        // Only oversized metadata remains. Drop optional identifiers whole,
        // never truncate one into a different sender, reply or tap target.
        remove(&mut compact, "senderId");
        remove(&mut compact["aps"], "summary-arg");
        if compact["chatType"] != "group" {
            remove(&mut compact, "chatType");
        }
        if let Some(body) = fit_routed(compact.clone())? {
            return Ok(body);
        }
        remove(&mut compact, "messageId");
        if let Some(body) = fit_routed(compact)? {
            return Ok(body);
        }

        // A contact that cannot fit has no safe reply target. Suppress
        // actions, private text and sound when mute settings cannot be read.
        Ok(serde_json::to_vec(&json!({
            "aps": {
                "alert": { "title": "Babel Bridge", "body": "New message" },
                "badge": self.payload["aps"]["badge"].as_i64().unwrap_or_default(),
            },
        }))?)
    }
}

fn shorten_names(payload: &mut Value, limit: usize) {
    fn shorten(fields: &mut Value, key: &str, limit: usize) {
        if let Some(name) = fields[key].as_str() {
            fields[key] = Value::String(truncate(name, limit));
        }
    }
    shorten(payload, "conversationName", limit);
    shorten(payload, "senderName", limit);
    shorten(&mut payload["aps"]["alert"], "title", limit);
    shorten(&mut payload["aps"]["alert"], "subtitle", limit);
}

// Try the complete route before falling back to just the chat. A shortened
// display name is preferable to losing a tap or reply target.
fn fit_routed(mut payload: Value) -> Result<Option<Vec<u8>>> {
    if let Some(body) = fit_preview(&mut payload)? {
        return Ok(Some(body));
    }
    remove(&mut payload["aps"], "thread-id");
    if let Some(body) = fit_preview(&mut payload)? {
        return Ok(Some(body));
    }
    shorten_names(&mut payload, 24);
    if let Some(body) = fit_preview(&mut payload)? {
        return Ok(Some(body));
    }
    // The standard alert still works without a messaging intent.
    for key in ["senderName", "conversationName", "recipientCount"] {
        remove(&mut payload, key);
    }
    remove(&mut payload["aps"], "mutable-content");
    remove(&mut payload["aps"]["alert"], "subtitle");
    payload["aps"]["alert"]["title"] = json!("Babel Bridge");
    fit_preview(&mut payload)
}

fn remove(payload: &mut Value, key: &str) -> Option<Value> {
    payload.as_object_mut()?.remove(key)
}

fn encode_if_fits(payload: &Value) -> Result<Option<Vec<u8>>> {
    // Stop writing at the limit even for unusually long profile metadata.
    let mut buffer = [0; APNS_LIMIT];
    let mut output = &mut buffer[..];
    match serde_json::to_writer(&mut output, payload) {
        Ok(()) => {
            let used = APNS_LIMIT - output.len();
            Ok(Some(buffer[..used].to_vec()))
        }
        Err(error) if error.io_error_kind() == Some(std::io::ErrorKind::WriteZero) => Ok(None),
        Err(error) => Err(error.into()),
    }
}

// Escaping can take up to six bytes per scalar. Search complete Unicode
// prefixes, measuring the exact bytes that the HTTP client will send.
fn fit_preview(payload: &mut Value) -> Result<Option<Vec<u8>>> {
    if let Some(body) = encode_if_fits(payload)? {
        return Ok(Some(body));
    }
    let original = payload["aps"]["alert"]["body"].take();
    let text = original.as_str().context("missing APNs alert text")?;
    let (mut start, mut end) = (1, text.chars().count());
    let mut best = None;
    while start < end {
        let mid = start + (end - start) / 2;
        payload["aps"]["alert"]["body"] = Value::String(truncate(text, mid));
        if let Some(bytes) = encode_if_fits(payload)? {
            best = Some(bytes);
            start = mid + 1;
        } else {
            end = mid;
        }
    }
    payload["aps"]["alert"]["body"] = original;
    Ok(best)
}

#[cfg(test)]
mod tests;
