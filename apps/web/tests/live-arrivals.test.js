import test from 'node:test';
import assert from 'node:assert/strict';
import { liveMessagesMethods } from '../public/app/live-messages.js';
import { connectionMethods } from '../public/app/connection.js';
import { contactsMethods } from '../public/app/contacts.js';
import { conversationMethods } from '../public/app/conversation.js';
import { sessionMethods } from '../public/app/session.js';

const message = (id = 'sample', contactId = 'chat', timestamp = 1) => ({
  id,
  contactId,
  contactName: 'Sample',
  timestamp,
  content: { type: 'text', body: 'A test message' },
});

function fixture(t) {
  const alerts = [],
    sounds = [],
    events = [],
    tones = [];
  const stub = (name, value) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() =>
      original
        ? Object.defineProperty(globalThis, name, original)
        : delete globalThis[name],
    );
  };
  stub(
    'Notification',
    class {
      static permission = 'granted';
      constructor(title, options) {
        this.title = title;
        this.options = options;
        alerts.push(this);
      }
      addEventListener(name, action) {
        this[name] = action;
      }
      close() {
        this.closed = true;
      }
    },
  );
  stub('window', {
    isSecureContext: true,
    Notification,
    focus: () => events.push('focus'),
  });
  stub('document', {
    visibilityState: 'hidden',
    hasFocus: () => true,
    getElementById: () => null,
  });
  const app = {
    ...sessionMethods,
    ...contactsMethods,
    ...connectionMethods,
    ...conversationMethods,
    ...liveMessagesMethods,
    appStarted: true,
    contacts: [],
    messages: new Map(),
    messageCacheLimit: 2,
    fullyLoadedContacts: new Set(),
    messagesHasMore: new Map(),
    notificationsReadyAt: 0,
    viewedMessageTracker: { setPaused() {} },
    connectWebSocket() {},
    startViewedMessageTracking() {},
    refreshCurrentConversationView() {
      events.push('render');
    },
    renderConversationWorkspace() {},
    updateChatHeaderNote() {},
    updateMessageReactions() {
      events.push('reaction');
    },
    clearTypingState() {
      events.push('clear');
    },
    scheduleRenderContacts() {
      events.push('contacts');
    },
    selectContact(id) {
      events.push('open-' + id);
    },
    messageTones: {
      notificationSound() {
        const request = Promise.withResolvers();
        tones.push(request);
        return request.promise;
      },
      playNotification(file) {
        sounds.push(file);
      },
    },
  };
  const receive = (row = message()) =>
    app.handleMessage({ type: 'message', message: row });
  const update = (row) =>
    app.handleMessage({ type: 'message_updated', message: row });
  const deliver = async () => {
    for (const tone of tones)
      tone.resolve({ silent: true, filename: 'sample' });
    await new Promise(setImmediate);
  };
  return { app, receive, update, deliver, tones, alerts, events, sounds };
}

test('replayed messages count, clear typing and alert once per chat and ID', async (t) => {
  const { app, receive, deliver, tones, alerts, events, sounds } = fixture(t);
  receive();
  receive();
  await deliver();
  receive();
  assert.equal(tones.length, 1);
  assert.equal(app.messages.get('chat').length, 1);
  assert.equal(app.contacts[0].unreadCount, 1);
  assert.deepEqual(events, ['contacts', 'clear']);
  assert.equal(alerts.length, 1);
  assert.deepEqual(sounds, ['sample']);
  receive(message('sample', 'other'));
  receive(message('another'));
  await deliver();
  assert.deepEqual(
    app.contacts.map((c) => c.unreadCount),
    [2, 1],
  );
  assert.deepEqual(
    alerts.map((a) => a.options.tag),
    ['chat:chat', 'chat:other', 'chat:chat'],
  );
  alerts[1].click();
  assert.deepEqual(events.slice(-2), ['focus', 'open-other']);
  assert.equal(alerts[1].closed, true);
});

test('a replay of an already loaded read row cannot restore unread or notify', async (t) => {
  const { app, receive, events, tones } = fixture(t);
  app.messages.set('chat', [message()]);
  app.contacts.push({ id: 'chat', unreadCount: 0 });
  receive();
  assert.equal(app.contacts[0].unreadCount, 0);
  assert.equal(events.length, 0);
  assert.equal(tones.length, 0);
  receive(message('middle', 'chat', 2));
  receive(message('latest', 'chat', 3));
  receive();
  assert.equal(app.contacts[0].unreadCount, 2);
  assert.equal(tones.length, 2);
});

test('an already displayed alert can still open its chat after heavy traffic', async (t) => {
  const { receive, deliver, alerts, events } = fixture(t);
  receive();
  await deliver();
  Notification.permission = 'denied';
  for (let i = 0; i < 512; i++) receive(message(String(i), 'busy', i + 2));
  Notification.permission = 'granted';
  alerts[0].click();
  assert.deepEqual(events.slice(-2), ['focus', 'open-chat']);
});

