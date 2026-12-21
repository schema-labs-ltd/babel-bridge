import assert from 'node:assert/strict';
import test from 'node:test';
import { nearbyRows } from '../public/app/avatars.js';
import { contactsMethods } from '../public/app/contacts.js';
import { sessionMethods } from '../public/app/session.js';
import { connectionMethods } from '../public/app/connection.js';
import { inboxMethods } from '../public/app/inbox.js';

function stub(t, name, value) {
  const original = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, name, original);
    else delete globalThis[name];
  });
}

async function fixture(t) {
  const displayed = [];
  stub(t, 'document', {
    getElementById: () => ({
      classList: { add() {}, remove() {} },
      focus() {},
    }),
    querySelectorAll: () => displayed,
    createElement: (tag) => ({ tagName: tag.toUpperCase(), dataset: {} }),
  });
  const app = {
    ...inboxMethods,
    ...sessionMethods,
    ...connectionMethods,
    ...contactsMethods,
    contacts: [],
    messages: new Map(),
    appStarted: true,
    quickReplies: [],
    startViewedMessageTracking() {
      this.viewedMessageTracker = { setPaused() {} };
    },
    connectWebSocket() {},
    syncInboxControls() {},
    renderContacts() {},
    fetchGlobalUsage() {},
    setLiveReconnectBanner() {},
    persistDrafts() {},
    saveStoredArray() {},
    updateGlobalUsageDisplay() {},
    renderQuickReplies() {},
    renderVisitorDashboard() {},
    updateWorkspaceUI() {},
    applyStoredContactMetadata: (c) => c,
  };
  app.startApp();
  app.reliableFetch = async () =>
    Response.json([{ id: 'shared' }, { id: 'delayed' }]);
  assert.equal(await app.loadContacts(), true);
  return { app, displayed };
}

test('a large jump checks row bounds near the viewport even with variable heights', () => {
  let calls = 0,
    y = 0;
  const rows = Array.from({ length: 3000 }, (_, index) => {
    const top = y;
    const bottom = (y += index % 5 === 0 ? 135 : 64);
    return {
      top,
      getBoundingClientRect() {
        calls++;
        return { top, bottom };
      },
    };
  });
  for (const i of [0, 2142, 716, 2995]) {
    calls = 0;
    const bottom = rows[i + 4].top;
    const result = nearbyRows(rows, rows[i].top, bottom);
    assert.deepEqual(result, rows.slice(Math.max(0, i - 1), i + 5));
    assert.ok(calls < 25);
  }
  assert.deepEqual(nearbyRows([], 0, 500), []);
  assert.deepEqual(nearbyRows(rows, 20, 20), []);
});

test('scroll bursts use one frame and no detached list, even without ResizeObserver', async (t) => {
  const { app } = await fixture(t);
  stub(t, 'ResizeObserver', undefined);
  stub(t, 'window', Object.assign(new EventTarget(), { innerHeight: 600 }));
  const frames = new Set();
  stub(t, 'requestAnimationFrame', (fn) => {
    frames.add(fn);
    return fn;
  });
  stub(t, 'cancelAnimationFrame', (fn) => frames.delete(fn));
  const paint = () => {
    assert.equal(frames.size, 1);
    const [frame] = frames;
    frames.clear();
    frame();
  };
  const list = new EventTarget();
  const bounds = { top: 50, bottom: 600, width: 0 };
  list.getBoundingClientRect = () => bounds;
  list.children = [
    {
      dataset: { contactId: 'sample' },
      querySelector: () => null,
      getBoundingClientRect: () => ({ top: 50, bottom: 100 }),
    },
  ];
  const fetched = [];
  app.fetchAvatar = (id) => fetched.push(id);
  app.watchAvatars(list);
  paint();
  assert.deepEqual(fetched, []);
  bounds.width = 300;
  window.dispatchEvent(new Event('resize'));
  for (let i = 0; i < 20; i++) list.dispatchEvent(new Event('scroll'));
  paint();
  assert.deepEqual(fetched, ['sample']);
  list.dispatchEvent(new Event('scroll'));
  app.stopWatchingAvatars();
  window.dispatchEvent(new Event('resize'));
  list.dispatchEvent(new Event('scroll'));
  assert.equal(frames.size, 0);
});

