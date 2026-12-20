// The source and target are exact IDs in one conversation visit. The cache
// remains authoritative while paging, receiving edits and returning.
import {
  conversationPoint,
  filters,
  sameConversation,
} from './conversation-context.js?v=20261220-quote';

export function quotedId(message) {
  const context = message?.replyContext ?? message?.content?.reply_context;
  const id = context?.messageId ?? context?.message_id;
  return typeof id === 'string' && id.trim() && id !== message.id ? id : null;
}

function cached(app, point, id) {
  const rows = point.topic
    ? app.topics.messages
    : app.messages.get(point.contact);
  return rows?.find(
    (m) => m.id === id && (m.contactId ?? m.contact_id) === point.contact,
  );
}

function available(app, message) {
  if (
    message &&
    app.isDisplayableMessage(message) &&
    !['revoked', 'deleted'].includes(app.getMessageContentType(message))
  )
    return message;
}

function sourceMatches(app, point) {
  return (
    quotedId(available(app, cached(app, point, point.id))) === point.target
  );
}

function status(point, state, text, action) {
  point.state = state;
  document.getElementById('quote-context').hidden = false;
  document.getElementById('quote-status').textContent = text;
  const button = document.getElementById('quote-action');
  const stop = document.getElementById('quote-stop');
  const active = document.activeElement;
  const focused =
    active === button || active === stop || active?.matches('.quoted-message');
  button.hidden = !action;
  button.textContent = action || '';
  stop.textContent =
    state === 'missing' ? 'Dismiss' : state === 'found' ? 'Stay here' : 'Stop';
  if (focused) (action ? button : stop).focus({ preventScroll: true });
}

function hasMore(app, point) {
  return (
    !app.demoMode &&
    (point.topic ? app.topics.hasMore : app.messagesHasMore.get(point.contact))
  );
}

function reveal(app, point) {
  const list = document.getElementById('messages-list');
  const active = document.activeElement;
  const focusBack =
    active === document.body ||
    list.contains(active) ||
    document.getElementById('quote-context').contains(active);
  filters(app, '', false, false);
  status(point, 'found', 'Original message', 'Back to reply');
  app.renderMessages(
    app.getVisibleMessagesForCurrentConversation(),
    undefined,
    { id: point.target },
  );
  app.quoteScrollTop = list.scrollTop;
  if (focusBack)
    document.getElementById('quote-action').focus({ preventScroll: true });
}

async function look(app, point) {
  if (!point.target)
    return status(point, 'missing', 'This quote has no valid message ID.');
  if (!sourceMatches(app, point))
    return status(
      point,
      'missing',
      'This reply has changed or is unavailable.',
    );
  let target = cached(app, point, point.target);
  if (available(app, target)) return reveal(app, point);

  let result;
  // Join an existing search or scroll instead of cancelling it. Only an
  // explicit Continue can spend another page, including after hidden rows.
  const pending = !point.topic && app.conversationLoad;
  if (!target && (pending || hasMore(app, point))) {
    status(point, 'looking', 'Looking for the original message…');
    result = await (pending
      ? pending.done
      : app.loadOlderMessages(point.contact, point));
    if (!app.isCurrentQuote(point)) return;
    if (!sourceMatches(app, point))
      return status(
        point,
        'missing',
        'This reply has changed or is unavailable.',
      );
    target = cached(app, point, point.target);
    if (available(app, target)) return reveal(app, point);
    if (result === 'retry' || (pending && app.conversationRetry))
      return status(
        point,
        'retry',
        'Couldn’t load older messages.',
        'Try again',
      );
    if (!target && result !== 'unavailable' && hasMore(app, point))
      return status(point, 'more', 'Not found yet.', 'Continue looking');
  }
  status(
    point,
    'missing',
    point.topic
      ? 'Original unavailable in this topic.'
      : 'Original message unavailable in this chat.',
  );
}

export const quoteMethods = {
  isCurrentQuote(point) {
    return (
      this.quotePoint === point &&
      sameConversation(this, point) &&
      this.messageSearchQuery ===
        (point.state === 'found' ? '' : point.query) &&
      this.starredOnly === (point.state === 'found' ? false : point.starred)
    );
  },

  clearQuote() {
    const point = this.quotePoint;
    if (!point) return;
    this.quotePoint = null;
    point.controller.abort();
    if (this.conversationLoad?.quote === point) this.conversationLoad = null;
    this.updateEarlierButton?.();
    document.getElementById('quote-context').hidden = true;
    document.getElementById('quote-status').textContent = '';
    document
      .querySelector('#messages-list .quote-match')
      ?.classList.remove('quote-match');
  },

  dismissQuote() {
    const point = this.quotePoint;
    this.clearQuote();
    const list = document.getElementById('messages-list');
    if (point && point.state !== 'found') {
      for (const button of list.querySelectorAll('.quoted-message')) {
        if (button.closest('.message').dataset.messageId === point.id) {
          button.focus({ preventScroll: true });
          return;
        }
      }
    }
    list.focus({ preventScroll: true });
  },

  followQuote(row) {
    const list = document.getElementById('messages-list');
    if (
      !row ||
      row.parentElement !== list ||
      !this.currentContactId ||
      this.authExpired
    )
      return;
    const id = row.dataset.messageId;
    if (this.quotePoint?.id === id && this.quotePoint.state === 'looking')
      return;
    this.clearQuote();
    const point = {
      ...conversationPoint(this, row),
      controller: new AbortController(),
    };
    point.target = quotedId(available(this, cached(this, point, id)));
    this.quotePoint = point;
    row.querySelector('.quoted-message').focus({ preventScroll: true });
    return look(this, point);
  },

  resumeQuote() {
    const point = this.quotePoint;
    if (!point || !this.isCurrentQuote(point)) return this.clearQuote();
    if (point.state === 'more' || point.state === 'retry')
      return look(this, point);
    if (point.state !== 'found') return;

    filters(this, point.query, point.starred, point.searchVisible);
    const messages = this.getVisibleMessagesForCurrentConversation();
    const present =
      sourceMatches(this, point) && messages.some((m) => m.id === point.id);
    if (present) this.clearQuote();
    else status(point, 'missing', 'The reply is no longer available here.');
    const list = document.getElementById('messages-list');
    this.renderMessages(messages, undefined, {
      id: present ? point.id : null,
      offset: point.offset,
      quote: true,
    });
    this.quoteScrollTop = list.scrollTop;
    if (!present) list.focus({ preventScroll: true });
  },
};
