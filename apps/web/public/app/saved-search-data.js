// The search API returns display text, never a message for the chat cache.
const id = (value) => typeof value === 'string' && !!value.trim();
const integer = Number.isSafeInteger;
const field = (value) => value == null || typeof value === 'string';
const sources = ['original', 'translation', 'caption', 'translatedCaption'];
const kinds = [
  'text',
  'image',
  'video',
  'document',
  'audio',
  'sticker',
  'location',
  'contact',
  'poll',
];

function reference(row) {
  return (
    id(row?.messageId) &&
    integer(row.timestamp) &&
    (row.editedAtMs == null || integer(row.editedAtMs))
  );
}

function validCursor(cursor) {
  // An empty encoded boundary is meaningful. Pass it through unchanged.
  return (
    integer(cursor?.timestamp) &&
    Object.keys(cursor).length === 2 &&
    (id(cursor.messageId) || typeof cursor.boundary === 'string')
  );
}

export function checkPage(page, previous, ids) {
  const cursor = page?.nextCursor;
  const matches = page?.matches;
  if (
    !Array.isArray(matches) ||
    matches.length > 20 ||
    (cursor !== null &&
      (!validCursor(cursor) ||
        (previous &&
          cursor.timestamp === previous.timestamp &&
          cursor.messageId === previous.messageId &&
          cursor.boundary === previous.boundary)))
  ) {
    throw new Error('Invalid result page');
  }
  const seen = new Set();
  for (const hit of matches) {
    if (
      !reference(hit) ||
      !id(hit.contactId) ||
      !id(hit.excerpt) ||
      !sources.includes(hit.source) ||
      ids.has(hit.messageId) ||
      seen.has(hit.messageId)
    )
      throw new Error('Invalid result');
    seen.add(hit.messageId);
  }
}

export function contextTarget(hit, query) {
  const { contactId, messageId, timestamp, editedAtMs } = hit;
  return { contactId, messageId, timestamp, editedAtMs, query };
}

export function checkContext(data, target) {
  if (
    data?.contactId !== target.contactId ||
    data.messageId !== target.messageId ||
    typeof data.earlierIncomplete !== 'boolean' ||
    typeof data.laterIncomplete !== 'boolean' ||
    !Array.isArray(data.messages) ||
    data.messages.length > 13
  )
    throw new Error('Invalid context');
  const seen = new Set();
  let last = -Infinity;
  for (const row of data.messages) {
    if (
      !reference(row) ||
      seen.has(row.messageId) ||
      row.timestamp < last ||
      typeof row.isFromMe !== 'boolean' ||
      !kinds.includes(row.kind) ||
      !field(row.originalText) ||
      !field(row.translatedText) ||
      !field(row.senderName)
    )
      throw new Error('Invalid message');
    if (
      row.messageId === target.messageId &&
      (row.timestamp !== target.timestamp ||
        (row.editedAtMs ?? null) !== (target.editedAtMs ?? null) ||
        !(id(row.originalText) || id(row.translatedText)))
    )
      throw new Error('Message changed');
    seen.add(row.messageId);
    last = row.timestamp;
  }
  if (!seen.has(target.messageId)) throw new Error('Missing message');
}

export function canSearch(app, session) {
  return (
    !!session &&
    session === app.avatarSession &&
    !session.signal.aborted &&
    app.avatarContactsReady &&
    !app.authExpired &&
    !app.demoMode
  );
}

// Both the headers and the body can arrive after another search or sign-in.
export async function readSaved(app, signal, path, body) {
  const session = app.avatarSession;
  const visit = app.chatVisit;
  const current = () =>
    !signal.aborted && app.chatVisit === visit && canSearch(app, session);
  if (!current()) return;
  const response = await app.apiFetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    cache: 'no-store',
    body: JSON.stringify(body),
    signal,
  });
  if (!current()) return;
  if (response.status === 404 && path === '/api/message-context') return null;
  if (response.status !== 200) throw new Error('Search unavailable');
  const data = await response.json();
  if (!current()) return;
  if (!data) throw new Error('Invalid response');
  return data;
}

// Use the first literal, case-insensitive Unicode match just as the server
// does. Slicing a lowercased copy can shift the offsets in the original.
export function splitMatch(text, query) {
  if (!query) return null;
  const literal = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(literal, 'iu').exec(text);
  if (!match) return null;
  return [
    text.slice(0, match.index),
    match[0],
    text.slice(match.index + match[0].length),
  ];
}
