import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canSearch,
  checkContext,
  checkPage,
  contextTarget,
  splitMatch,
  readSaved,
} from '../public/app/saved-search-data.js';
import { sessionMethods } from '../public/app/session.js';

const hit = {
  messageId: 'id ] <&"',
  contactId: 'Family',
  timestamp: 1000,
  editedAtMs: 2345,
  source: 'translation',
  excerpt: '🌲 literal [?] <text>',
};
const page = { matches: [hit], nextCursor: null };
const target = contextTarget(hit, 'literal');
const line = {
  messageId: hit.messageId,
  timestamp: 1000,
  editedAtMs: 2345,
  kind: 'text',
  isFromMe: true,
  originalText: 'texto',
  translatedText: 'text',
};
const view = {
  messageId: hit.messageId,
  contactId: hit.contactId,
  earlierIncomplete: true,
  laterIncomplete: false,
  messages: [line],
};

test('saved pages require usable distinct hits and an advancing cursor, including empty boundaries', () => {
  const cursor = { timestamp: 2000, boundary: '' };
  checkPage(page, cursor, new Set());
  checkPage({ matches: [], nextCursor: cursor }, null, new Set());
  for (const bad of [
    undefined,
    { matches: [] },
    { ...page, nextCursor: {} },
    { ...page, nextCursor: cursor },
    { ...page, matches: [hit, hit] },
    ...[
      { source: 'raw' },
      { excerpt: 7 },
      { messageId: '' },
      { timestamp: 1.5 },
      { contactId: null },
    ].map((fields) => ({ ...page, matches: [{ ...hit, ...fields }] })),
  ])
    assert.throws(() => checkPage(bad, cursor, new Set()));
  assert.throws(() => checkPage(page, null, new Set([hit.messageId])));
});

test('only the exact current target can open and no excerpt or source goes into the request', () => {
  assert.deepEqual(target, {
    contactId: 'Family',
    messageId: hit.messageId,
    timestamp: 1000,
    editedAtMs: 2345,
    query: 'literal',
  });
  checkContext(view, target);
  for (const bad of [
    { contactId: 'another' },
    { messageId: 'another' },
    { messages: [] },
    { messages: [line, line] },
    { earlierIncomplete: 1 },
    { messages: [line, { ...line, messageId: 'earlier', timestamp: 5 }] },
    ...[
      { kind: 'reaction' },
      { timestamp: 20 },
      { editedAtMs: null },
      { messageId: 'new' },
      { originalText: {} },
      { isFromMe: 'false' },
    ].map((fields) => ({ messages: [{ ...line, ...fields }] })),
  ])
    assert.throws(() => checkContext({ ...view, ...bad }, target));
});

function setup() {
  let expired = 0;
  const app = {
    ...sessionMethods,
    authToken: 'demo',
    avatarSession: new AbortController(),
    avatarContactsReady: true,
    chatVisit: Symbol(),
    showPasswordOverlay() {
      expired++;
      this.avatarSession.abort();
    },
  };
  const operation = new AbortController();
  const load = () =>
    readSaved(app, operation.signal, '/api/message-context', target);
  return { app, operation, load, expired: () => expired };
}

test('a closed lookup cannot sign out a new session, while a current 401 expires it', async () => {
  for (const closed of [true, false]) {
    const { app, operation, load, expired } = setup();
    const response = Promise.withResolvers();
    app.reliableFetch = (url, options) => {
      assert.equal(url, '/api/message-context');
      assert.equal(options.method, 'POST');
      assert.deepEqual(JSON.parse(options.body), target);
      assert.equal(options.signal, operation.signal);
      return response.promise;
    };
    app.avatarSession.signal.addEventListener('abort', () => operation.abort());
    const waiting = load();
    if (closed) {
      app.avatarSession.abort();
      app.avatarSession = new AbortController();
    }
    response.resolve({ status: 401 });
    assert.equal(await waiting, undefined);
    assert.equal(expired(), closed ? 0 : 1);
  }
});

test('late saved-message bodies are discarded after cancellation, a switch or an account change', async () => {
  for (const change of [
    ({ operation }) => operation.abort(),
    ({ app }) => app.avatarSession.abort(),
    ({ app }) => (app.avatarSession = new AbortController()),
    ({ app }) => (app.avatarContactsReady = false),
    ({ app }) => (app.chatVisit = Symbol()),
    ({ app }) => (app.demoMode = true),
    ({ app }) => (app.authExpired = true),
  ]) {
    const state = setup();
    const body = Promise.withResolvers(),
      started = Promise.withResolvers();
    state.app.reliableFetch = async () => ({
      status: 200,
      json: () => {
        started.resolve();
        return body.promise;
      },
    });
    const waiting = state.load();
    await started.promise;
    change(state);
    body.resolve(view);
    assert.equal(await waiting, undefined);
  }
});

test('no request until the account contacts are installed; a missing message differs from a transient error', async () => {
  const { app, load } = setup();
  app.avatarContactsReady = false;
  app.reliableFetch = () => assert.fail('request before contact install');
  assert.equal(canSearch(app, app.avatarSession), false);
  assert.equal(await load(), undefined);
  app.avatarContactsReady = true;
  app.reliableFetch = async () => ({ status: 404 });
  assert.equal(await load(), null);
  app.reliableFetch = async () => ({ status: 503 });
  await assert.rejects(load(), /Search unavailable/);
});

test('saved matches retain the original spelling and character offsets', () => {
  for (const [text, query, parts] of [
    ['İ🌿 HÉLLO hello', 'héllo', ['İ🌿 ', 'HÉLLO', ' hello']],
    ['…κόσμος…', 'ΚΌΣΜΟΣ', ['…', 'κόσμος', '…']],
    ['aa a', 'a', ['', 'a', 'a a']],
    ['a\nb', '\n', ['a', '\n', 'b']],
    ['before <img> after', '<IMG>', ['before ', '<img>', ' after']],
  ]) {
    assert.deepEqual(splitMatch(text, query), parts);
    assert.equal(parts.join(''), text);
  }
  const symbols = '.*+?^${}()|[]\\🌲';
  assert.deepEqual(splitMatch(symbols, symbols), ['', symbols, '']);
  assert.equal(splitMatch('no match', '.*'), null);
  assert.equal(splitMatch('text', ''), null);
});
