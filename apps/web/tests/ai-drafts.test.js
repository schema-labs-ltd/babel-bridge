import test from 'node:test';
import assert from 'node:assert/strict';
import { repliesAiMethods } from '../public/app/replies-ai.js';
import { sendingMethods } from '../public/app/sending.js';
import { messageContentMethods } from '../public/app/message-content.js';
import { sessionMethods } from '../public/app/session.js';
import { composerAssistMethods } from '../public/app/composer-assist.js';

function fixture(t) {
  const calls = [],
    alerts = [],
    saved = [],
    fields = new Map();
  function element(id) {
    if (!fields.has(id)) {
      const classes = new Set();
      fields.set(id, {
        id,
        value: '',
        style: {},
        classes,
        classList: {
          add: (name) => classes.add(name),
          remove: (name) => classes.delete(name),
        },
        focuses: 0,
        focus() {
          this.focuses++;
        },
        querySelector: (selector) => element(id + ' ' + selector),
        insertBefore(node) {
          fields.set(node.id, node);
        },
      });
    }
    return fields.get(id);
  }
  const document = {
    getElementById: element,
    querySelector: (selector) => element(selector),
    querySelectorAll: () =>
      ['a', 'b', 'c'].map((id) =>
        Object.assign(element('[data-message-id="' + id + '"] .ai-reply-btn'), {
          dataset: { messageId: id },
        }),
      ),
    createElement: () => element('new-element'),
  };
  for (const [name, value] of Object.entries({
    document,
    alert: (message) => alerts.push(message),
  })) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() =>
      before
        ? Object.defineProperty(globalThis, name, before)
        : delete globalThis[name],
    );
  }
  const message = (id, contactId = 'one') => ({
    id,
    contactId,
    content: { type: 'text', body: 'Text ' + id },
  });
  const app = {
    ...sessionMethods,
    ...messageContentMethods,
    ...composerAssistMethods,
    ...sendingMethods,
    ...repliesAiMethods,
    currentContactId: 'one',
    chatVisit: Symbol(),
    composerSession: Symbol(),
    connected: true,
    replyingTo: null,
    messages: new Map([
      ['one', [message('a'), message('b')]],
      ['two', [message('c', 'two')]],
    ]),
    drafts: {},
    contacts: [],
    getContactMetadata: () => ({}),
    getMessageSenderJid: () => 'sample',
    replyOnlyBlocked() {
      return Boolean(this.blocked && !this.replyingTo);
    },
    persistDrafts() {
      saved.push([this.currentContactId, input.value]);
    },
    apiFetch(url, options) {
      const p = Promise.withResolvers();
      calls.push({
        url,
        options,
        success: (text) =>
          p.resolve(
            Response.json({ success: true, message: text, replyText: text }),
          ),
        fail: () =>
          p.resolve(
            Response.json(
              { success: false, error: 'private prompt' },
              { status: 500 },
            ),
          ),
      });
      return p.promise;
    },
  };
  for (const method of [
    'renderQuickReplies',
    'renderComposerAssist',
    'scheduleRenderContacts',
    'updateChatHeaderNote',
    'renderConversationWorkspace',
  ])
    app[method] = () => {};
  const input = element('message-input');
  function type(text) {
    input.value = text;
    app.handleDraftInput();
    app.updateSendButton();
  }
  function visit(id) {
    app.chatVisit = Symbol();
    app.currentContactId = id;
    app.clearReply();
    app.restoreDraftForCurrentContact();
    app.updateSendButton();
  }
  type('initial');
  return { app, calls, alerts, saved, element, input, type, visit, message };
}
for (const method of ['sendWithAI', 'generateAIReply']) {
  test(
    method +
      ' never installs text or a quote in another chat or a return visit',
    async (t) => {
      const { app, calls, input, saved, alerts, visit, type } = fixture(t);
      const other = app[method]('a');
      visit('two');
      assert.equal(input.disabled, false);
      type('draft in two');
      const latestFocus = input.focuses;
      calls[0].success('from one');
      await other;
      assert.equal(input.value, 'draft in two');
      assert.equal(input.focuses, latestFocus);
      assert.equal(app.replyingTo, null);
      assert.deepEqual(saved.at(-1), ['two', 'draft in two']);
      const old = app[method]('c');
      visit('one');
      visit('two');
      calls[1].success('previous visit');
      await old;
      assert.equal(input.value, 'draft in two');
      assert.equal(app.replyingTo, null);
      assert.equal(calls[1].options.signal.aborted, true);
      assert.deepEqual(alerts, []);
    },
  );
  test(
    method + ' protects changed text and reply choices even after undo',
    async (t) => {
      const { app, calls, input, message, type } = fixture(t);
      const old = app[method]('a');
      type('newer');
      type('initial');
      calls[0].success('discarded');
      await old;
      assert.equal(input.value, 'initial');
      assert.equal(app.replyingTo, null);
      const quoted = app[method]('a');
      app.setReplyTo(message('b'));
      app.clearReply();
      calls[1].success('discarded');
      await quoted;
      assert.equal(input.value, 'initial');
      assert.equal(app.replyingTo, null);
      const changed = app[method]('a');
      app.setReplyTo(message('b'));
      calls[2].success('discarded');
      await changed;
      assert.equal(app.replyingTo.messageId, 'b');
      assert.equal(input.value, 'initial');
    },
  );
  test(
    method +
      ' ignores expiry, a different session, a demo transition and late errors',
    async (t) => {
      const { app, calls, alerts, input, saved } = fixture(t);
      const expiring = app[method]('a');
      app.showPasswordOverlay();
      assert.equal(calls[0].options.signal.aborted, true);
      app.authExpired = false;
      calls[0].success('old account');
      await expiring;
      const previous = app[method]('a');
      app.composerSession = Symbol();
      calls[1].success('old session');
      await previous;
      const demo = app[method]('a');
      app.demoMode = true;
      calls[2].fail();
      await demo;
      assert.deepEqual(alerts, []);
      assert.equal(input.value, 'initial');
      assert.deepEqual(saved, [['one', 'initial']]);
      assert.equal(app.replyingTo, null);
    },
  );
  test(method + ' writes one editable draft without sending', async (t) => {
    const { app, calls, input, alerts, saved, element } = fixture(t);
    const work = app[method]('a');
    assert.equal(calls.length, 1);
    assert.equal(
      calls[0].url,
      method === 'sendWithAI' ? '/api/ai-compose' : '/api/ai-reply',
    );
    calls[0].success('new draft');
    await work;
    assert.equal(calls.length, 1);
    assert.equal(input.value, 'new draft');
    assert.equal(input.disabled, false);
    assert.equal(element('send-button').disabled, false);
    assert.equal(
      app.replyingTo?.messageId,
      method === 'sendWithAI' ? undefined : 'a',
    );
    assert.deepEqual(saved.at(-1), ['one', 'new draft']);
    assert.deepEqual(alerts, []);
  });
}

