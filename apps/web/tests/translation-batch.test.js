import test from 'node:test';
import assert from 'node:assert/strict';
import { getUntranslatedIncomingMessages } from '../public/app-state.js';
import { translationMethods } from '../public/app/translation.js';
import { conversationToolsMethods } from '../public/app/conversation-tools.js';
import { sessionMethods } from '../public/app/session.js';

const sample = (id, content = { type: 'text', body: 'Example ' + id }) => ({
  id,
  contactId: 'one',
  content,
});

const turn = () => new Promise(setImmediate);

function fixture(t) {
  const calls = [],
    alerts = [],
    paints = [];
  const fields = new Map();
  const field = (id) => {
    if (!fields.has(id))
      fields.set(id, {
        hidden: true,
        classList: {
          add() {},
          remove() {},
          contains() {
            return true;
          },
          toggle() {},
        },
        querySelector: field,
        setAttribute() {},
        focus() {},
      });
    return fields.get(id);
  };
  for (const [key, value] of Object.entries({
    document: { getElementById: field },
    alert: (v) => alerts.push(v),
  })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() =>
      old
        ? Object.defineProperty(globalThis, key, old)
        : delete globalThis[key],
    );
  }
  const first = [
    sample('a'),
    sample('b', { type: 'image', caption: 'A caption' }),
    sample('c'),
  ];
  const second = [{ ...sample('a'), contactId: 'two' }];
  const app = {
    ...sessionMethods,
    ...conversationToolsMethods,
    ...translationMethods,
    composerSession: Symbol(),
    chatVisit: Symbol(),
    currentContactId: 'one',
    messages: new Map([
      ['one', first],
      ['two', second],
    ]),
    settings: { translationEnabled: true },
    getContactMetadata() {
      return this.settings;
    },
    apiFetch(path, opts) {
      const p = Promise.withResolvers();
      calls.push({
        path,
        ...JSON.parse(opts.body),
        fail: p.reject,
        ok: (extra = {}) =>
          p.resolve(
            Response.json({
              success: true,
              needsTranslation: true,
              translatedText: 'Resolved',
              sourceLanguage: 'Spanish',
              ...extra,
            }),
          ),
        reject: () =>
          p.resolve(
            Response.json(
              { success: false, error: 'synthetic private reason' },
              { status: 409 },
            ),
          ),
      });
      return p.promise;
    },
    renderMessages() {
      paints.push(this.currentContactId);
    },
    refreshCurrentConversationView() {
      paints.push(this.currentContactId);
    },
    renderConversationWorkspace() {},
    getVisibleMessagesForCurrentConversation() {
      return this.messages.get(this.currentContactId);
    },
  };
  const visit = (contact) => {
    app.resetTranslationWork();
    app.currentContactId = contact;
    app.chatVisit = Symbol();
  };
  const start = (retry = false) =>
    app.translateUntranslatedIncomingMessages(retry);
  return {
    app,
    first,
    second,
    visit,
    calls,
    alerts,
    paints,
    start,
    panel: field('translation-progress'),
    action: field('#translation-action'),
    status: field('[role="status"]'),
    retry: field('#translation-retry'),
    menu: field('chat-translate-all'),
  };
}

test('batch includes incoming text and captions, excluding resolved and non-text messages', () => {
  const rows = [
    sample('new'),
    sample('caption', { type: 'video', caption: 'Watch this' }),
    sample('document', { type: 'document', caption: 'Invoice' }),
    { ...sample('sent'), is_from_me: true },
    { ...sample('resolved'), isTranslated: true },
    { ...sample('checked'), source_language: 'English' },
    { ...sample('detected'), sourceLanguage: 'English' },
    sample('deleted', { type: 'revoked', body: 'Removed' }),
    sample('emoji', { type: 'reaction', text: '🙂' }),
    sample('voice', { type: 'audio', body: 'transcript' }),
    sample('empty', { body: '   ' }),
  ];
  assert.deepEqual(
    getUntranslatedIncomingMessages(rows).map((r) => r.id),
    ['new', 'caption', 'document'],
  );
});

