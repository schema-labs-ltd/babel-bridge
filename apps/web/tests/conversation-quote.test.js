import test from 'node:test';
import assert from 'node:assert/strict';
import { quoteMethods, quotedId } from '../public/app/conversation-quote.js';
import { conversationPageMethods } from '../public/app/conversation-pages.js';

test('quotes use exact IDs, including stored IDs, without guessing from excerpts', () => {
  const id = 'punctuation +"] /&';
  for (const context of [{ messageId: id }, { message_id: id }]) {
    assert.equal(quotedId({ replyContext: context }), id);
    assert.equal(quotedId({ content: { reply_context: context } }), id);
  }
  for (const messageId of [undefined, null, ' ', 4, {}, 'self']) {
    assert.equal(
      quotedId({ id: 'self', replyContext: { messageId, text: id } }),
      null,
    );
  }
});

function setup() {
  const messages = new Map([['chat', [{ id: 'reply', timestamp: 5 }]]]);
  const point = {
    cache: messages,
    visit: Symbol(),
    session: Symbol(),
    contact: 'chat',
    topic: null,
    demo: false,
    query: 'query',
    starred: true,
    target: 'original',
    controller: new AbortController(),
  };
  const response = Promise.withResolvers();
  const app = {
    ...conversationPageMethods,
    ...quoteMethods,
    messages,
    currentContactId: point.contact,
    topics: { selectedId: null },
    chatVisit: point.visit,
    composerSession: point.session,
    demoMode: false,
    messageSearchQuery: point.query,
    starredOnly: point.starred,
    quotePoint: point,
    messagesHasMore: new Map([['chat', true]]),
    apiFetch() {
      return response.promise;
    },
    normalizeLoadedMessages() {
      assert.fail('a stale page must not change the cache');
    },
  };
  return { app, point, response };
}

test('a delayed quote page cannot cross filters, new actions or account changes', async () => {
  for (const change of [
    { quotePoint: null },
    { quotePoint: {} },
    { currentContactId: 'other' },
    { chatVisit: Symbol() },
    { topics: { selectedId: 'topic' } },
    { messageSearchQuery: 'another' },
    { starredOnly: false },
    { messages: new Map() },
    { authExpired: true },
    { demoMode: true },
    { composerSession: Symbol() },
  ]) {
    const { app, point, response } = setup();
    const request = app.loadOlderMessages('chat', point);
    Object.assign(app, change);
    response.resolve(
      Response.json({
        messages: [{ id: 'original', contactId: 'chat', timestamp: 4 }],
        hasMore: false,
      }),
    );
    assert.equal(await request, undefined);
    assert.equal(app.historyCursors, undefined);
    assert.equal(app.messagesHasMore.get('chat'), true);
    assert.equal(app.conversationLoad, null);
  }
});

test('a quote request leaves a failed search retry intact and shares the current loader', async () => {
  const { app, point, response } = setup();
  const button = {
    remove() {
      assert.fail('unrelated retry removed');
    },
  };
  app.conversationRetry = {
    button,
    kind: 'all',
    contactId: 'chat',
    cache: point.cache,
    visit: point.visit,
    session: point.session,
  };
  const request = app.loadOlderMessages('chat', point);
  assert.equal(app.loadOlderMessages('chat', point), request);
  response.resolve(new Response('', { status: 500 }));
  assert.equal(await request, 'retry');
  assert.equal(app.historyRetryButton(), button);
  app.messageSearchQuery = '';
  app.starredOnly = false;
  point.state = 'found';
  assert.equal(app.historyRetryButton(), button);
});
