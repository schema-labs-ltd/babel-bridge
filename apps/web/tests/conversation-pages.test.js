import test from 'node:test';
import assert from 'node:assert/strict';
import { conversationMethods } from '../public/app/conversation.js';
import { liveMessagesMethods } from '../public/app/live-messages.js';
import { conversationToolsMethods } from '../public/app/conversation-tools.js';

function item(
  id,
  timestamp,
  contactId = 'one',
  content = { type: 'text', body: id },
) {
  return { id, contactId, timestamp, content };
}
function fixture(t) {
  const calls = [],
    renders = [],
    prepended = [],
    indicators = [];
  const fields = new Map();
  const retries = [];
  function element(id) {
    if (!fields.has(id))
      fields.set(id, {
        innerHTML: '',
        value: '',
        classList: {
          add() {},
          remove() {},
          toggle() {},
          contains() {
            return false;
          },
        },
        focus() {},
        querySelector: () => null,
        prepend: (button) => retries.push(button),
      });
    return fields.get(id);
  }
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      getElementById: element,
      querySelector: () => null,
      createElement: () => ({
        remove() {},
        addEventListener(_, action) {
          this.click = action;
        },
      }),
    },
  });
  t.after(() =>
    previous
      ? Object.defineProperty(globalThis, 'document', previous)
      : delete globalThis.document,
  );
  const app = {
    ...liveMessagesMethods,
    ...conversationMethods,
    ...conversationToolsMethods,
    messages: new Map(),
    contacts: [],
    currentContactId: 'one',
    chatVisit: Symbol(),
    messagesHasMore: new Map(),
    fullyLoadedContacts: new Set(),
    conversationUsageCache: new Map(),
    starredMessages: {},
    initialMessageLimit: 2,
    messageCacheLimit: 4,
    conversationSettingsClient: { load: async () => {} },
    isMobile: () => false,
    getMessageSenderJid: () => '',
    getAuthHeaders: () => ({}),
    apiFetch(url, options) {
      const response = Promise.withResolvers();
      calls.push({
        url,
        options,
        resolve: (messages, hasMore = false) =>
          response.resolve(Response.json({ messages, hasMore })),
        fail: () => response.resolve(new Response('oops', { status: 500 })),
      });
      return response.promise;
    },
    renderMessages(rows) {
      renders.push([this.currentContactId, rows.map((x) => x.id)]);
    },
    prependMessages(rows) {
      prepended.push([this.currentContactId, rows.map((x) => x.id)]);
    },
    showLoadingIndicator() {
      const indicator = {
        removed: false,
        remove() {
          this.removed = true;
        },
      };
      indicators.push(indicator);
      return indicator;
    },
    hideLoadingIndicator() {
      indicators.at(-1)?.remove();
    },
    restoreDraftForCurrentContact() {
      element('message-input').value = 'draft ' + this.currentContactId;
    },
    showMessagesLoading() {},
    clearReply() {
      this.replyingTo = null;
    },
  };
  for (const name of [
    'closeCommandPalette',
    'updateConversationUsageDisplay',
    'scheduleConversationUsageFetch',
    'setupScrollHandler',
    'scheduleRenderContacts',
    'renderQuickReplies',
    'closeConversationMenu',
    'updateChatSearchUI',
    'updateConversationMenuUI',
    'updateStarredToggleUI',
    'updateChatHeaderNote',
    'updateWorkspaceUI',
    'renderComposerAssist',
    'updateSendButton',
    'updateMessageReactions',
  ])
    app[name] = () => {};
  return { app, element, calls, renders, prepended, indicators, retries };
}

test('selecting another chat switches the draft immediately and old selections cannot reset current work', async (t) => {
  const { app, element, calls, renders } = fixture(t);
  const input = element('message-input');
  input.value = 'previous draft';
  const first = app.selectContact('one');
  const second = app.selectContact('two');
  assert.equal(input.value, 'draft two');
  input.value = 'unsaved edit';
  element('chat-search-input').value = 'find';
  calls[1].resolve([item('B', 1, 'two')]);
  await second;
  calls[0].resolve([item('A', 1)]);
  await first;
  assert.equal(input.value, 'unsaved edit');
  assert.equal(element('chat-search-input').value, 'find');
  assert.deepEqual(renders, [['two', ['B']]]);
  assert.equal(app.messages.has('one'), false);
});

