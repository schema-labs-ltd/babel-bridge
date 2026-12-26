// Only viewport samples can create receipt work. Fetching, translating and live events cannot.
export class ViewedMessageTracker {
  constructor({ send, save = () => {}, pending = {}, dwell = 700 }) {
    this.send = send;
    this.save = save;
    this.dwell = dwell;
    this.since = new Map();
    this.completed = new Set();
    this.pending = new Map(
      Object.entries(pending).map(([chat, ids]) => [chat, new Set(ids)]),
    );
    this.sending = false;
    this.paused = false;
  }

  interrupt() {
    // Losing sight of the chat only cancels unfinished views. Already
    // earned receipts can still be delivered or retried.
    this.since.clear();
  }

  setPaused(paused) {
    this.paused = paused;
    if (paused) this.interrupt();
  }

  sample(messages, { active, now }) {
    if (this.paused) return;
    const visible = new Set();
    if (active)
      for (const message of messages) {
        if (!canSendReadReceipt(message)) continue;
        const key = `${message.contactId}:${message.id}`;
        visible.add(key);
        if (!this.since.has(key)) this.since.set(key, now);
        if (
          now - this.since.get(key) >= this.dwell &&
          !this.completed.has(key)
        ) {
          if (!this.pending.has(message.contactId))
            this.pending.set(message.contactId, new Set());
          this.pending.get(message.contactId).add(message.id);
          this.completed.add(key);
          this.persist();
        }
      }
    for (const key of this.since.keys())
      if (!visible.has(key)) this.since.delete(key);
  }

  persist() {
    this.save(
      Object.fromEntries(
        [...this.pending].map(([chat, ids]) => [chat, [...ids]]),
      ),
    );
  }

  async flush() {
    if (this.sending) return;
    this.sending = true;
    try {
      for (const [chat, ids] of this.pending) {
        // Another request can expire the session while a batch is in flight.
        if (this.paused) break;
        const batch = [...ids].slice(0, 200);
        await this.send(chat, batch);
        for (const id of batch) ids.delete(id);
        if (!ids.size) this.pending.delete(chat);
        this.persist();
      }
    } finally {
      this.sending = false;
    }
  }
}

export function canSendReadReceipt(message) {
  const type = String(
    message.content?.type || message.contentType || message.content_type || '',
  ).toLowerCase();
  return Boolean(
    message.id &&
    message.contactId &&
    !(message.isFromMe || message.is_from_me) &&
    !message.contactId.endsWith('@broadcast') &&
    !message.contactId.endsWith('@newsletter') &&
    !['reaction', 'revoked', 'protocol', 'unknown'].includes(type),
  );
}

export function isMessageVisible(rect, viewport) {
  const height = Math.max(
    0,
    Math.min(rect.bottom, viewport.bottom) - Math.max(rect.top, viewport.top),
  );
  const width = Math.max(
    0,
    Math.min(rect.right, viewport.right) - Math.max(rect.left, viewport.left),
  );
  return (
    rect.height > 0 &&
    rect.width > 0 &&
    height >= Math.min(rect.height * 0.5, 120) &&
    width >= rect.width * 0.5
  );
}

// Cache only an array offset. The live message list can be replaced, edited
// or prepended while a row stays on screen. Never keep that row or its text
// alive, and check the current chat and ID on every sample.
const offsets = new WeakMap();

export function visibleIncoming(rows, viewport, messages, contactId) {
  const visible = [];
  if (
    !messages?.length ||
    viewport.bottom <= viewport.top ||
    viewport.right <= viewport.left
  )
    return visible;

  // The conversation is a single column. The live collection excludes
  // separators, absolute loading indicators and outgoing messages.
  let start = 0;
  let end = rows.length;
  while (start < end) {
    const middle = Math.floor((start + end) / 2);
    // A hidden midpoint has no position. Probe the next laid-out row
    // in this half so a single hidden element cannot force a full scan.
    let probe = middle;
    let rect = rows[probe].getBoundingClientRect();
    while (!rect.height && ++probe < end)
      rect = rows[probe].getBoundingClientRect();
    if (probe < end && rect.bottom <= viewport.top) start = probe + 1;
    else end = middle;
  }
  for (let i = start; i < rows.length; i++) {
    const node = rows[i];
    const rect = node.getBoundingClientRect();
    if (rect.top >= viewport.bottom) break;
    if (!isMessageVisible(rect, viewport)) continue;

    const id = node.dataset.messageId;
    if (!id) continue;
    let index = offsets.get(node);
    if (messages[index]?.id !== id || messages[index].contactId !== contactId) {
      index = messages.findIndex(
        (m) => m.id === id && m.contactId === contactId,
      );
      if (index < 0) continue;
      offsets.set(node, index);
    }
    visible.push(messages[index]);
  }
  return visible;
}

const overlays = '.modal, .overlay, #command-palette';

export function chatIsCovered() {
  for (const el of document.querySelectorAll(`${overlays}, dialog[open]`)) {
    if (
      !el.classList.contains('hidden') &&
      el.getBoundingClientRect().height > 0 &&
      getComputedStyle(el).visibility === 'visible'
    )
      return true;
  }
  return false;
}

// Browsers can suspend the sampling timer in the background. A dialog can
// also open and close between ticks. Watch just the app's overlay elements,
// never the message list or its descendants.
export function bindViewingInterruptions(interrupt) {
  window.addEventListener('blur', interrupt);
  window.addEventListener('pagehide', interrupt);
  document.addEventListener('visibilitychange', interrupt);
  const selector = `${overlays}, dialog`;
  const observer = new MutationObserver((changes) => {
    for (const change of changes) {
      if (change.type === 'childList') {
        for (const el of [...change.addedNodes, ...change.removedNodes]) {
          if (!el.matches?.(selector)) continue;
          // A newly mounted dialog may already have opened and closed.
          interrupt();
          if (el.isConnected) watch(el);
        }
      } else if (
        change.target.getAttribute(change.attributeName) !== change.oldValue
      ) {
        // Reconnects can add "hidden" again to an already hidden overlay.
        interrupt();
      }
    }
  });
  function watch(el) {
    observer.observe(el, {
      attributeOldValue: true,
      attributeFilter: ['class', 'open', 'hidden', 'style'],
    });
  }
  for (const el of document.querySelectorAll(selector)) watch(el);
  // Native dialogs mount on body, and custom overlays mount on #app.
  observer.observe(document.body, { childList: true });
  observer.observe(document.getElementById('app'), { childList: true });
}