test('missing photos and errors cool down, recover on demand and stay bounded', async (t) => {
  const { app } = await fixture(t);
  let now = 10000,
    calls = 0;
  t.mock.method(Date, 'now', () => now);
  app.reliableFetch = async (url) => {
    calls++;
    if (now >= 70000) return Response.json({ url: 'ok' });
    if (url.endsWith('error')) throw new TypeError();
    if (url.endsWith('failed')) return new Response(null, { status: 503 });
    return Response.json({ url: null });
  };
  const refresh = () =>
    Promise.all(
      ['missing', 'error', 'failed'].map((id) => app.fetchAvatar(id)),
    );
  await refresh();
  now += 9999;
  await refresh();
  assert.equal(calls, 3);
  now++;
  await refresh();
  assert.equal(calls, 5);
  now += 50000;
  await refresh();
  await refresh();
  assert.equal(calls, 8);
  assert.equal(app.avatarCache.size, 3);
  assert.equal(app.avatarRetry.size, 0);
  now = 0;
  for (let i = 0; i < 300; i++) await app.fetchAvatar(String(i));
  assert.equal(app.avatarRetry.size, 256);
  assert.ok(!app.avatarRetry.has('0'));
  assert.ok(app.avatarRetry.has('299'));
});

test('a shared request paints the current header and preserves its displayed alias on failure', async (t) => {
  const { app } = await fixture(t);
  const held = Promise.withResolvers();
  const id = 'odd[]"/id';
  const calls = [];
  app.reliableFetch = async (url) => {
    calls.push(url);
    return held.promise;
  };
  const old = {};
  const avatar = {
    firstElementChild: {
      tagName: 'SPAN',
      textContent: 'A',
      replaceWith(image) {
        avatar.image = image;
      },
    },
  };
  document.querySelector = () => avatar;
  app.avatarRows = new Map([[id, old]]);
  const request = app.fetchAvatar(id);
  app.avatarRows.clear();
  app.currentContactId = id;
  await app.fetchAvatar(id);
  held.resolve(Response.json({ url: 'picture' }));
  await request;
  await app.fetchAvatar(id);
  assert.deepEqual(calls, ['/api/avatar/' + encodeURIComponent(id)]);
  assert.equal(avatar.image.src, 'picture');
  assert.equal(avatar.image.dataset.avatarFallback, 'A');
  const broken = {
    ...avatar.image,
    isConnected: true,
    closest: (selector) => (selector === '.chat-header' ? {} : null),
    getAttribute: () => 'picture',
    replaceWith(span) {
      this.fallback = span.textContent;
    },
  };
  app.avatarCache.set(id, 'newer');
  app.avatarFailed(broken);
  assert.equal(app.avatarCache.get(id), 'newer');
  app.avatarCache.set(id, 'picture');
  app.avatarFailed(broken);
  assert.equal(broken.fallback, 'A');
  assert.equal(app.avatarCache.has(id), false);
  await app.fetchAvatar(id);
  assert.equal(calls.length, 1);
});

const staleList = {
  addEventListener() {
    assert.fail('The former contact list should not be observed');
  },
};

