import test from 'node:test';
import assert from 'node:assert/strict';
import { getVisibleContacts } from '../public/app-state.js';
import { inboxMethods } from '../public/app/inbox.js';
import { workspaceStateMethods } from '../public/app/workspace-state.js';
import { contactsMethods } from '../public/app/contacts.js';
import { liveMessagesMethods } from '../public/app/live-messages.js';

function inbox(contacts = []) {
  return {
    ...workspaceStateMethods,
    ...contactsMethods,
    ...liveMessagesMethods,
    ...inboxMethods,
    contacts,
    drafts: {},
    contactFilters: {},
    contactMetadata: {},
    messages: new Map(),
    inboxFilterControlsAvailable: () => true,
    visibleInboxFilterKeys: () => null,
  };
}

const ids = (app) => app.getFilteredContacts().map((c) => c.id);

test('seeded inbox retains the previous order and returns original contacts', (t) => {
  t.mock.method(Date, 'now', () => 1000);
  const app = inbox();
  let seed = 269;
  const draw = (size) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * size);
  };
  for (let index = 0; index < 36; index++) {
    const id = String(index);
    app.contacts.push(
      Object.freeze({
        id,
        name: 'Chat ' + id,
        lastMessageTime: draw(6),
        unreadCount: draw(3),
        pinnedAt: draw(5) === 0 ? draw(3) : null,
      }),
    );
    app.contactMetadata[id] = Object.freeze({
      priority: ['low', 'normal', 'high', 'urgent'][draw(4)],
      checklist: [{ done: draw(3) > 0 }],
      snoozedUntil: draw(6) === 0 ? 1100 : null,
      reminderAt: [0, 900, 1200][draw(3)],
      reminderText: 'later',
    });
    if (!draw(6)) app.drafts[id] = { text: 'Draft' };
    if (draw(2)) app.messages.set(id, [{ isFromMe: !!draw(2) }]);
  }
  Object.freeze(app.contacts);
  const visible = getVisibleContacts({
    contacts: app.contacts,
    metadataByContact: app.contactMetadata,
    now: 1000,
  });
  assert.deepEqual(
    visible,
    app.contacts.filter((c) => !app.contactMetadata[c.id].snoozedUntil),
  );
  const result = app.getFilteredContacts();
  for (const c of result) assert.equal(c, app.contacts[Number(c.id)]);
  // Reference orders from the previous comparator for this fixed seed.
  assert.deepEqual(
    result.map((c) => c.id),
    '6 0 11 16 30 33 14 18 34 8 1 25 20 19 3 28 4 12 7 29 35 21 5 17 27 31 32 15 22'.split(
      ' ',
    ),
  );
  app.sidebarSearchQuery = 'Chat';
  assert.deepEqual(
    ids(app),
    '6 0 11 16 30 33 14 24 23 18 34 8 13 1 10 25 20 19 9 3 28 2 4 12 7 29 35 26 21 5 17 27 31 32 15 22'.split(
      ' ',
    ),
  );
});

test('equal pins stay tied, including zero, while a metadata pin only affects filtering', () => {
  const app = inbox([
    { id: 'meta', lastMessageTime: 1 },
    { id: 'first', pinnedAt: 0, lastMessageTime: 1 },
    { id: 'recent', lastMessageTime: 10 },
    { id: 'later', pinnedAt: 2 },
    { id: 'second', pinnedAt: 0, lastMessageTime: 99 },
  ]);
  app.contactMetadata.meta = { pinnedAt: 0 };
  app.contactMetadata.second = { priority: 'urgent' };
  assert.deepEqual(ids(app), ['first', 'second', 'later', 'recent', 'meta']);
  app.contactFilters = { pinnedOnly: true };
  assert.deepEqual(ids(app), ['first', 'second', 'later', 'meta']);
});

test('priority, open tasks, reminders, replies, drafts and timestamps break ties in order', (t) => {
  t.mock.method(Date, 'now', () => 1000);
  const order = [
    'urgent',
    'task',
    'due',
    'upcoming',
    'draft',
    'reply',
    'waiting',
    'new',
    'old',
    'snoozed-draft',
    'snoozed',
    'low',
  ];
  const app = inbox(
    order.toReversed().map((id) => ({
      id,
      name: 'Match',
      lastMessageTime: id === 'new' ? 99 : 1,
    })),
  );
  app.contactMetadata = {
    urgent: { priority: 'urgent' },
    low: { priority: 'low' },
    task: { checklist: [{ done: false }] },
    due: { reminderText: 'soon', reminderAt: 1000 },
    upcoming: { reminderText: 'soon', reminderAt: 1001 },
    snoozed: { snoozedUntil: 1100 },
    'snoozed-draft': { snoozedUntil: 1100 },
  };
  app.messages.set('reply', [{ is_from_me: false }]);
  app.messages.set('waiting', [{ is_from_me: true }]);
  app.drafts = { draft: { text: 'First' }, 'snoozed-draft': { text: 'Last' } };
  app.sidebarSearchQuery = 'match';
  assert.deepEqual(ids(app), order);
});

