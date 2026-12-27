import test from 'node:test';
import assert from 'node:assert/strict';
import { sendingMethods } from '../public/app/sending.js';
import { messageContentMethods } from '../public/app/message-content.js';
import { repliesAiMethods } from '../public/app/replies-ai.js';
import { sessionMethods } from '../public/app/session.js';

function fixture(t) {
  const elements = new Map();
  function field(id) {
    if (!elements.has(id))
      elements.set(id, {
        value: '',
        hidden: true,
        textContent: '',
        classList: { add() {}, remove() {} },
        focus() {},
        querySelector: (name) => field(id + name),
      });
    return elements.get(id);
  }
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {
    value: { getElementById: field },
    configurable: true,
  });
  t.after(() =>
    descriptor
      ? Object.defineProperty(globalThis, 'document', descriptor)
      : delete globalThis.document,
  );

  const input = field('message-input');
  const button = field('send-button');
  const notice = field('text-send-notice');
  const calls = [],
    effects = [];
  const app = {
    ...sessionMethods,
    ...messageContentMethods,
    ...repliesAiMethods,
    ...sendingMethods,
    currentContactId: 'first',
    chatVisit: Symbol(),
    composerSession: Symbol(),
    replyVisit: Symbol(),
    connected: true,
    demoMode: false,
    drafts: {},
    messages: new Map(),
    replyingTo: {
      messageId: 'source',
      senderJid: 'example',
      senderName: 'Sam',
      text: 'The first quote',
    },
    apiFetch(url, options) {
      const p = Promise.withResolvers();
      calls.push({
        url,
        ...options,
        ok: (id, extra = {}) =>
          p.resolve(Response.json({ messageId: id, timestamp: 10, ...extra })),
        response: p.resolve,
        fail: p.reject,
      });
      return p.promise;
    },
    replyOnlyBlocked() {
      return this.blocked === true;
    },
    getMessageSenderJid() {
      return 'me';
    },
    updateReplyPreview() {
      this.updateSendButton();
    },
    updateContactInList(message) {
      effects.push(['contact', message.contactId, message.id]);
    },
    refreshCurrentConversationView(message) {
      effects.push(['view', this.currentContactId, message?.id]);
    },
    fetchConversationUsage(id) {
      effects.push(['usage', id]);
    },
    fetchGlobalUsage() {
      effects.push(['usage']);
    },
    scrollToBottom() {
      effects.push(['scroll', this.currentContactId]);
    },
    autoResizeTextarea() {},
    renderComposerAssist() {
      this.updateSendButton();
    },
    renderConversationWorkspace() {},
    updateChatHeaderNote() {},
    renderQuickReplies() {},
    scheduleRenderContacts() {},
    persistDrafts() {},
  };
  function edit(text) {
    input.value = text;
    app.handleDraftInput();
  }
  function visit(contact) {
    app.currentContactId = contact;
    app.chatVisit = Symbol();
    app.clearReply();
    app.restoreDraftForCurrentContact();
    app.updateSendButton();
  }
  edit('First draft');
  return { app, edit, visit, calls, effects, input, button, notice };
}

for (const action of [
  'undo',
  'quote',
  'reselect',
  'another visit',
  'replacement field',
  'changed spacing',
  'new generation',
]) {
  test('text confirmation protects ' + action, async (t) => {
    const { app, calls, input, edit, visit, button } = fixture(t);
    const captured = app.replyingTo;
    const first = app.sendMessage();
    assert.equal(button.disabled, true);
    switch (action) {
      case 'undo':
        edit('new text');
        edit('First draft');
        break;
      case 'quote':
        app.replyingTo = { messageId: 'next' };
        break;
      case 'reselect':
        app.clearReply();
        app.replyingTo = captured;
        break;
      case 'another visit':
        visit('second');
        visit('first');
        break;
      case 'replacement field': {
        const read = document.getElementById;
        document.getElementById = (id) =>
          id === 'message-input' ? { value: 'First draft' } : read(id);
        break;
      }
      case 'changed spacing':
        input.value = 'First draft ';
        break;
      case 'new generation':
        app.aiDraft = { kind: 'reply' };
        break;
    }
    const quote = app.replyingTo;
    calls[0].ok('accepted');
    await first;
    assert.equal(input.value.trim(), 'First draft');
    assert.equal(app.drafts.first.text, 'First draft');
    assert.equal(app.replyingTo, quote);
    assert.deepEqual(app.messages.get('first')[0].replyContext, captured);
    assert.equal(JSON.parse(calls[0].body).replyTo, 'source');
    assert.equal(button.disabled, false);
  });
}

