import test from 'node:test';
import assert from 'node:assert/strict';
import { sessionMethods } from '../public/app/session.js';

function session(t, authToken) {
  const elements = new Map();
  const getElementById = (id) => {
    if (!elements.has(id)) {
      elements.set(
        id,
        Object.assign(new EventTarget(), {
          classList: { add() {}, remove() {} },
          focus() {},
          select() {},
        }),
      );
    }
    return elements.get(id);
  };
  const stored = new Map();
  if (authToken) stored.set('wa_auth_token', authToken);
  const document = { getElementById };
  const localStorage = {
    setItem: (key, value) => stored.set(key, value),
    removeItem: (key) => stored.delete(key),
  };
  for (const [key, value] of Object.entries({ document, localStorage })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else delete globalThis[key];
    });
  }
  const form = getElementById('password-form');
  const input = getElementById('password-input');
  const send = getElementById('send-button');
  const counters = { sockets: 0, sends: 0, auth: 0 };
  const app = {
    ...sessionMethods,
    authToken,
    checkAuth: async () => true,
    reliableFetch: async () => new Response(null, { status: 200 }),
    bindEvents() {
      send.addEventListener('click', () => counters.sends++);
    },
    connectWebSocket: () => counters.sockets++,
    updateInputPlaceholder() {},
    setupVisualViewport() {},
    updateNotificationPrompt() {},
    setupNotificationPermissionRequest() {},
    renderQuickReplies() {},
    updateConversationMenuUI() {},
    updateStarredToggleUI() {},
    updateChatSearchUI() {},
    syncInboxControls() {},
    syncAppearanceControls() {},
    updateWorkspaceUI() {},
    renderVisitorDashboard() {},
  };
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    counters.auth++;
    if (url !== '/api/auth' || JSON.parse(body).password !== 'accepted') {
      return Response.json(
        { success: false, error: 'Try again' },
        { status: 401 },
      );
    }
    return Response.json({ success: true, token: `session-${counters.auth}` });
  });
  const login = t.mock.method(app, 'handleLogin');
  const submit = async (password) => {
    input.value = password;
    const event = new Event('submit', { cancelable: true });
    form.dispatchEvent(event);
    assert.ok(event.defaultPrevented);
    await login.mock.calls.at(-1).result;
  };
  return { app, counters, submit, send, stored, getElementById };
}

for (const token of [null, 'restored']) {
  test(`${token ?? 'fresh'} session signs in repeatedly without duplicating a send`, async (t) => {
    const { app, counters, submit, send, stored, getElementById } = session(
      t,
      token,
    );
    await app.init();
    if (!token) await submit('accepted');
    assert.equal(counters.sockets, 1);
    const draft = getElementById('message-input');
    draft.value = 'unfinished';
    for (let cycle = 0; cycle < 2; cycle++) {
      app.reliableFetch = async () => new Response(null, { status: 401 });
      await app.apiFetch('/api/status');
      assert.equal(app.authExpired, true);
      await submit('rejected');
      assert.equal(getElementById('password-error').textContent, 'Try again');
      assert.equal(getElementById('password-submit').disabled, false);
      assert.equal(app.authExpired, true);
      await submit('accepted');
      assert.equal(app.authExpired, false);
      assert.equal(getElementById('password-input').value, '');
      assert.equal(stored.get('wa_auth_token'), app.authToken);
    }
    assert.equal(draft.value, 'unfinished');
    send.dispatchEvent(new Event('click'));
    assert.deepEqual(counters, { sockets: 3, sends: 1, auth: token ? 4 : 5 });
  });
}

test('an invalid stored token is removed and the first submit signs in', async (t) => {
  const { app, stored, submit, counters } = session(t, 'expired');
  app.reliableFetch = async () => new Response(null, { status: 401 });
  await app.init();
  assert.equal(stored.has('wa_auth_token'), false);
  assert.equal(counters.sockets, 0);
  await submit('accepted');
  assert.equal(counters.sockets, 1);
  assert.equal(counters.auth, 1);
});

test('a late 401 for the old token leaves the new session alone', async (t) => {
  const { app, submit } = session(t, 'expired');
  const delayed = Promise.withResolvers();
  app.reliableFetch = () => delayed.promise;
  const request = app.apiFetch('/api/status');
  app.bindPasswordEvents();
  await submit('accepted');
  delayed.resolve(new Response(null, { status: 401 }));
  assert.equal((await request).status, 401);
  assert.equal(app.authExpired, false);
});

test('read tracking stays paused until a valid sign-in', async (t) => {
  const { app, submit } = session(t, 'expired');
  const pauses = [];
  app.viewedMessageTracker = {
    setPaused(value) {
      pauses.push(value);
    },
  };
  await app.init();
  app.reliableFetch = async () => new Response(null, { status: 401 });
  await app.apiFetch('/api/status');
  await submit('rejected');
  assert.deepEqual(pauses, [false, true]);
  await submit('accepted');
  assert.deepEqual(pauses, [false, true, false]);
});