test('typed search bypasses chips and snooze and includes draft, task, alias and both preview sources', () => {
  const app = inbox([
    { id: 'a', lastMessagePreview: '[ Image ] Artwork' },
    { id: 'b', type: 'group' },
  ]);
  app.contactFilters = { groupsOnly: true };
  app.drafts.a = { text: 'Flight plans' };
  app.contactMetadata.a = {
    alias: 'Pilot',
    snoozedUntil: Number.MAX_SAFE_INTEGER,
    checklist: [{ text: 'Pack bags' }],
  };
  app.sidebarSearchQuery = '  PILOT  Pack fligHt artwork  ';
  assert.deepEqual(ids(app), ['a']);
  app.messages.set('a', [{ content: { type: 'text', body: 'Landing soon' } }]);
  assert.deepEqual(ids(app), []);
  app.sidebarSearchQuery = 'pilot landing';
  assert.deepEqual(ids(app), ['a']);
  app.sidebarSearchQuery = '   ';
  assert.deepEqual(ids(app), ['b']);
  delete app.contactMetadata.a.snoozedUntil;
  app.visibleInboxFilterKeys = () => ['unreadOnly'];
  assert.deepEqual(ids(app), ['a', 'b']);
  app.visibleInboxFilterKeys = () => ['groupsOnly'];
  app.inboxFilterControlsAvailable = () => false;
  assert.deepEqual(ids(app), ['a', 'b']);
});

test('the next view reflects new messages, drafts and elapsed reminders', (t) => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const app = inbox([
    { id: 'a', lastMessageTime: 1 },
    { id: 'b', lastMessageTime: 2 },
  ]);
  assert.deepEqual(ids(app), ['b', 'a']);
  app.messages.set('a', [{ isFromMe: false }]);
  assert.deepEqual(ids(app), ['a', 'b']);
  app.drafts.b = { text: 'new' };
  assert.deepEqual(ids(app), ['b', 'a']);
  app.contactMetadata.a = { reminderAt: 1010, reminderText: 'call' };
  app.contactMetadata.b = { reminderAt: 1020, reminderText: 'call' };
  assert.deepEqual(ids(app), ['b', 'a']);
  now = 1010;
  assert.deepEqual(ids(app), ['a', 'b']);
  now = 1020;
  assert.deepEqual(ids(app), ['b', 'a']);
  delete app.drafts.b;
  assert.deepEqual(ids(app), ['a', 'b']);
});

test('3,000 chats require no list scans during ordering and previews only during search', () => {
  const count = 3000;
  const app = inbox();
  let visits = 0,
    tasks = 0,
    priorities = 0,
    replies = 0,
    previews = 0,
    times = 0;
  for (let i = 0; i < count; i++) {
    const id = String(i);
    app.contacts.push({
      id,
      get lastMessageTime() {
        times++;
        return (i * 1709) % count;
      },
    });
    app.contactMetadata[id] = {
      get priority() {
        priorities++;
        return 'normal';
      },
      checklist: [
        {
          get done() {
            tasks++;
            return false;
          },
          text: 'Item',
        },
      ],
    };
    app.messages.set(id, [
      {
        get isFromMe() {
          replies++;
          return true;
        },
        content: { type: 'text', body: 'notes' },
      },
    ]);
  }
  app.contacts.find = function (match) {
    return Array.prototype.find.call(this, (entry) => {
      visits++;
      return match(entry);
    });
  };
  app.getMessagePreview = (message) => {
    previews++;
    return message.content.body;
  };
  for (const search of ['   ', 'notes']) {
    app.sidebarSearchQuery = search;
    const result = app.getFilteredContacts();
    assert.equal(result.length, count);
    assert.equal(visits, 0);
    assert.equal(previews, search.trim() ? count : 0);
    assert.equal(tasks, count);
    assert.equal(priorities, count);
    assert.equal(replies, count);
    assert.equal(times, count);
    visits = tasks = priorities = replies = previews = times = 0;
  }
});
