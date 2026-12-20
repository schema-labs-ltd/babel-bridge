import test from 'node:test';
import { conversationToolsMethods } from '../public/app/conversation-tools.js';
import assert from 'node:assert/strict';
import {
  setupTopics,
  topicsForChat,
  topicPagePath,
  validateTopicPage,
} from '../public/topics.js';

test('identical topic titles remain separate by source chat', () => {
  const catalog = {
    topics: [
      { id: 'family-plans', contactId: 'family@g.us', title: 'Weekend plans' },
      {
        id: 'friends-plans',
        contactId: 'friends@g.us',
        title: 'Weekend plans',
      },
    ],
  };
  assert.deepEqual(
    topicsForChat(catalog, 'family@g.us').map((t) => t.id),
    ['family-plans'],
  );
  assert.deepEqual(topicsForChat(catalog, 'unknown@g.us'), []);
});

test('topic pages reject cross-chat results before they can change the reply destination', () => {
  const topic = { id: 'one', contactId: 'family@g.us' };
  assert.throws(
    () =>
      validateTopicPage(topic, {
        messages: [{ id: 'other', contactId: 'friends@g.us' }],
      }),
    /did not match/,
  );
  const page = {
    messages: [{ id: 'good', contactId: 'family@g.us' }],
    hasMore: false,
  };
  assert.equal(validateTopicPage(topic, page), page);
});

test('topic pagination preserves timestamp ties and encodes opaque IDs', () => {
  const path = topicPagePath('a/b+%2F', { id: 'message+1', timestamp: 100 });
  assert.equal(
    path,
    '/api/topics/a%2Fb%2B%252F/messages?limit=50&before=100&before_id=message%2B1',
  );
});

for (const exit of ['all messages', 'catalog removal']) {
  test(`leaving a topic via ${exit} restores full chat search and stars`, async (t) => {
    let select;
    const document = {
      createElement(tag) {
        const field = {
          append() {},
          setAttribute() {},
          replaceChildren() {},
          add() {},
          close() {},
        };
        if (tag === 'select') select = field;
        return field;
      },
      body: { append() {} },
      querySelector: () => null,
    };
    for (const [name, value] of Object.entries({
      document,
      Option: class {},
    })) {
      const before = Object.getOwnPropertyDescriptor(globalThis, name);
      Object.defineProperty(globalThis, name, { configurable: true, value });
      t.after(() =>
        before
          ? Object.defineProperty(globalThis, name, before)
          : delete globalThis[name],
      );
    }
    const topic = {
      contactId: 'one',
      id: 'topic',
      title: 'Subject',
      messageCount: 3,
    };
    let catalog = [topic];
    const loads = [];
    const app = {
      ...conversationToolsMethods,
      currentContactId: 'one',
      messages: new Map([['one', []]]),
      messagesHasMore: new Map([['one', true]]),
      clearReply() {},
      refreshCurrentConversationView() {},
      updateStarredToggleUI() {},
      ensureFullConversationLoaded() {
        loads.push([
          this.currentContactId,
          this.messageSearchQuery,
          this.starredOnly,
        ]);
      },
      apiFetch: async (url) =>
        Response.json(
          url === '/api/topics'
            ? { topics: catalog, settings: [] }
            : { messages: [], hasMore: false },
        ),
    };
    app.topics = setupTopics(app);
    await app.topics.load();
    select.value = 'topic';
    select.onchange();
    assert.equal(app.topics.selectedId, 'topic');
    await app.setChatSearchQuery('older');
    await app.toggleStarredOnly();
    assert.deepEqual(loads, []);
    if (exit === 'all messages') {
      select.value = '';
      select.onchange();
    } else {
      catalog = [];
      await app.topics.load();
    }
    assert.equal(app.topics.selectedId, null);
    assert.deepEqual(loads, [['one', 'older', true]]);
  });
}
