// Deletion is terminal. A tombstone need not carry the timestamp of the edit
// it replaces, and an older history page must not restore its text.
function kind(message) {
  return String(
    message?.content?.type ??
      message?.contentType ??
      message?.content_type ??
      '',
  ).toLowerCase();
}

export function removed(message) {
  return ['revoked', 'deleted'].includes(kind(message));
}

function revision(message) {
  return message?.content?.edited_at_ms ?? message?.content?.editedAtMs ?? 0;
}

export function keepCached(current, incoming) {
  if (!current) return false;
  if (removed(current) !== removed(incoming)) return removed(current);
  return revision(current) > revision(incoming);
}

// Keep the comparison separate from the small reply payload. Translations,
// delivery state, reaction changes and newly loaded media are not edits.
export function replySource(message, chat) {
  const content = message.content ?? {};
  return {
    id: message.id,
    timestamp: message.timestamp,
    contactId: message.contactId ?? message.contact_id ?? chat,
    revision: revision(message),
    kind: kind(message),
    text:
      content.body ??
      content.text ??
      content.caption ??
      content.fileName ??
      content.file_name ??
      '',
    outgoing: Boolean(message.isFromMe || message.is_from_me),
    image:
      content.type === 'image' ? content.media_data || content.mediaData : null,
  };
}

export function replyChange(source, row) {
  if (!source || !row || row.id !== source.id) return;
  const next = replySource(row, source.contactId);
  if (source.contactId !== next.contactId) return;
  if (
    removed(row) ||
    ['', 'unknown', 'protocol', 'reaction'].includes(next.kind)
  )
    return 'Message unavailable';
  if (next.revision < source.revision) return;
  if (
    next.revision !== source.revision ||
    next.kind !== source.kind ||
    next.outgoing !== source.outgoing ||
    next.text !== source.text ||
    (source.image && next.image && source.image !== next.image)
  )
    return 'Message edited';
}

export function checkReply(app, row) {
  const change = replyChange(app.replySource, row);
  if (change) app.invalidateReply(change);
}