test('older pages from a previous chat cannot change visible messages or remove the next spinner', async (t) => {
  const { app, calls, indicators, prepended } = fixture(t);
  for (const chat of ['one', 'two']) {
    app.messages.set(chat, [item(chat, 5, chat)]);
    app.messagesHasMore.set(chat, true);
  }
  const old = app.loadOlderMessages('one');
  assert.equal(app.historyIndicator(), indicators[0]);
  app.topics = { selectedId: 'topic' };
  assert.equal(app.historyIndicator(), undefined);
  app.topics = null;
  await app.selectContact('two');
  assert.equal(indicators[0].removed, true);
  const next = app.loadOlderMessages('two');
  calls[0].resolve([item('A', 4)]);
  await old;
  assert.deepEqual(prepended, []);
  assert.equal(indicators[1].removed, false);
  calls[1].resolve([item('B', 3, 'two')]);
  await next;
  assert.deepEqual(prepended, [['two', ['B']]]);
  assert.equal(indicators[1].removed, true);
});

test('leaving and returning to the same chat never lets an old success or failure take ownership', async (t) => {
  const { app, calls, renders, retries } = fixture(t);
  const old = app.selectContact('one');
  const away = app.selectContact('two');
  const current = app.selectContact('one');
  assert.equal(calls[0].options.signal.aborted, true);
  assert.equal(calls[1].options.signal.aborted, true);
  assert.equal(calls[2].options.signal.aborted, false);
  calls[2].resolve([item('latest', 100)], true);
  await current;
  calls[0].resolve([item('stale', 1)]);
  await old;
  calls[1].fail();
  await away;
  assert.deepEqual(retries, []);
  assert.deepEqual(renders, [['one', ['latest']]]);
  assert.equal(app.messagesHasMore.get('one'), true);
  assert.equal(app.fullyLoadedContacts.has('one'), false);
  assert.equal(app.messages.get('one')[0].id, 'latest');
});

test('live arrivals, newer edits and reactions survive an older snapshot even when the target is still loading', async (t) => {
  const { app, calls } = fixture(t);
  const loading = app.loadMessages('one');
  app.messages.set('one', [
    item('edited', 11, 'one', { type: 'text', body: 'new', edited_at_ms: 42 }),
    item('new', 12),
  ]);
  app.handleReactionMessage({
    contactId: 'one',
    id: 'r',
    timestamp: 14,
    senderPhone: 'user',
    content: { type: 'reaction', target_message_id: 'before', emoji: '👍' },
  });
  calls[0].resolve([item('before', 10), item('edited', 11)]);
  await loading;
  const rows = app.messages.get('one');
  assert.deepEqual(
    rows.map((x) => x.id),
    ['before', 'edited', 'new'],
  );
  assert.equal(rows[1].content.body, 'new');
  assert.deepEqual(rows[0].reactions, { '👍': ['user'] });
});

test('concurrent searches share one request, and trimming a full conversation invalidates completeness', async (t) => {
  const { app, calls, renders } = fixture(t);
  const first = app.setChatSearchQuery('a');
  const second = app.setChatSearchQuery('ab');
  assert.equal(calls.length, 1);
  calls[0].resolve([item('ab', 1), item('a', 2), item('third', 3)]);
  await Promise.all([first, second]);
  assert.deepEqual(renders.at(-1), ['one', ['ab']]);
  assert.equal(app.fullyLoadedContacts.has('one'), true);
  await app.selectContact('one');
  assert.equal(app.fullyLoadedContacts.has('one'), false);
  assert.equal(app.messagesHasMore.get('one'), true);
  const again = app.setChatSearchQuery('ab');
  assert.equal(calls.length, 2);
  calls[1].resolve([item('ab', 1), item('a', 2), item('third', 3)]);
  await again;
  assert.deepEqual(renders.at(-1), ['one', ['ab']]);
});

const tick = () => new Promise((resolve) => setImmediate(resolve));
const hidden = (id) => item(id, 5, 'one', { type: 'protocol' });

