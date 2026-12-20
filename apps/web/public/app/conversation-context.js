// One return point, only for this visit. Keep the IDs and position, never a
// snapshot of the messages: edits, stars and late history must be reflected.
export function sameConversation(app, point) {
  return (
    point &&
    !app.authExpired &&
    app.currentContactId === point.contact &&
    app.chatVisit === point.visit &&
    app.topics?.selectedId === point.topic &&
    app.composerSession === point.session &&
    app.demoMode === point.demo &&
    app.messages === point.cache
  );
}

export function conversationPoint(app, row) {
  return {
    contact: app.currentContactId,
    visit: app.chatVisit,
    topic: app.topics?.selectedId,
    session: app.composerSession,
    demo: app.demoMode,
    cache: app.messages,
    query: app.messageSearchQuery,
    starred: app.starredOnly,
    searchVisible: !document
      .getElementById('chat-search-bar')
      .classList.contains('hidden'),
    id: row.dataset.messageId,
    offset:
      row.getBoundingClientRect().top -
      row.parentElement.getBoundingClientRect().top,
  };
}

export function filters(app, query, starred, visible) {
  app.messageSearchQuery = query;
  app.starredOnly = starred;
  document.getElementById('chat-search-input').value = query;
  document
    .getElementById('chat-search-bar')
    .classList.toggle('hidden', !visible);
  app.updateStarredToggleUI();
}

// Prefer the closest original match. If all of those vanished, use the
// nearest timestamp among the new matches. Timestamps never identify a row.
export function returnResult(point, matches) {
  const ids = new Set(matches.map((m) => m.id));
  if (ids.has(point.id)) return point.id;
  for (let d = 1; d < point.ids.length; d++) {
    const next = point.ids[point.index + d];
    const previous = point.ids[point.index - d];
    if (ids.has(next)) return next;
    if (ids.has(previous)) return previous;
  }
  let nearest;
  for (const message of matches) {
    if (
      !nearest ||
      Math.abs(message.timestamp - point.time) <
        Math.abs(nearest.timestamp - point.time)
    )
      nearest = message;
  }
  return nearest?.id;
}

// Called during render, before scrolling, read sampling or preview loading.
// Keep even unusual message IDs out of selectors.
export function placeResult(list, target) {
  for (const row of list.querySelectorAll('.message[data-message-id]')) {
    if (row.dataset.messageId !== target.id) continue;
    const rect = row.getBoundingClientRect();
    const offset =
      target.offset ?? Math.max(8, (list.clientHeight - rect.height) / 2);
    list.scrollTop += rect.top - list.getBoundingClientRect().top - offset;
    if (target.offset !== undefined) {
      // A resized pane or an edited, much taller result can put the
      // original control outside the viewport at its old offset.
      const button = row.querySelector(
        target.quote
          ? '.quoted-message'
          : '[data-message-action="show-in-chat"]',
      );
      if (!button) return;
      const bounds = button.getBoundingClientRect();
      const clip = list.getBoundingClientRect();
      if (bounds.bottom <= clip.top || bounds.top >= clip.bottom)
        list.scrollTop +=
          bounds.top - clip.top - (list.clientHeight - bounds.height) / 2;
      button.focus({ preventScroll: true });
    }
    return;
  }
}

export const conversationContextMethods = {
  clearConversationContext({ returning = false } = {}) {
    this.clearQuote?.();
    if (!this.chatContext && !this.contextNotice) return;
    if (
      !returning &&
      this.chatContext &&
      this.conversationRetry?.kind === 'all'
    )
      this.clearHistoryRetry();
    this.chatContext = null;
    this.contextNotice = false;
    document.getElementById('chat-context').hidden = true;
    document.getElementById('chat-context-status').textContent = '';
    document
      .querySelector('#messages-list .context-match')
      ?.classList.remove('context-match');
  },

  showInChat(row) {
    const list = document.getElementById('messages-list');
    if (
      !row ||
      row.parentElement !== list ||
      this.authExpired ||
      !this.currentContactId ||
      !(this.messageSearchQuery?.trim() || this.starredOnly)
    )
      return;
    const matches = this.getVisibleMessagesForCurrentConversation();
    const id = row.dataset.messageId;
    const index = matches.findIndex((message) => message.id === id);
    if (index < 0) return;

    this.clearConversationContext();
    this.chatContext = {
      ...conversationPoint(this, row),
      index,
      time: matches[index].timestamp,
      ids: matches.map((message) => message.id),
    };
    filters(this, '', false, false);
    const back = document.getElementById('back-to-results');
    back.hidden = false;
    document.getElementById('chat-context-dismiss').textContent =
      'Stay in chat';
    document.getElementById('chat-context').hidden = false;
    // Leave any full history request running. Its normal completion will
    // merge the remaining pages into whichever view is then on screen.
    this.renderMessages(
      this.getVisibleMessagesForCurrentConversation(),
      undefined,
      { id },
    );
    back.focus({ preventScroll: true });
  },

  backToResults() {
    const point = this.chatContext;
    const returning =
      sameConversation(this, point) &&
      !this.messageSearchQuery &&
      !this.starredOnly;
    this.clearConversationContext({ returning });
    if (!returning) return;
    filters(this, point.query, point.starred, point.searchVisible);
    const matches = this.getVisibleMessagesForCurrentConversation();
    const id = returnResult(point, matches);
    if (id !== point.id) {
      this.contextNotice = true;
      document.getElementById('back-to-results').hidden = true;
      document.getElementById('chat-context-dismiss').textContent = 'Dismiss';
      document.getElementById('chat-context').hidden = false;
      document.getElementById('chat-context-status').textContent = id
        ? 'That result is gone. Showing the closest match.'
        : 'That message is no longer in the results.';
    }
    this.renderMessages(matches, undefined, { id, offset: point.offset });
    if (!id)
      document.getElementById('messages-list').focus({ preventScroll: true });
  },
};
