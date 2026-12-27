// One owner for the ordinary history pane. Topic pages manage their own cursor.
import { checkReply, keepCached } from './message-version.js?v=20261226-quote';

function compare(a, b) {
  return a.timestamp - b.timestamp || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function sameVisit(app, load) {
  return (
    app.composerSession === load.session &&
    app.currentContactId === load.contactId &&
    app.chatVisit === load.visit &&
    app.messages === load.cache &&
    !app.authExpired &&
    !app.demoMode
  );
}

function needsFullHistory(app) {
  return Boolean(
    app.messageSearchQuery ||
    app.starredOnly ||
    (app.chatContext && !app.topics?.selectedId),
  );
}

function current(app, load) {
  return app.conversationLoad === load && sameVisit(app, load);
}

async function page(app, load, limit, before) {
  const query = new URLSearchParams({ limit });
  if (before) {
    query.set('before', before.timestamp);
    query.set('beforeId', before.id);
  }
  const response = await app.apiFetch(
    `/api/messages/${encodeURIComponent(load.contactId)}?${query}`,
    { signal: load.controller.signal },
  );
  if (!response.ok) throw new Error('History unavailable');
  const data = await response.json();
  const { messages, hasMore } = Array.isArray(data)
    ? { messages: data, hasMore: false }
    : data;
  if (
    !Array.isArray(messages) ||
    typeof hasMore !== 'boolean' ||
    messages.some(
      (m) =>
        !m ||
        (m.contactId ?? m.contact_id) !== load.contactId ||
        typeof m.id !== 'string' ||
        !m.id ||
        !Number.isSafeInteger(m.timestamp),
    )
  )
    throw new Error('Invalid history');
  messages.sort(compare);
  const first = messages[0];
  if (hasMore && (!first || (before && compare(first, before) >= 0) || !limit))
    throw new Error('Invalid history cursor');
  return {
    messages,
    hasMore,
    cursor: first && { timestamp: first.timestamp, id: first.id },
  };
}

function saveCursor(app, id, { cursor, hasMore }) {
  (app.historyCursors ??= new Map()).set(id, cursor);
  app.messagesHasMore.set(id, hasMore);
  if (hasMore) app.fullyLoadedContacts.delete(id);
  else app.fullyLoadedContacts.add(id);
}

async function requestEarlier(app, button, contactId) {
  if (app.conversationLoad || app.topics?.selectedId) return;
  const pane = document.getElementById('messages-list');
  const focused = document.activeElement === button;
  if (focused) pane.focus({ preventScroll: true });
  const visit = app.chatVisit;
  await app.loadOlderMessages(contactId);
  if (
    focused &&
    app.chatVisit === visit &&
    app.conversationRetry?.kind === 'older' &&
    document.activeElement === pane
  )
    app.historyRetryButton()?.focus({ preventScroll: true });
}

function showRetry(app, { contactId, kind, visit, cache, session }) {
  if (app.topics?.selectedId) return;
  const pane = document.getElementById('messages-list');
  if (!pane) return;
  pane.querySelector('.messages-loading-state')?.remove();
  pane.querySelector('.history-earlier')?.remove();
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'history-retry modal-button secondary';
  button.textContent = 'Couldn’t load messages. Try again';
  app.conversationRetry = { button, contactId, kind, visit, cache, session };
  button.addEventListener('click', () => {
    if (app.historyRetryButton() !== button) return;
    if (kind === 'older') void requestEarlier(app, button, contactId);
    // Show in chat temporarily clears both filters, even for a full search.
    else void app.loadMessages(contactId, kind === 'all');
  });
  if (app.historyRetryButton()) pane.prepend(button);
}

function runLoad(app, contactId, kind, work) {
  const quote = kind === 'quote' && app.quotePoint;
  const previous = app.conversationLoad;
  if (
    !contactId ||
    contactId !== app.currentContactId ||
    app.authExpired ||
    app.demoMode
  )
    return;
  if (
    previous &&
    current(app, previous) &&
    (quote || kind === 'older' || (kind === 'all' && previous.kind === kind))
  )
    return previous.done;
  const reactions =
    previous && current(app, previous) ? previous.reactions : [];
  // A quote gets at most one page. Preserve an existing full-search retry.
  if (!quote) app.cancelConversationLoad();
  const load = {
    quote,
    contactId,
    kind,
    visit: app.chatVisit,
    session: app.composerSession,
    cache: app.messages,
    controller: quote?.controller ?? new AbortController(),
    reactions,
    indicator: kind === 'older' ? app.showLoadingIndicator() : null,
  };
  app.conversationLoad = load;
  app.updateEarlierButton?.();
  load.done = work(load)
    .catch(() => {
      if (quote) return 'retry';
      if (current(app, load)) showRetry(app, load);
    })
    .finally(() => {
      load.indicator?.remove();
      if (app.conversationLoad === load) {
        app.conversationLoad = null;
        app.updateEarlierButton?.();
      }
    });
  return load.done;
}

// Prefer a live edit or translation made after the request started. Reaction
// clocks are independent of the text revision and include removed reactions.
function reconcile(app, row, latest, before) {
  if (!latest || latest === row) return row;
  const newer = keepCached(row, latest);
  const changed =
    latest !== before?.message ||
    (latest.translatedText ?? latest.translated_text) !== before?.translation;
  const result = changed && !newer ? latest : row;
  const other = result === latest ? row : latest;
  if (other.reactionStates) app.mergeReactionClocks(result, other);
  return result;
}

function replay(app, load, rows) {
  for (const event of load.reactions) app.applyReactionToMessages(rows, event);
}

export const conversationPageMethods = {
  historyIndicator() {
    const load = this.conversationLoad;
    if (
      load?.indicator &&
      sameVisit(this, load) &&
      !this.topics?.selectedId &&
      !this.messageSearchQuery &&
      !this.starredOnly
    )
      return load.indicator;
  },

  historyAction() {
    const retry = this.historyRetryButton();
    if (retry) return retry;
    const contactId = this.currentContactId;
    if (
      !this.messagesHasMore.get(contactId) ||
      this.topics?.selectedId ||
      this.messageSearchQuery ||
      this.starredOnly ||
      this.demoMode ||
      this.authExpired
    )
      return;

    const pane = document.getElementById('messages-list');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'history-earlier modal-button secondary';
    button.textContent = 'Earlier messages';
    this.updateEarlierButton(button);
    const point = {
      contactId,
      visit: this.chatVisit,
      cache: this.messages,
      session: this.composerSession,
    };
    button.addEventListener('click', () => {
      if (
        button.parentElement === pane &&
        sameVisit(this, point) &&
        !button.disabled &&
        !this.historyRetryButton()
      )
        void requestEarlier(this, button, contactId);
    });
    return button;
  },

  clearHistoryRetry() {
    const retry = this.conversationRetry;
    if (!retry) return;
    const pane = retry.button.parentElement;
    retry.button.remove();
    this.conversationRetry = null;
    // Staying in chat after a failed search can remove Retry without a
    // redraw. Restore the ordinary action for that visit only.
    if (pane && sameVisit(this, retry)) {
      const action = this.historyAction();
      if (action) pane.prepend(action);
    }
  },

  historyRetryButton() {
    const retry = this.conversationRetry;
    if (!retry) return;
    if (
      !sameVisit(this, retry) ||
      this.topics?.selectedId ||
      (retry.kind === 'all' &&
        !needsFullHistory(this) &&
        !this.quotePoint?.query &&
        !this.quotePoint?.starred)
    ) {
      this.clearHistoryRetry();
      return;
    }
    return retry.button;
  },

  cancelConversationLoad() {
    this.clearHistoryRetry();
    const load = this.conversationLoad;
    this.conversationLoad = null;
    if (load?.quote) this.clearQuote();
    load?.controller.abort();
    load?.indicator?.remove();
    if (load) this.updateEarlierButton?.();
  },

  loadMessages(contactId, full) {
    full ??= needsFullHistory(this);
    return runLoad(this, contactId, full ? 'all' : 'recent', async (load) => {
      const reply = this.replySource;
      const snapshot = new Map(
        (this.messages.get(contactId) || []).map((message) => [
          message.id,
          {
            message,
            translation: message.translatedText ?? message.translated_text,
          },
        ]),
      );
      let before;
      let result;
      let pageRows;
      do {
        result = await page(
          this,
          load,
          before ? 50 : full ? 0 : this.initialMessageLimit,
          before,
        );
        if (!current(this, load)) return;
        const { messages } = result;
        pageRows = this.normalizeLoadedMessages(contactId, messages);
        before = result.cursor;
      } while (!pageRows.length && result.hasMore);

      const cached = this.messages.get(contactId) || [];
      const latest = new Map(cached.map((m) => [m.id, m]));
      const merged = new Map();
      for (const row of pageRows)
        merged.set(
          row.id,
          reconcile(this, row, latest.get(row.id), snapshot.get(row.id)),
        );
      // A short recent page says nothing about an older quote. Only treat
      // absence as removal within the range this request actually covered.
      const original = reply && latest.get(reply.id);
      const missing =
        reply &&
        reply.contactId === contactId &&
        reply === this.replySource &&
        snapshot.get(reply.id)?.message === original &&
        !merged.has(reply.id) &&
        (!result.hasMore || compare(reply, result.cursor) >= 0);
      if (missing) this.invalidateReply('Message unavailable');
      if (this.replySource) checkReply(this, merged.get(this.replySource.id));
      for (const row of cached) {
        if (missing && row.id === reply.id) continue;
        if (
          !merged.has(row.id) &&
          (full ||
            snapshot.get(row.id)?.message !== row ||
            !this.messagesHasMore.has(contactId) ||
            !result.cursor ||
            compare(row, result.cursor) >= 0)
        )
          merged.set(row.id, row);
      }
      const rows = [...merged.values()].sort(compare);
      replay(this, load, rows);
      this.messages.set(contactId, rows);
      saveCursor(this, contactId, result);
      if (!this.topics?.selectedId) {
        this.refreshCurrentConversationView();
        this.setupScrollHandler();
      }
    });
  },

  ensureFullConversationLoaded(contactId = this.currentContactId) {
    if (!this.fullyLoadedContacts.has(contactId) && !this.topics?.selectedId)
      return this.loadMessages(contactId, true);
  },

  loadOlderMessages(contactId, quote) {
    if (contactId !== this.currentContactId) return;
    if (this.topics?.selectedId) return this.topics.loadOlder(quote);
    // Scrolling to a cached result must not replace the full-search retry.
    if (
      !quote &&
      this.conversationRetry?.kind === 'all' &&
      this.historyRetryButton()
    )
      return;
    if (!this.messagesHasMore.get(contactId)) return;
    let before =
      this.historyCursors?.get(contactId) || this.messages.get(contactId)?.[0];
    if (!before) return 'unavailable';
    const kind = quote ? 'quote' : 'older';
    return runLoad(this, contactId, kind, async (load) => {
      // Move by the raw cursor even when the entire page is hidden.
      while (current(this, load)) {
        const result = await page(this, load, 50, before);
        if (!current(this, load) || (quote && !this.isCurrentQuote(quote)))
          return;
        const olderMessages = result.messages;
        const existingMessages = this.messages.get(contactId) || [];
        const rows = this.normalizeLoadedMessages(
          contactId,
          olderMessages,
          existingMessages,
        );
        const existing = new Map(existingMessages.map((m) => [m.id, m]));
        const added = new Map();
        let refreshed = false;
        for (const row of rows) {
          const latest = existing.get(row.id);
          if (!latest) {
            added.set(row.id, row);
            continue;
          }
          // A live or topic update can already sit behind our raw cursor.
          const merged = reconcile(this, row, latest);
          existing.set(row.id, merged);
          checkReply(this, merged);
          if (merged !== latest || Object.keys(row.reactionStates || {}).length)
            refreshed = true;
        }
        const inserted = [...added.values()];
        replay(this, load, inserted);
        saveCursor(this, contactId, result);
        if (inserted.length || refreshed) {
          this.messages.set(
            contactId,
            [...existing.values(), ...inserted].sort(compare),
          );
          if (!this.topics?.selectedId) {
            if (
              refreshed ||
              !existingMessages.length ||
              this.messageSearchQuery ||
              this.starredOnly ||
              compare(inserted.at(-1), existingMessages[0]) >= 0
            )
              this.refreshCurrentConversationView();
            else this.prependMessages(inserted);
          }
        }
        if (quote) {
          if (
            olderMessages.some(
              (m) => m.id === quote.target && !this.isDisplayableMessage(m),
            )
          )
            return 'unavailable';
          return;
        }
        if (inserted.length || !result.hasMore) return;
        before = result.cursor;
      }
    });
  },
};