test('initial and older pages advance through hidden rows, including tied timestamps and overlaps', async (t) => {
  const { app, calls, renders, prepended } = fixture(t);
  const recent = app.loadMessages('one');
  calls[0].resolve([hidden('z')], true);
  await tick();
  assert.match(calls[1].url, /before=5&beforeId=z/);
  calls[1].resolve([hidden('w'), item('y', 5)], true);
  await recent;
  assert.deepEqual(renders, [['one', ['y']]]);
  const older = app.loadOlderMessages('one');
  assert.match(calls[2].url, /before=5&beforeId=w/);
  calls[2].resolve([hidden('s'), hidden('t')], true);
  await tick();
  assert.match(calls[3].url, /before=5&beforeId=s/);
  calls[3].resolve([item('q', 5), item('q', 5), item('y', 5)]);
  await older;
  assert.deepEqual(prepended, [['one', ['q']]]);
  assert.deepEqual(
    app.messages.get('one').map((m) => m.id),
    ['q', 'y'],
  );
  assert.equal(app.fullyLoadedContacts.has('one'), true);
});

test('a stalled cursor shows a scoped retry, and a failure does not discard loaded messages', async (t) => {
  const { app, calls, retries, indicators } = fixture(t);
  app.messages.set('one', [item('q', 5)]);
  app.messagesHasMore.set('one', true);
  const older = app.loadOlderMessages('one');
  calls[0].resolve([hidden('s')], true);
  await older;
  assert.equal(calls.length, 1);
  assert.equal(indicators[0].removed, true);
  assert.equal(retries.length, 1);
  retries[0].click();
  calls[1].fail();
  await app.conversationLoad.done;
  assert.equal(retries.length, 2);
  assert.equal(app.messagesHasMore.get('one'), true);
  assert.deepEqual(
    app.messages.get('one').map((m) => m.id),
    ['q'],
  );
  const other = app.selectContact('two');
  retries[1].click();
  assert.equal(calls.length, 3);
  calls[2].resolve([item('two', 1, 'two')]);
  await other;
});

test('wrong chat rows are rejected before touching the cache or displaying messages', async (t) => {
  const { app, calls, renders, retries } = fixture(t);
  const loading = app.loadMessages('one');
  calls[0].resolve([item('A', 1), item('B', 1, 'two')]);
  await loading;
  assert.deepEqual(renders, []);
  assert.equal(app.messages.size, 0);
  assert.equal(app.messagesHasMore.size, 0);
  assert.equal(retries.length, 1);
  retries[0].click();
  calls[1].resolve([item('C', 1)]);
  await app.conversationLoad.done;
  assert.deepEqual(renders, [['one', ['C']]]);
});

test('an inactive live cache is not history, and background trimming forgets an obsolete cursor', async (t) => {
  const { app, calls } = fixture(t);
  app.messages.set('two', [item('live', 10, 'two')]);
  const opening = app.selectContact('two');
  assert.equal(calls.length, 1);
  calls[0].resolve([item('recent', 9, 'two')]);
  await opening;
  assert.deepEqual(
    app.messages.get('two').map((m) => m.id),
    ['recent', 'live'],
  );
  app.currentContactId = 'one';
  app.messages
    .get('two')
    .push(...[11, 12, 13, 14].map((n) => item(String(n), n, 'two')));
  app.trimCachedMessages('two', true);
  assert.equal(app.historyCursors.has('two'), false);
  assert.equal(app.fullyLoadedContacts.has('two'), false);
  await app.selectContact('two');
  const older = app.loadOlderMessages('two');
  assert.match(calls[1].url, /before=13&beforeId=13/);
  calls[1].resolve([item('12', 12, 'two')]);
  await older;
  assert.deepEqual(
    app.messages.get('two').map((m) => m.id),
    ['12', '13', '14'],
  );
});

test('cleared sessions and demo replacements cannot be repopulated by a delayed request', async (t) => {
  const { app, calls, renders, retries } = fixture(t);
  const expired = app.loadMessages('one');
  app.authExpired = true;
  calls[0].resolve([item('old', 1)]);
  await expired;
  app.authExpired = false;
  const demo = app.loadMessages('one');
  app.messages = new Map();
  calls[1].resolve([item('real', 2)]);
  await demo;
  const logout = app.loadMessages('one');
  app.cancelConversationLoad();
  app.messages.clear();
  calls[2].fail();
  await logout;
  assert.equal(app.messages.size, 0);
  assert.deepEqual(renders, []);
  assert.deepEqual(retries, []);
  assert.equal(app.messagesHasMore.size, 0);
});