test('an evicted recent arrival stays deduplicated and the ID list is bounded', async (t) => {
  const { app, receive, deliver, alerts } = fixture(t);
  receive();
  receive(message('middle', 'chat', 2));
  receive(message('latest', 'chat', 3));
  receive();
  await deliver();
  assert.equal(alerts.length, 2);
  assert.equal(app.contacts[0].unreadCount, 3);
  Notification.permission = 'denied';
  for (let i = 0; i < 1000; ++i) receive(message(String(i), 'chat', i + 4));
  assert.equal(app.recentArrivals.size, 512);
  assert.equal(app.messages.get('chat').length, 2);
});

test('delayed alerts use the latest group edit and skip deletions', async (t) => {
  const { app, receive, update, deliver, alerts, sounds } = fixture(t);
  receive();
  receive(message('deleted'));
  update({
    ...message(),
    senderName: 'Alex',
    chatType: 'group',
    content: { type: 'text', edited_at_ms: 2, body: 'Corrected text' },
  });
  update({ ...message('deleted'), content: { type: 'revoked' } });
  receive();
  await deliver();
  assert.deepEqual(
    alerts.map((a) => a.options.body),
    ['Alex: Corrected text'],
  );
  assert.equal(sounds.length, 1);
  assert.equal(app.messages.get('chat')[0].content.body, 'Corrected text');
});

for (const action of [
  'expire',
  'sign in again',
  'demo',
  'focus',
  'permission',
]) {
  test('a delayed sound cannot notify after ' + action, async (t) => {
    const { app, receive, deliver, alerts, sounds } = fixture(t);
    receive();
    switch (action) {
      case 'expire':
        app.showPasswordOverlay();
        break;
      case 'sign in again':
        app.showPasswordOverlay();
        app.startApp();
        break;
      case 'demo':
        app.demoMode = true;
        break;
      case 'focus':
        app.currentContactId = 'chat';
        document.visibilityState = 'visible';
        break;
      case 'permission':
        Notification.permission = 'denied';
        break;
    }
    await deliver();
    assert.equal(alerts.length, 0);
    assert.equal(sounds.length, 0);
  });
}

test('a stale notification closes without opening a chat in another session', async (t) => {
  const { app, receive, deliver, alerts, events } = fixture(t);
  receive();
  await deliver();
  app.showPasswordOverlay();
  app.messages.clear();
  receive();
  assert.equal(app.messages.size, 0);
  app.startApp();
  receive();
  await deliver();
  assert.equal(alerts.length, 2);
  alerts[0].click();
  assert.equal(alerts[0].closed, true);
  assert.ok(!events.includes('focus') && !events.includes('open-chat'));
});

for (const source of [
  'receipt',
  'linked device',
  'chat',
  'empty remaining count',
]) {
  test('pending alerts respect reads from ' + source, async (t) => {
    const { app, receive, deliver, alerts, sounds } = fixture(t);
    receive();
    receive(message('newer', 'chat', 2));
    receive(message('sample', 'other'));
    if (source === 'receipt') {
      app.apiFetch = async () =>
        Response.json({ success: true, unreadCount: 1 });
      await app.markViewedMessages('chat', ['sample']);
    } else if (source === 'chat')
      app.handleMessage({ type: 'mark_as_read', chat_id: 'chat' });
    else
      app.handleMessage({
        type: 'messages_viewed',
        chat_id: 'chat',
        message_ids: ['sample'],
        unread_count: source === 'linked device' ? 1 : 0,
      });
    receive();
    await deliver();
    const unread =
      source === 'chat' || source === 'empty remaining count' ? 0 : 1;
    assert.equal(app.contacts[0].unreadCount, unread);
    assert.equal(alerts.length, unread + 1);
    assert.equal(sounds.length, unread + 1);
    assert.equal(alerts.at(-1).options.tag, 'chat:other');
  });
}

test('outgoing echoes, reactions and foreground messages do not trigger alerts', async (t) => {
  const { app, receive, deliver, tones, events } = fixture(t);
  app.currentContactId = 'chat';
  document.visibilityState = 'visible';
  receive();
  receive();
  receive({ ...message('out'), isFromMe: true });
  receive({ ...message('out'), isFromMe: true });
  receive({
    ...message('react'),
    senderJid: 'Alex',
    content: { type: 'reaction', target_message_id: 'sample', emoji: '👍' },
  });
  await deliver();
  assert.equal(tones.length, 0);
  assert.equal(app.contacts[0].unreadCount, 1);
  assert.equal(events.filter((e) => e === 'render').length, 2);
  assert.ok(events.includes('reaction'));
});