test('one pending send per chat, including edits, with independent completions', async (t) => {
  const { app, calls, edit, visit, button, input, effects } = fixture(t);
  const first = app.sendMessage();
  edit('Second draft');
  assert.equal(button.disabled, true);
  await app.sendMessage();
  assert.equal(calls.length, 1);
  visit('second');
  edit('Other chat');
  assert.equal(button.disabled, false);
  const second = app.sendMessage();
  calls[0].beforeSend();
  calls[0].ok('one');
  await first;
  assert.equal(button.disabled, true);
  assert.equal(input.value, 'Other chat');
  assert.deepEqual(effects, [['contact', 'first', 'one']]);
  calls[1].ok('two');
  await second;
  assert.equal(input.value, '');
  assert.equal(app.drafts.second, undefined);
  assert.equal(app.textSends.size, 0);
  visit('first');
  assert.equal(input.value, 'Second draft');
  assert.equal(button.disabled, false);
});

test('expired sessions cannot start a deferred dispatch, restore rows or release newer controls', async (t) => {
  const { app, calls, effects, input, button } = fixture(t);
  const previous = app.sendMessage();
  app.showPasswordOverlay();
  assert.throws(() => calls[0].beforeSend(), /Session changed/);
  app.composerSession = Symbol();
  app.authExpired = false;
  const next = app.sendMessage();
  calls[0].ok('expired', { isTranslated: true, originalFollowUpError: 'old' });
  await previous;
  assert.equal(button.disabled, true);
  assert.equal(input.value, 'First draft');
  assert.equal(app.messages.size, 0);
  assert.deepEqual(effects, []);
  assert.equal(app.textSendFor('first').pending, true);
  calls[1].ok('fresh');
  await next;
  assert.deepEqual(
    app.messages.get('first').map((m) => m.id),
    ['fresh'],
  );
  assert.equal(input.value, '');
  assert.equal(app.replyingTo, null);
});

for (const mode of [
  'confirmed rejection',
  'uncertain',
  'network error',
  'invalid response',
  'explicit failure',
]) {
  test(
    'keeps the original draft and scoped retry hint after ' + mode,
    async (t) => {
      const { app, calls, button, notice, visit, input } = fixture(t);
      const sent = app.sendMessage();
      visit('second');
      const details = 'synthetic private details';
      if (mode === 'network error') calls[0].fail(new Error(details));
      else if (mode === 'invalid response')
        calls[0].response(Response.json({ success: true }));
      else if (mode === 'explicit failure')
        calls[0].response(Response.json({ success: false, messageId: 'bad' }));
      else
        calls[0].response(
          Response.json(
            { error: details },
            {
              status: 409,
              headers: {
                'X-Delivery-State':
                  mode === 'uncertain' ? 'uncertain' : 'failed',
              },
            },
          ),
        );
      await sent;
      assert.equal(notice.hidden, true);
      assert.equal(app.messages.size, 0);
      visit('first');
      assert.equal(input.value, 'First draft');
      assert.equal(notice.hidden, false);
      assert.match(
        notice.querySelector('span').textContent,
        mode === 'confirmed rejection' ? /not sent/ : /confirm delivery/,
      );
      assert.ok(!notice.querySelector('span').textContent.includes(details));
      assert.equal(button.disabled, false);
      const retry = app.sendMessage();
      assert.equal(notice.hidden, true);
      calls[1].ok('recovered');
      await retry;
      assert.equal(notice.hidden, true);
      assert.equal(app.textSends.size, 0);
    },
  );
}

for (const order of [
  [],
  ['translation'],
  ['original'],
  ['translation', 'original'],
  ['original', 'translation'],
]) {
  test(
    'translation confirmation reconciles both echoes when already present: ' +
      order.join(', '),
    async (t) => {
      const { app, calls, input, effects } = fixture(t);
      const sending = app.sendMessage();
      const live = order.map((id) => ({
        id,
        contactId: 'first',
        isFromMe: true,
        content: {
          type: 'text',
          body: id === 'original' ? 'First draft' : 'Example',
        },
        timestamp: 10,
        deliveryStatus: 'read',
      }));
      app.messages.set('first', [...live]);
      calls[0].ok('translation', {
        isTranslated: true,
        translatedText: 'Example',
        originalFollowUpSent: true,
        originalMessageId: 'original',
        originalTimestamp: 10,
      });
      await sending;
      const rows = app.messages.get('first');
      assert.deepEqual(
        rows.map((m) => m.id),
        ['translation', 'original'],
      );
      assert.ok(live.every((entry) => rows.includes(entry)));
      assert.ok(live.every((entry) => entry.deliveryStatus === 'read'));
      assert.equal(rows[0].originalText, 'First draft');
      assert.equal(rows[0].translatedText, 'Example');
      assert.equal(rows[0].replyContext?.messageId, 'source');
      assert.equal(rows[0].content.showTranslatedPrimary, true);
      assert.equal(rows[1].replyContext, undefined);
      assert.equal(effects.filter(([event]) => event === 'view').length, 1);
      assert.equal(input.value, '');
    },
  );
}