test('out-of-order reply and compose work cannot release a newer loading indicator', async (t) => {
  const { app, calls, input, element, alerts } = fixture(t);
  const reply = app.generateAIReply('a');
  const compose = app.sendWithAI();
  app.updateReplyOnlyControls();
  app.updateSendButton();
  calls[0].fail();
  await reply;
  assert.equal(input.disabled, true);
  assert.equal(element('send-button').disabled, true);
  assert.equal(element('ai-composing-indicator').style.display, 'flex');
  assert.deepEqual(alerts, []);
  const newest = app.sendWithAI();
  calls[1].success('old compose');
  await compose;
  assert.equal(input.disabled, true);
  assert.equal(input.value, 'initial');
  calls[2].success('latest');
  await newest;
  assert.equal(input.value, 'latest');
  assert.equal(input.disabled, false);
  assert.equal(element('ai-composing-indicator').style.display, 'none');
});

test('a later AI reply wins and stale failures leave the active button alone', async (t) => {
  const { app, calls, input, element, alerts } = fixture(t);
  const first = app.generateAIReply('a');
  const second = app.generateAIReply('a');
  calls[0].fail();
  await first;
  assert.equal(element('[data-message-id="a"] .ai-reply-btn').disabled, true);
  assert.deepEqual(alerts, []);
  const last = app.generateAIReply('b');
  calls[2].success('draft for b');
  await last;
  calls[1].success('draft for a');
  await second;
  assert.equal(input.value, 'draft for b');
  assert.equal(app.replyingTo.messageId, 'b');
  assert.deepEqual(alerts, []);
});

test('generation finishes without unlocking a disconnected or reply-only composer', async (t) => {
  const { app, calls, element, input } = fixture(t);
  const compose = app.sendWithAI();
  app.blocked = true;
  calls[0].success('should not overwrite');
  await compose;
  assert.equal(input.disabled, true);
  assert.equal(input.value, 'initial');
  assert.equal(element('send-button').disabled, true);
  const reply = app.generateAIReply('b');
  app.connected = false;
  calls[1].success('draft');
  await reply;
  assert.equal(input.value, 'draft');
  assert.equal(app.replyingTo.messageId, 'b');
  assert.equal(element('send-button').disabled, true);
  assert.equal(element('send-dropdown-toggle').disabled, true);
});

test('AI reply does not quote an edited or missing source message', async (t) => {
  const { app, calls, input } = fixture(t);
  for (const kind of ['edit', 'remove']) {
    const loading = app.generateAIReply('a');
    if (kind === 'edit') app.messages.get('one')[0].content.edited_at_ms = 12;
    else app.messages.get('one').shift();
    calls.at(-1).success('outdated reply');
    await loading;
    assert.equal(input.value, 'initial');
    assert.equal(app.replyingTo, null);
  }
});

test('demo AI drafting stays local and never sends', async (t) => {
  const { app, calls, input } = fixture(t);
  app.demoMode = true;
  const compose = app.sendWithAI();
  assert.equal(calls.length, 0);
  await compose;
  assert.notEqual(input.value, 'initial');
  await app.generateAIReply('a');
  assert.equal(calls.length, 0);
  assert.equal(app.replyingTo.messageId, 'a');
});