test('a stale snapshot cannot undo a manual translation or a newer reaction removal', async (t) => {
  const { app, calls } = fixture(t);
  const latest = item('A', 1);
  latest.reactionStates = { member: { id: 'r2', timestamp: 3, emoji: '' } };
  app.messages.set('one', [latest]);
  const request = app.loadMessages('one');
  latest.translatedText = 'translated';
  const stale = item('A', 1);
  stale.reactionStates = {
    member: { id: 'r', timestamp: 2, emoji: '👍' },
    another: { id: 'r3', timestamp: 4, emoji: '👍' },
  };
  stale.reactions = { '👍': ['member', 'another'] };
  calls[0].resolve([stale]);
  await request;
  const result = app.messages.get('one')[0];
  assert.equal(result.translatedText, 'translated');
  assert.deepEqual(result.reactions, { '👍': ['another'] });
  assert.equal(result.reactionStates.member.emoji, '');
});

test('clearing a pending full search restores a recent page and ignores a late full result', async (t) => {
  const { app, calls, renders } = fixture(t);
  const old = app.setChatSearchQuery('first');
  const recent = app.clearChatSearch();
  assert.equal(calls[0].options.signal.aborted, true);
  assert.match(calls[1].url, /limit=2/);
  calls[1].resolve([item('now', 10)], true);
  await recent;
  calls[0].resolve([item('first', 1)]);
  await old;
  assert.deepEqual(renders, [['one', ['now']]]);
  assert.equal(app.fullyLoadedContacts.has('one'), false);
});

test('ordinary history never prepends to the active topic or fetches the full chat for a topic filter', async (t) => {
  const { app, calls, renders, prepended } = fixture(t);
  app.messages.set('one', [item('last', 5)]);
  app.messagesHasMore.set('one', true);
  const old = app.loadOlderMessages('one');
  let topicPages = 0;
  app.topics = {
    selectedId: 'topic',
    messages: [item('topic-message', 3)],
    loadOlder() {
      topicPages++;
    },
  };
  calls[0].resolve([item('normal', 4)]);
  await old;
  assert.deepEqual(prepended, []);
  assert.deepEqual(renders, []);
  await app.loadOlderMessages('one');
  assert.equal(topicPages, 1);
  await app.setChatSearchQuery('topic');
  assert.equal(calls.length, 1);
  assert.deepEqual(renders, [['one', ['topic-message']]]);
});

test('a full search retains live arrivals from just before the request too', async (t) => {
  const { app, calls, renders } = fixture(t);
  app.messages.set('one', [item('A', 1), item('live', 2)]);
  app.messagesHasMore.set('one', true);
  const loaded = app.setChatSearchQuery('live');
  calls[0].resolve([item('A', 1)]);
  await loaded;
  assert.deepEqual(renders.at(-1), ['one', ['live']]);
  assert.equal(app.fullyLoadedContacts.has('one'), true);
});

test('overlaps refresh an already displayed edit and merge reaction clocks independently', async (t) => {
  const { app, calls, renders } = fixture(t);
  const latest = item('edit', 8);
  latest.reactionStates = { member: { id: 'r', timestamp: 8, emoji: '👍' } };
  latest.reactions = { '👍': ['member'] };
  const local = item('local', 9, 'one', {
    type: 'text',
    body: 'live edit',
    edited_at_ms: 43,
  });
  app.messages.set('one', [latest, local, item('latest', 10)]);
  app.historyCursors = new Map([['one', { id: 'latest', timestamp: 10 }]]);
  app.messagesHasMore.set('one', true);
  const loaded = app.loadOlderMessages('one');
  const edit = item('edit', 8, 'one', {
    type: 'text',
    body: 'page edit',
    edited_at_ms: 42,
  });
  edit.reactionStates = { member: { id: 'remove', timestamp: 10, emoji: '' } };
  const remote = item('local', 9);
  remote.reactionStates = { other: { id: 'add', timestamp: 10, emoji: '👍' } };
  calls[0].resolve([item('early', 1), edit, remote]);
  await loaded;
  const rows = app.messages.get('one');
  assert.equal(rows[1].content.body, 'page edit');
  assert.equal(rows[1].reactionStates.member.emoji, '');
  assert.equal(rows[2].content.body, 'live edit');
  assert.deepEqual(rows[2].reactions, { '👍': ['other'] });
  assert.deepEqual(renders.at(-1), [
    'one',
    ['early', 'edit', 'local', 'latest'],
  ]);
});