for (const exit of ['expired', 'logout', 'demo', 'relink']) {
  test(
    'late photos and contact lists cannot cross sessions after ' + exit,
    async (t) => {
      const { app, displayed } = await fixture(t);
      const old = app.avatarSession;
      const image = {
        dataset: { avatarFallback: 'A' },
        replaceWith(span) {
          this.text = span.textContent;
        },
      };
      displayed.push(image);
      const lookups = new Map();
      let logout = false;
      app.reliableFetch = async (url) => {
        if (url === '/api/logout') return Response.json({ success: logout });
        const held = Promise.withResolvers();
        lookups.set(url, held);
        return held.promise;
      };
      app.avatarCache.set('cached', 'image');
      app.avatarRetry.set('miss', Date.now() + 60000);
      const list = app.loadContacts();
      const photo = app.fetchAvatar('shared');
      const late401 = app.fetchAvatar('delayed');
      const first = new Map(lookups);
      const reload = t.mock.method(app, 'loadContacts');
      if (exit === 'logout') {
        stub(t, 'confirm', () => true);
        stub(t, 'localStorage', { removeItem() {} });
        const warnings = [];
        stub(t, 'alert', (message) => warnings.push(message));
        await app.handleLogout();
        assert.equal(warnings.length, 1);
        assert.equal(app.avatarCache.get('cached'), 'image');
        assert.equal(app.avatarSession, old);
        assert.equal(app.avatarFetching.size, 2);
        logout = true;
        await app.handleLogout();
        app.handleConnected({});
      } else if (exit === 'expired') {
        app.showPasswordOverlay();
        assert.equal(app.avatarSession, null);
        app.startApp();
        void app.loadContacts();
      } else if (exit === 'relink') {
        app.avatarPhone = 'old';
        app.handleConnected({ phone: 'new' });
      } else app.startDemoWorkspace();
      assert.ok(old.signal.aborted);
      assert.equal(image.text, 'A');
      assert.equal(app.avatarCache.size, 0);
      assert.equal(app.avatarRetry.size, 0);
      const current = app.contacts;
      first.get('/api/contacts').resolve(Response.json([{ id: 'wrong' }]));
      assert.equal(await list, false);
      assert.equal(app.contacts, current);
      // Redraws and direct header lookups may precede the new list.
      app.watchAvatars(staleList);
      const early = app.fetchAvatar('shared');
      assert.equal(
        lookups.get('/api/avatar/shared'),
        first.get('/api/avatar/shared'),
      );
      await early;
      if (exit !== 'demo') {
        lookups.get('/api/contacts').resolve(Response.json([{ id: 'shared' }]));
        assert.equal(await reload.mock.calls[0].result, true);
      }
      const fresh = app.fetchAvatar('shared');
      first.get('/api/avatar/shared').resolve(Response.json({ url: 'stale' }));
      first
        .get('/api/avatar/delayed')
        .resolve(new Response(null, { status: 401 }));
      await Promise.all([photo, late401]);
      assert.equal(app.authExpired, false);
      if (exit === 'demo') assert.equal(app.contacts, current);
      else assert.deepEqual(app.contacts, [{ id: 'shared' }]);
      assert.equal(app.avatarCache.size, 0);
      assert.equal(app.avatarRetry.size, 0);
      if (exit === 'demo') {
        assert.equal(app.avatarFetching.size, 0);
        assert.equal(
          lookups.get('/api/avatar/shared'),
          first.get('/api/avatar/shared'),
        );
      } else {
        assert.ok(app.avatarFetching.has('shared'));
        lookups
          .get('/api/avatar/shared')
          .resolve(Response.json({ url: 'fresh' }));
        await fresh;
        assert.equal(app.avatarCache.get('shared'), 'fresh');
      }
    },
  );
}

test('a queued redraw and failed relink cannot start lookups until a fresh list arrives', async (t) => {
  const { app } = await fixture(t);
  const calls = [];
  const delayed = Promise.withResolvers();
  let queued;
  stub(t, 'setTimeout', (fn) => {
    queued = fn;
    return 1;
  });
  app.reliableFetch = async (url) => {
    calls.push(url);
    return url === '/api/contacts'
      ? delayed.promise
      : Response.json({ url: 'wrong' });
  };
  app.avatarPhone = 'old';
  const reload = t.mock.method(app, 'loadContacts');
  app.renderContacts = () => app.watchAvatars(staleList);
  app.scheduleRenderContacts();
  app.handleConnected({ phone: 'new' });
  queued();
  await app.fetchAvatar('shared');
  delayed.resolve(new Response(null, { status: 503 }));
  assert.equal(await reload.mock.calls[0].result, false);
  app.renderContacts();
  await app.fetchAvatar('shared');
  assert.deepEqual(calls, ['/api/contacts']);
  // An empty list is still authoritative. A later live chat should work.
  app.renderContacts = () => {};
  app.reliableFetch = async (url) => {
    calls.push(url);
    return Response.json(url === '/api/contacts' ? [] : { url: 'photo' });
  };
  assert.ok(await app.loadContacts());
  app.contacts.push({ id: 'incoming' });
  await app.fetchAvatar('incoming');
  assert.equal(app.avatarCache.get('incoming'), 'photo');
  assert.deepEqual(calls, [
    '/api/contacts',
    '/api/contacts',
    '/api/avatar/incoming',
  ]);
});