test('repeat bulk and single clicks share a request, with progress through captions and no-translation results', async (t) => {
  const { app, first, calls, panel, action, status, start, menu } = fixture(t);
  const run = start();
  const duplicate = start();
  const direct = app.translateMessage('a');
  assert.equal(calls.length, 1);
  assert.equal(panel.hidden, false);
  assert.equal(status.textContent, 'Checking message 1 of 3…');
  assert.equal(action.textContent, 'Stop');
  app.updateConversationMenuUI();
  assert.equal(menu.disabled, true);
  first.push(sample('later'));
  calls[0].ok({
    needsTranslation: false,
    translatedText: null,
    sourceLanguage: 'English',
  });
  await turn();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].text, 'A caption');
  assert.equal(status.textContent, 'Checking message 2 of 3…');
  calls[1].ok();
  await turn();
  calls[2].ok();
  await Promise.all([run, duplicate, direct]);
  assert.deepEqual(
    calls.map((c) => c.messageId),
    ['a', 'b', 'c'],
  );
  assert.deepEqual(
    app
      .getUntranslatedIncomingMessagesForCurrentConversation()
      .map((m) => m.id),
    ['later'],
  );
  assert.equal(status.textContent, 'Checked 3 messages.');
  assert.equal(action.textContent, 'Dismiss');
  assert.equal(menu.disabled, false);
  app.stopOrDismissTranslation();
  assert.equal(panel.hidden, true);
  assert.equal(app.manualTranslations.size, 0);
});

test('Stop finishes the outstanding request and allows an explicit continuation', async (t) => {
  const { app, first, calls, action, status, start } = fixture(t);
  const run = start();
  app.stopOrDismissTranslation();
  assert.equal(action.disabled, true);
  assert.match(status.textContent, /Stopping/);
  calls[0].ok();
  await run;
  assert.equal(status.textContent, 'Stopped after 1 of 3.');
  assert.equal(first[0].isTranslated, true);
  assert.equal(calls.length, 1);
  const resume = start();
  assert.equal(calls[1].messageId, 'b');
  calls[1].ok();
  await turn();
  calls[2].ok();
  await resume;
  assert.equal(status.textContent, 'Checked 2 messages.');
});

test('retry only processes unchanged failures and never exposes service error text', async (t) => {
  const { app, first, calls, status, alerts, retry, start } = fixture(t);
  const run = start();
  calls[0].reject();
  await turn();
  calls[1].fail(new Error('private'));
  await turn();
  calls[2].ok();
  await run;
  assert.equal(status.textContent, 'Checked 3 messages. 2 failed.');
  assert.equal(retry.hidden, false);
  assert.deepEqual(alerts, []);
  first[0].content.edited_at_ms = 10;
  first.push(sample('new'));
  const again = start(true);
  assert.equal(calls[3].messageId, 'b');
  calls[3].ok();
  await again;
  assert.equal(calls.length, 4);
  assert.equal(retry.hidden, true);
  assert.deepEqual(
    app
      .getUntranslatedIncomingMessagesForCurrentConversation()
      .map((m) => m.id),
    ['a', 'new'],
  );
});

for (const reason of [
  'switch',
  'return',
  'expire',
  'demo',
  'settings',
  'lost access',
]) {
  test('a batch stays with its original visit through ' + reason, async (t) => {
    const { app, first, second, calls, visit, paints, alerts, start, panel } =
      fixture(t);
    const run = start();
    if (reason === 'switch' || reason === 'return') visit('two');
    if (reason === 'return') visit('one');
    if (reason === 'expire') app.showPasswordOverlay();
    if (reason === 'demo') app.demoMode = true;
    if (reason === 'settings') app.settings.translationEnabled = false;
    if (reason === 'lost access') app.composerSession = Symbol();
    calls[0].ok();
    await run;
    assert.equal(first[0].isTranslated, undefined);
    assert.equal(second[0].isTranslated, undefined);
    assert.equal(calls.length, 1);
    assert.equal(panel.hidden, true);
    assert.deepEqual(paints, []);
    assert.deepEqual(alerts, []);
  });
}

test('disabling translation on another device releases the busy controls immediately', async (t) => {
  const { app, calls, start, menu, panel, first } = fixture(t);
  const run = start();
  assert.equal(menu.disabled, true);
  app.settings.translationEnabled = false;
  let refreshed = 0;
  app.renderConversationWorkspace = () => refreshed++;
  app.resetTranslationWork({ refreshControls: true });
  assert.equal(menu.disabled, false);
  assert.equal(refreshed, 1);
  assert.equal(panel.hidden, true);
  app.settings.translationEnabled = true;
  calls[0].ok();
  await run;
  assert.equal(first[0].isTranslated, undefined);
  assert.equal(calls.length, 1);
  assert.equal(refreshed, 1);
});

test('old completions cannot finish a later batch, even with an overlapping ID', async (t) => {
  const { calls, visit, alerts, paints, start, panel, status } = fixture(t);
  const first = start();
  visit('two');
  const second = start();
  assert.deepEqual(
    calls.map((c) => c.contactId),
    ['one', 'two'],
  );
  calls[0].reject();
  await first;
  assert.equal(panel.hidden, false);
  assert.equal(status.textContent, 'Checking message 1 of 1…');
  assert.deepEqual(paints, []);
  calls[1].ok();
  await second;
  assert.deepEqual(paints, ['two']);
  assert.deepEqual(alerts, []);
});