test('changing a pending search to the recent page carries over orphaned live reactions', async (t) => {
  const { app, calls } = fixture(t);
  const search = app.setChatSearchQuery('a');
  app.handleReactionMessage({
    contactId: 'one',
    id: 'r',
    timestamp: 4,
    senderPhone: 'user',
    content: { type: 'reaction', target_message_id: 'A', emoji: '👍' },
  });
  const loading = app.clearChatSearch();
  calls[1].resolve([item('A', 1)]);
  await loading;
  calls[0].resolve([]);
  await search;
  assert.deepEqual(app.messages.get('one')[0].reactions, { '👍': ['user'] });
});

test('a failed full search only displays cached matches alongside retry', async (t) => {
  const { app, calls, renders, retries } = fixture(t);
  app.messages.set('one', [item('red', 1), item('blue', 2)]);
  app.messagesHasMore.set('one', true);
  app.refreshCurrentConversationView();
  const search = app.setChatSearchQuery('red');
  calls[0].fail();
  await search;
  assert.equal(retries.length, 1);
  assert.deepEqual(renders.at(-1), ['one', ['red']]);
  const stars = app.toggleStarredOnly();
  calls[1].fail();
  await stars;
  assert.deepEqual(renders.at(-1), ['one', []]);
});

test('a failed search owns its retry until the filter or visit changes', async (t) => {
  const { app, calls, retries } = fixture(t);
  app.messages.set('one', [item('red', 1)]);
  app.messagesHasMore.set('one', true);
  const search = app.setChatSearchQuery('red');
  calls[0].fail();
  await search;
  await app.loadOlderMessages('one');
  assert.equal(calls.length, 1);
  assert.equal(app.historyRetryButton(), retries[0]);
  await app.clearChatSearch();
  retries[0].click();
  assert.equal(calls.length, 1);
  assert.equal(app.historyRetryButton(), undefined);
  const second = app.setChatSearchQuery('red');
  calls[1].fail();
  await second;
  app.composerSession = Symbol();
  retries[1].click();
  assert.equal(calls.length, 2);
  assert.equal(app.historyRetryButton(), undefined);
});

test('a reconnect in context also reloads the full search', async (t) => {
  const { app, calls, retries } = fixture(t);
  app.chatContext = { query: 'red' };
  const load = app.loadMessages('one');
  calls[0].fail();
  await load;
  assert.match(calls[0].url, /limit=0/);
  retries[0].click();
  assert.match(calls[1].url, /limit=0/);
  calls[1].resolve([item('red', 1)]);
  await app.conversationLoad.done;
  assert.equal(app.historyRetryButton(), undefined);
});

for (const filter of ['search', 'stars']) {
  test(`clearing ${filter} after the first request fails restores recent history`, async (t) => {
    const { app, calls, renders, retries } = fixture(t);
    const first = app.selectContact('one');
    const filtered =
      filter === 'stars'
        ? app.toggleStarredOnly()
        : app.setChatSearchQuery('a');
    assert.equal(calls[0].options.signal.aborted, true);
    calls[1].fail();
    await filtered;
    assert.equal(retries.length, 1);
    assert.equal(app.conversationLoad, null);
    const recent =
      filter === 'stars' ? app.toggleStarredOnly() : app.clearChatSearch();
    assert.equal(calls.length, 3);
    assert.match(calls[2].url, /limit=2/);
    const duplicate = app.clearChatSearch();
    assert.equal(calls.length, 3);
    calls[2].resolve([item('current', 10)], true);
    await Promise.all([recent, duplicate]);
    calls[0].resolve([item('old', 1)]);
    await first;
    assert.deepEqual(renders.at(-1), ['one', ['current']]);
    assert.equal(app.messagesHasMore.get('one'), true);
  });
}
