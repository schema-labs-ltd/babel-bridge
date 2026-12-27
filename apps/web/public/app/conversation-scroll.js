// The counter is local to this view. Read receipts are sampled independently.
function sameView(app) {
  const view = app.reading;
  return (
    view &&
    view.visit === app.chatVisit &&
    view.contact === app.currentContactId &&
    view.topic === app.topics?.selectedId &&
    view.query === app.messageSearchQuery &&
    view.starred === app.starredOnly &&
    !app.authExpired
  );
}

function atLatest(list) {
  return list.scrollHeight - list.clientHeight - list.scrollTop <= 32;
}

function showCount(count) {
  const button = document.getElementById('jump-latest');
  if (!button) return;
  button.hidden = count === null;
  const badge = button.querySelector('.jump-latest-count');
  badge.hidden = !count;
  const text = count
    ? String(Math.min(count, 99)) + (count > 99 ? '+' : '')
    : '';
  if (badge.textContent !== text) badge.textContent = text;
  const label = count
    ? `Jump to latest, ${count} new message${count === 1 ? '' : 's'}`
    : 'Jump to latest';
  if (button.title !== label) {
    button.title = label;
    button.setAttribute('aria-label', label);
  }
}

export function resetReading(app) {
  app.reading = null;
  showCount(null);
}

// A scroll event can be delivered after a redraw, resize or switch of chat.
// Pagination needs actual upward travel within the same layout. Ignore the
// one-pixel touch nudge and WebKit's overscroll at either end.
function scrollPosition(list) {
  const range = list.scrollHeight - list.clientHeight;
  return { range, top: Math.max(1, Math.min(list.scrollTop, range)) };
}

export function movedUp(app, list) {
  if (!sameView(app)) return false;
  const before = app.reading.scroll;
  const { range, top } = scrollPosition(list);
  return range > 1 && range === before?.range && top < before.top;
}

export function updateReading(app, list) {
  if (!sameView(app)) return resetReading(app);
  app.reading.scroll = scrollPosition(list);
  const { arrivals } = app.reading;
  if (atLatest(list)) {
    arrivals.clear();
    showCount(null);
    return;
  }
  // Rows are kept in display order, so a scroll need only check the first
  // arrival still below the viewport, plus any rows just scrolled into view.
  if (arrivals.size) {
    const bottom = list.getBoundingClientRect().bottom;
    for (const [id, node] of arrivals) {
      if (
        node.parentElement === list &&
        node.getBoundingClientRect().top >= bottom
      )
        break;
      arrivals.delete(id);
    }
  }
  showCount(arrivals.size);
}

function incoming(message) {
  return message && !message.isFromMe && !message.is_from_me;
}

// Preview cards can resolve well after the history page. Compensate for
// the height change of just this row, using the scroll offset before layout
// so browsers with native scroll anchoring don't apply it a second time.
export function changePreview(app, element, change) {
  const row = element.closest('.message');
  const list = row?.parentElement;
  if (!sameView(app) || !row?.isConnected || list?.id !== 'messages-list')
    return change();
  const follow = atLatest(list);
  const top = list.scrollTop;
  const before = row.getBoundingClientRect();
  const above = before.bottom <= list.getBoundingClientRect().top;
  change();
  if (follow) app.scrollToBottom();
  else if (above)
    list.scrollTop = top + (row.getBoundingClientRect().height - before.height);
  updateReading(app, list);
}

// Most socket arrivals are simple appends. Keep existing media, text
// selections and DOM focus intact. Reconcile reordering and filters normally.
export function appendLatest(app, message) {
  if (
    !message ||
    !sameView(app) ||
    app.topics?.selectedId ||
    app.starredOnly ||
    app.messageSearchQuery ||
    message.contactId !== app.currentContactId
  )
    return false;
  const messages = app.messages.get(message.contactId);
  const list = document.getElementById('messages-list');
  const last = list.lastElementChild;
  if (
    messages.at(-1) !== message ||
    !last?.matches('.message') ||
    last.dataset.messageId !== messages.at(-2)?.id
  )
    return false;

  const follow = atLatest(list);
  app.appendMessage(message);
  if (follow) app.scrollToBottom();
  else {
    if (incoming(message))
      app.reading.arrivals.set(message.id, list.lastElementChild);
    updateReading(app, list);
  }
  return true;
}

export function captureReading(app, list) {
  if (!sameView(app)) {
    app.reading = {
      visit: app.chatVisit,
      contact: app.currentContactId,
      topic: app.topics?.selectedId,
      query: app.messageSearchQuery,
      starred: app.starredOnly,
      arrivals: new Map(),
    };
    return null;
  }
  if (atLatest(list)) return null;

  const clip = list.getBoundingClientRect();
  const anchors = new Map();
  for (const node of list.querySelectorAll('.message[data-message-id]')) {
    const row = node.getBoundingClientRect();
    if (row.top >= clip.bottom) break;
    if (row.bottom > clip.top)
      anchors.set(node.dataset.messageId, row.top - clip.top);
  }
  return { anchors, top: list.scrollTop };
}

// Rotation while a dialog covers the conversation can move the first
// visible row on WebKit. Reuse the redraw anchors only for the same view.
// A reader following the latest message should keep following new arrivals.
export function rememberReading(app, list) {
  if (!list?.clientHeight || !sameView(app)) return;
  const view = app.reading;
  const position = captureReading(app, list);
  if (!position) return;
  return () => {
    if (view === app.reading && sameView(app) && list.clientHeight)
      restoreReading(app, list, position);
  };
}

export function restoreReading(app, list, position, arrival) {
  if (!position || !sameView(app)) {
    app.scrollToBottom();
    return;
  }
  // Match by stable message ID, never by a row index or a selector containing
  // message text. If an edit removed the first anchor, use its neighbour.
  const { arrivals } = app.reading;
  const remaining = new Map();
  let anchor;
  for (const node of list.querySelectorAll('.message[data-message-id]')) {
    const id = node.dataset.messageId;
    if (!anchor && position.anchors.has(id)) anchor = node;
    if (arrivals.has(id) || (incoming(arrival) && arrival.id === id))
      remaining.set(id, node);
  }
  app.reading.arrivals = remaining;
  if (anchor) {
    const offset =
      anchor.getBoundingClientRect().top - list.getBoundingClientRect().top;
    list.scrollTop += offset - position.anchors.get(anchor.dataset.messageId);
  } else list.scrollTop = position.top;
  updateReading(app, list);
}