for (const content of [
  { type: 'text', body: 'New wording', edited_at_ms: 11 },
  { type: 'revoked' },
]) {
  test(
    'confirmation leaves a later edit or removal intact: ' + content.type,
    async (t) => {
      const { app, calls } = fixture(t);
      const sending = app.sendMessage();
      const echo = {
        id: 'first-message',
        isFromMe: true,
        timestamp: 10,
        content,
        deliveryStatus: 'read',
      };
      const before = structuredClone(echo);
      app.messages.set('first', [echo]);
      calls[0].ok(echo.id, {
        isTranslated: true,
        translatedText: 'Old wording',
      });
      await sending;
      assert.deepEqual(app.messages.get('first'), [before]);
    },
  );
}

test('a confirmed translation with a failed follow-up keeps a scoped notice and no phantom second row', async (t) => {
  const { app, calls, input, notice } = fixture(t);
  const sending = app.sendMessage();
  calls[0].ok('translation', {
    isTranslated: true,
    originalFollowUpError: 'sample',
  });
  await sending;
  assert.equal(input.value, '');
  assert.equal(notice.hidden, false);
  assert.match(notice.querySelector('span').textContent, /Translation sent/);
  assert.equal(app.messages.get('first').length, 1);
});

test('an edit before dispatch cancels a pending send even if the warning is dismissed', async (t) => {
  const { app, calls, input, notice, effects } = fixture(t);
  const source = {
    id: 'source',
    contactId: 'first',
    content: { type: 'text', body: 'old' },
  };
  app.messages.set('first', [source]);
  app.setReplyTo(source);
  const pending = app.sendMessage();
  app.invalidateReply('Message edited');
  app.clearReply();
  assert.throws(
    () => calls[0].beforeSend(),
    (error) => {
      calls[0].fail(error);
      return error.message === 'Quoted message changed';
    },
  );
  await pending;
  assert.equal(input.value, 'First draft');
  assert.match(notice.querySelector('span').textContent, /not sent/);
  assert.deepEqual(effects, []);
});

test('an already dispatched send completes without clearing a reselected quote', async (t) => {
  const { app, calls, input } = fixture(t);
  const source = {
    id: 'source',
    contactId: 'first',
    content: { type: 'text', body: 'old' },
  };
  app.messages.set('first', [source]);
  app.setReplyTo(source);
  const pending = app.sendMessage();
  calls[0].beforeSend();
  app.invalidateReply('Message edited');
  app.setReplyTo({
    ...source,
    content: { type: 'text', body: 'new', edited_at_ms: 2 },
  });
  calls[0].ok('sent');
  await pending;
  assert.equal(input.value, 'First draft');
  assert.equal(app.replyingTo.text, 'new');
  assert.equal(
    app.messages.get('first').find((m) => m.id === 'sent').replyContext.text,
    'old',
  );
  assert.equal(app.textSends.size, 0);
});

test('a delayed dispatch cannot reuse a missing source after leaving its chat', async (t) => {
  const { app, calls, visit, effects } = fixture(t);
  const source = {
    id: 'source',
    contactId: 'first',
    timestamp: 5,
    content: { type: 'text', body: 'old' },
  };
  app.messages.set('first', [source]);
  app.setReplyTo(source);
  const pending = app.sendMessage();
  visit('second');
  app.messages.set('first', []);
  assert.throws(
    () => calls[0].beforeSend(),
    (error) => {
      calls[0].fail(error);
      return error.message === 'Quoted message changed';
    },
  );
  await pending;
  assert.deepEqual(effects, []);
  assert.match(app.textSendFor('first').notice, /not sent/);
  assert.equal(app.currentContactId, 'second');
  assert.equal(app.replyInvalidated, null);
});