test('do not overwrite edits or submit rows translated elsewhere while queued', async (t) => {
  const { calls, first, status, start } = fixture(t);
  const run = start();
  first[0].content.edited_at_ms = 25;
  first[1].content.edited_at_ms = 26;
  first[2].isTranslated = true;
  calls[0].ok();
  await run;
  assert.equal(calls.length, 1);
  assert.equal(first[0].isTranslated, undefined);
  assert.match(status.textContent, /3 skipped/);
});

test('a current replacement receives the translation but keeps its receipt and reactions', async (t) => {
  const { app, calls, first } = fixture(t);
  const run = app.translateMessage('a');
  const current = {
    ...first[0],
    deliveryStatus: 'read',
    reactions: { '👍': ['me'] },
  };
  first[0] = current;
  calls[0].ok();
  await run;
  assert.equal(current.translatedText, 'Resolved');
  assert.deepEqual(current.reactions, { '👍': ['me'] });
  assert.equal(current.deliveryStatus, 'read');
});

test('single-message retries keep a generic error in the same chat and discard late errors', async (t) => {
  const { app, calls, visit, alerts } = fixture(t);
  const one = app.translateMessage('a');
  const duplicate = app.translateMessage('a');
  assert.equal(calls.length, 1);
  calls[0].reject();
  await Promise.all([one, duplicate]);
  assert.deepEqual(alerts, [
    'Translation failed. Check this conversation and try again.',
  ]);
  const again = app.translateMessage('a');
  visit('two');
  calls[1].reject();
  await again;
  assert.equal(alerts.length, 1);
});

test('voice remains explicit and demo makes no remote request', async (t) => {
  const { app, first, calls, start } = fixture(t);
  app.demoMode = true;
  let voice;
  app.translateVoiceMessage = (id) => (voice = id);
  first.push(sample('memo', { type: 'audio', body: 'Audio' }));
  await start();
  assert.equal(voice, undefined);
  await app.translateMessage('memo');
  assert.equal(voice, 'memo');
  assert.equal(calls.length, 0);
  assert.equal(first[0].isTranslated, true);
});

test('leaving and returning while the same ID is in flight starts an independent visit', async (t) => {
  const { calls, first, start, status, visit } = fixture(t);
  first.splice(1);
  const old = start();
  visit('two');
  visit('one');
  const next = start();
  assert.equal(calls.length, 2);
  calls[0].ok({ translatedText: 'Obsolete' });
  await old;
  assert.equal(first[0].isTranslated, undefined);
  assert.equal(status.textContent, 'Checking message 1 of 1…');
  calls[1].ok();
  await next;
  assert.equal(first[0].translatedText, 'Resolved');
});

test('changed captions without edit clocks stay out of queued work and retries', async (t) => {
  const { calls, first, start, status } = fixture(t);
  const run = start();
  first[1].content.caption = 'Replaced';
  calls[0].reject();
  await turn();
  assert.equal(calls[1].messageId, 'c');
  calls[1].ok();
  await run;
  assert.match(status.textContent, /1 skipped. 1 failed/);
  first[0].content = { type: 'image', caption: 'Example a' };
  const retry = start(true);
  assert.equal(calls.length, 2);
  await retry;
});

for (const resolution of ['checked', 'translated']) {
  test(
    'a live ' + resolution + ' result wins over the pending request',
    async (t) => {
      const { calls, first, start, retry } = fixture(t);
      first.splice(1);
      const run = start();
      first[0].sourceLanguage = 'English';
      first[0].isTranslated = resolution === 'translated';
      if (resolution === 'checked') calls[0].ok();
      else calls[0].fail(new Error('Late'));
      await run;
      assert.equal(retry.hidden, true);
      assert.equal(first[0].sourceLanguage, 'English');
      assert.equal(first[0].isTranslated, resolution === 'translated');
    },
  );
}

for (const order of ['before', 'during']) {
  test(
    'a manual failure ' + order + ' the batch is retained until explicit retry',
    async (t) => {
      const { app, calls, first, start, retry } = fixture(t);
      first.splice(2);
      const earlier = order === 'before' ? app.translateMessage('b') : null;
      const run = start();
      const direct = earlier || app.translateMessage('b');
      calls.find((c) => c.messageId === 'b').reject();
      await direct;
      calls.find((c) => c.messageId === 'a').ok();
      await turn();
      assert.equal(calls.length, 2);
      await run;
      assert.equal(retry.hidden, false);
      const again = start(true);
      assert.equal(calls[2].messageId, 'b');
      calls[2].ok();
      await again;
      assert.equal(retry.hidden, true);
    },
  );
}
