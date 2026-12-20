import test from 'node:test';
import assert from 'node:assert/strict';
import { connectionMethods } from '../public/app/connection.js';
import { contactsMethods } from '../public/app/contacts.js';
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
  for (const [key, value] of Object.entries({
    document,
    localStorage,
    confirm: () => true,
  })) {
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
    startViewedMessageTracking: contactsMethods.startViewedMessageTracking,
    loadStoredJson: (key) => JSON.parse(stored.get(key) || '{}'),
    markViewedMessages: contactsMethods.markViewedMessages,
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
  t.mock.method(globalThis, 'setInterval', () => ({}));
  t.mock.method(globalThis, 'clearInterval', () => {});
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

for (const password of [true, false]) {
  test(`relinking ${password ? 'after signing back in' : 'without a password'} restores one fresh read tracker`, async (t) => {
    const { app, submit, send, counters, stored } = session(
      t,
      password ? 'valid' : null,
    );
    const key = 'wa_pending_viewed_messages_v1';
    stored.set(key, JSON.stringify({ old: ['one'], another: ['two'] }));
    const delayed = Promise.withResolvers();
    const reads = [];
    Object.assign(app, {
      checkAuth: async () => password,
      reliableFetch: async (url) => {
        if (url.endsWith('/read')) {
          reads.push(url);
          if (reads.length === 1) return delayed.promise;
        }
        return Response.json({ success: true });
      },
      messages: new Map(),
      avatarCache: new Map(),
      showConnecting() {},
      loadContacts() {},
      fetchGlobalUsage() {},
    });
    await app.init();
    const old = app.viewedMessageTracker;
    assert.ok(old);
    const flush = old.flush();
    await connectionMethods.handleLogout.call(app);
    assert.equal(stored.has(key), false);
    if (password) {
      app.showPasswordOverlay();
      await submit('accepted');
    }
    connectionMethods.handleConnected.call(app, {});
    const fresh = app.viewedMessageTracker;
    assert.ok(fresh);
    assert.notEqual(fresh, old);
    assert.equal(fresh.pending.size, 0);
    assert.equal(fresh.paused, false);
    assert.equal(setInterval.mock.callCount(), 2);
    assert.equal(clearInterval.mock.callCount(), 1);

    // Finishing an old request must neither restore pending work nor
    // overwrite the new account's pending receipts.
    const visible = [{ id: 'new-message', contactId: 'new' }];
    fresh.sample(visible, { active: true, now: 0 });
    fresh.sample(visible, { active: true, now: 800 });
    delayed.resolve(Response.json({ success: true }));
    await flush;
    assert.deepEqual(JSON.parse(stored.get(key)), { new: ['new-message'] });
    await fresh.flush();
    assert.deepEqual(reads, [
      '/api/contacts/old/read',
      '/api/contacts/new/read',
    ]);
    send.dispatchEvent(new Event('click'));
    assert.equal(counters.sends, 1);
  });
}
