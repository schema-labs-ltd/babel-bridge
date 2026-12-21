import test from 'node:test';
import assert from 'node:assert/strict';
import {
  conversationContextMethods,
  returnResult,
} from '../public/app/conversation-context.js';

test('the return target is the original ID, then its nearest surviving neighbour', () => {
  const point = {
    ids: ['a', 'b', 'c', 'd', 'e'],
    id: 'c',
    index: 2,
    time: 100,
  };
  const rows = (ids) => ids.map((id) => ({ id, timestamp: 100 }));
  assert.equal(returnResult(point, rows(['new', 'b', 'c', 'd'])), 'c');
  assert.equal(returnResult(point, rows(['new', 'b', 'e'])), 'b');
  assert.equal(returnResult(point, rows(['a', 'b', 'd'])), 'd');
  assert.equal(
    returnResult(point, [
      { id: 'early', timestamp: 20 },
      { id: 'near', timestamp: 102 },
    ]),
    'near',
  );
  assert.equal(returnResult(point, []), undefined);
});

test('a return cannot cross visits, topics, session changes or a new filter', () => {
  const point = {
    contact: 'chat',
    visit: Symbol(),
    topic: 'one',
    session: Symbol(),
    demo: false,
    cache: new Map(),
    query: 'previous',
    starred: true,
  };
  const current = {
    currentContactId: point.contact,
    chatVisit: point.visit,
    topics: { selectedId: point.topic },
    composerSession: point.session,
    demoMode: point.demo,
    messages: point.cache,
    messageSearchQuery: '',
    starredOnly: false,
    chatContext: point,
    clearConversationContext() {
      this.chatContext = null;
    },
    backToResults: conversationContextMethods.backToResults,
    renderMessages() {
      assert.fail('stale results must not be rendered');
    },
  };
  for (const change of [
    { currentContactId: 'another' },
    { chatVisit: Symbol() },
    { topics: { selectedId: null } },
    { composerSession: Symbol() },
    { demoMode: true },
    { messages: new Map() },
    { authExpired: true },
    { messageSearchQuery: 'new search' },
    { starredOnly: true },
  ]) {
    const app = { ...current, ...change };
    app.backToResults();
    assert.equal(app.chatContext, null);
    assert.equal(app.messageSearchQuery, change.messageSearchQuery ?? '');
    assert.equal(app.starredOnly, change.starredOnly ?? false);
  }
});