test('late generation errors use the same quote and policy checks as successes', async (t) => {
  const { app, calls, input, alerts } = fixture(t);
  const composing = app.sendWithAI();
  app.blocked = true;
  calls[0].fail();
  await composing;
  const editing = app.generateAIReply('a');
  app.messages.get('one')[0].content.edited_at_ms = 23;
  calls[1].fail();
  await editing;
  const removing = app.generateAIReply('b');
  app.messages.get('one').pop();
  calls[2].fail();
  await removing;
  assert.deepEqual(alerts, []);
  assert.equal(input.value, 'initial');
  assert.equal(input.disabled, true);
});

test('a current failure preserves the prompt without exposing the service error', async (t) => {
  const { app, calls, input, alerts } = fixture(t);
  const composing = app.sendWithAI();
  calls[0].fail();
  await composing;
  assert.equal(alerts.length, 1);
  assert.doesNotMatch(alerts[0], /private prompt/);
  assert.equal(input.value, 'initial');
  assert.equal(input.disabled, false);
});

test('reply quotes keep complete characters when an emoji spans the cutoff', async (t) => {
  const { app, message, calls, input, element } = fixture(t);
  const prefix = 'x'.repeat(99);
  const incoming = message('a');
  const body = prefix + '🍎 and more';
  incoming.content.body = body;
  app.setReplyTo(incoming);
  const expected = prefix + '...';
  assert.equal(
    element('reply-preview .reply-preview-text').textContent,
    expected,
  );
  assert.equal(incoming.content.body, body);
  assert.equal(input.value, 'initial');

  const sending = app.sendMessage();
  const request = calls.at(-1);
  assert.equal(request.url, '/api/send');
  const sent = JSON.parse(request.options.body);
  assert.equal(sent.replyTo, 'a');
  assert.equal(sent.replyToText, expected);
  assert.equal(sent.replyToText.isWellFormed(), true);
  assert.equal(sent.text, 'initial');
  request.fail();
  await sending;
  assert.equal(input.value, 'initial');
});

test('reply previews keep short captions and avoid splitting graphemes in long captions', (t) => {
  const { app, message } = fixture(t);
  for (const type of ['image', 'video']) {
    for (const [caption, expected] of [
      ['  café\n👩🏾‍💻  ', '  café\n👩🏾‍💻  '],
      ['a'.repeat(98) + '🍎', 'a'.repeat(98) + '🍎'],
      ['a'.repeat(98) + '🍎b', 'a'.repeat(98) + '🍎...'],
      ['a'.repeat(99) + 'e\u0301nd', 'a'.repeat(99) + '...'],
      ['a'.repeat(97) + '👩🏾‍💻end', 'a'.repeat(97) + '...'],
      ['a'.repeat(98) + '🇬🇧end', 'a'.repeat(98) + '...'],
      ['a'.repeat(101), 'a'.repeat(100) + '...'],
    ]) {
      app.setReplyTo({ ...message('a'), content: { type, caption } });
      assert.equal(app.replyingTo.text, expected);
    }
  }
});

test('older browsers without a segmenter never cut a quote between UTF-16 surrogates', (t) => {
  const { app, message } = fixture(t);
  const segmenter = Object.getOwnPropertyDescriptor(Intl, 'Segmenter');
  Object.defineProperty(Intl, 'Segmenter', {
    value: undefined,
    configurable: true,
  });
  t.after(() => Object.defineProperty(Intl, 'Segmenter', segmenter));
  const prefix = 'a'.repeat(99);
  const incoming = message('a');
  incoming.content.body = prefix + '🍎b';
  app.setReplyTo(incoming);
  assert.equal(app.replyingTo.text, prefix + '...');
});

test('retiring a photo quote cancels AI compose and clears its text and image', async (t) => {
  const { app, calls, message, input, element } = fixture(t);
  app.conversationSettingsClient = { get: () => ({ replyOnly: false }) };
  app.replyOnlyBlocked = composerAssistMethods.replyOnlyBlocked;
  app.setReplyTo({
    ...message('a'),
    content: { type: 'image', caption: 'old', mediaData: 'test' },
  });
  const pending = app.sendWithAI();
  app.invalidateReply('Message unavailable');
  assert.equal(calls[0].options.signal.aborted, true);
  calls[0].success('stale response');
  await pending;
  assert.equal(app.replyingTo, null);
  assert.equal(app.replySource, null);
  assert.equal(input.disabled, false);
  assert.equal(input.value, 'initial');
  assert.equal(element('send-button').disabled, true);
  assert.equal(element('voice-record-button').disabled, true);
  assert.equal(element('attach-button').disabled, true);
  await app.sendWithAI();
  await app.sendMessage();
  assert.equal(calls.length, 1);
  app.clearReply();
  assert.equal(element('send-button').disabled, false);
});
