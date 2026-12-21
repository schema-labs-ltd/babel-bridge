import test from 'node:test';
import assert from 'node:assert/strict';
import { repliesAiMethods } from '../public/app/replies-ai.js';
import { eventsMethods } from '../public/app/events.js';
import { sendingMethods } from '../public/app/sending.js';
import { composerAssistMethods } from '../public/app/composer-assist.js';
import { sessionMethods } from '../public/app/session.js';
import { createReliableFetch } from '../public/send-recovery.js';

const file = { size: 12, type: 'image/png' };
const reply = (id) => ({
  messageId: id,
  senderJid: 'synthetic',
  text: 'quote ' + id,
  senderName: 'sender ' + id,
  isFromMe: false,
});
const confirmed = (messageId) => Response.json({ messageId, timestamp: 12345 });

function fixture(t) {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id))
      elements.set(
        id,
        Object.assign(new EventTarget(), {
          value: '',
          focus() {},
          cloneNode() {
            // Browser cloneNode does not copy listeners.
            return Object.assign(new EventTarget(), {
              value: '',
              click: this.click,
              cloneNode: this.cloneNode,
              replaceWith: this.replaceWith,
            });
          },
          replaceWith(next) {
            elements.set(id, next);
          },
          click() {
            this.dispatchEvent(new Event('click'));
          },
        }),
      );
    return elements.get(id);
  }
  const alerts = [],
    requests = [],
    rendered = [],
    updated = [];
  for (const [key, value] of Object.entries({
    document: { getElementById: element },
    alert: (text) => alerts.push(text),
  })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() =>
      old
        ? Object.defineProperty(globalThis, key, old)
        : delete globalThis[key],
    );
  }
  const app = {
    ...sessionMethods,
    ...sendingMethods,
    ...eventsMethods,
    ...composerAssistMethods,
    currentContactId: 'one',
    chatVisit: Symbol(),
    composerSession: Symbol(),
    demoMode: false,
    replyingTo: null,
    messages: new Map(),
    conversationSettingsClient: { get: () => ({}) },
    fileToBase64: async () => 'AAAA',
    apiFetch: async (url, options) => {
      options.beforeSend();
      requests.push({ url, body: JSON.parse(options.body) });
      return confirmed('photo');
    },
    clearReply: repliesAiMethods.clearReply,
    updateReplyPreview() {
      this.updateReplyOnlyControls();
    },
    getMessageSenderJid: () => 'self',
    refreshCurrentConversationView() {
      rendered.push(this.currentContactId);
    },
    scrollToBottom() {
      rendered.push('scroll');
    },
    updateContactInList(message) {
      updated.push(message.contactId);
    },
  };
  const visit = (id) => {
    app.currentContactId = id;
    app.chatVisit = Symbol();
    app.replyingTo = null;
    app.updateReplyOnlyControls();
  };
  return { app, element, visit, alerts, requests, rendered, updated };
}

for (const [buttonId, inputId] of [
  ['attach-button', 'image-input'],
  ['camera-button', 'camera-input'],
]) {
  test(
    buttonId +
      ' keeps the picker in its chat and permits a fresh selection of the same file',
    async (t) => {
      const { app, element, visit, requests } = fixture(t);
      const button = element(buttonId);
      app.bindPhotoPicker(buttonId, inputId);
      const select = () => {
        const input = element(inputId);
        input.files = [file];
        input.value = 'fixture.png';
        input.dispatchEvent(new Event('change'));
      };
      const send = t.mock.method(app, 'sendImage');
      button.click();
      visit('two');
      visit('one');
      select();
      await send.mock.calls.at(-1).result;
      assert.equal(element(inputId).value, '');
      assert.equal(requests.length, 0);
      button.click();
      element(inputId).dispatchEvent(new Event('cancel'));
      select();
      assert.equal(send.mock.callCount(), 1);
      button.click();
      select();
      await send.mock.calls.at(-1).result;
      assert.deepEqual(
        requests.map((x) => x.body.contactId),
        ['one'],
      );
      assert.equal(element(inputId).value, '');
    },
  );
}

test('a different chat, reply, session or reply-only policy during file reading cancels the photo', async (t) => {
  const { app, visit, requests, updated } = fixture(t);
  for (const change of [
    () => visit('two'),
    () => {
      app.replyingTo = reply('second');
    },
    () => {
      app.authExpired = true;
    },
    () => {
      app.composerSession = Symbol();
    },
    () => {
      app.conversationSettingsClient.get = () => ({ replyOnly: true });
    },
  ]) {
    const read = Promise.withResolvers();
    app.fileToBase64 = () => read.promise;
    const upload = app.sendImage(file);
    change();
    read.resolve('AAAA');
    await upload;
    assert.equal(requests.length, 0);
    assert.equal(updated.length, 0);
    app.authExpired = false;
    visit('one');
  }
});

test('a selection change during duplicate protection creates neither a request nor a retry entry', async (t) => {
  const { app, visit, alerts } = fixture(t);
  const hashing = Promise.withResolvers(),
    digest = Promise.withResolvers();
  let writes = 0,
    sent = 0;
  app.apiFetch = sessionMethods.apiFetch;
  app.reliableFetch = createReliableFetch({
    cryptoImpl: {
      subtle: {
        digest: () => {
          hashing.resolve();
          return digest.promise;
        },
      },
      randomUUID: () => 'key',
    },
    storage: { getItem: () => null, setItem: () => writes++ },
    fetchImpl: async () => {
      sent++;
      return confirmed('unexpected');
    },
  });
  const uploading = app.sendImage(file);
  await hashing.promise;
  visit('two');
  digest.resolve(new ArrayBuffer(32));
  await uploading;
  assert.equal(writes, 0);
  assert.equal(sent, 0);
  assert.match(alerts[0], /not sent/);
});

test('an old response cannot clear another reply, change its controls or render in a new chat', async (t) => {
  const { app, visit, element, rendered, updated } = fixture(t);
  const first = Promise.withResolvers(),
    second = Promise.withResolvers(),
    started = Promise.withResolvers();
  app.replyingTo = reply('target');
  app.apiFetch = async (url, options) => {
    const body = JSON.parse(options.body);
    if (body.contactId === 'one') {
      started.resolve(body);
      return first.promise;
    }
    return second.promise;
  };
  const upload = app.sendImage(file);
  assert.deepEqual(await started.promise, {
    contactId: 'one',
    mediaData: 'AAAA',
    mimeType: file.type,
    caption: null,
    replyTo: 'target',
    replyToSender: 'synthetic',
    replyToText: 'quote target',
    replyToSenderName: 'sender target',
  });
  visit('two');
  app.replyingTo = reply('other');
  const next = app.sendImage(file);
  first.resolve(confirmed('first'));
  await upload;
  assert.equal(app.messages.get('one')[0].replyContext.messageId, 'target');
  assert.equal(app.messages.has('two'), false);
  assert.deepEqual(updated, ['one']);
  assert.deepEqual(rendered, []);
  assert.equal(app.replyingTo.messageId, 'other');
  assert.equal(element('camera-button').disabled, true);
  assert.equal(element('attach-button').disabled, true);
  second.resolve(confirmed('second'));
  await next;
  assert.deepEqual(rendered, ['two', 'scroll']);
  assert.equal(app.replyingTo, null);
  assert.equal(element('camera-button').disabled, false);
  assert.equal(element('attach-button').disabled, false);
});

test('new replies in the same chat survive late success and old sessions cannot repopulate the inbox', async (t) => {
  const { app, updated, rendered } = fixture(t);
  for (const sessionChanges of [false, true]) {
    const pending = Promise.withResolvers(),
      started = Promise.withResolvers();
    app.apiFetch = async () => {
      started.resolve();
      return pending.promise;
    };
    app.replyingTo = reply('sent');
    const sending = app.sendImage(file);
    await started.promise;
    app.replyingTo = reply('new');
    if (sessionChanges) {
      app.composerSession = Symbol();
      app.messages.clear();
    }
    pending.resolve(confirmed('one'));
    await sending;
    assert.equal(app.replyingTo.messageId, 'new');
    assert.equal(app.messages.size, sessionChanges ? 0 : 1);
  }
  assert.deepEqual(updated, ['one']);
  assert.deepEqual(rendered, ['one', 'scroll']);
});

test('validation, demo and failed requests preserve privacy and restore controls', async (t) => {
  const { app, requests, element, alerts } = fixture(t);
  await app.sendImage({ ...file, size: 16 * 1024 * 1024 + 1 });
  await app.sendImage({ ...file, type: 'application/pdf' });
  assert.equal(alerts.length, 2);
  app.demoMode = true;
  await app.sendImage(file);
  app.demoMode = false;
  assert.equal(requests.length, 0);
  app.replyingTo = reply('retain');
  app.apiFetch = async () => {
    throw Error('PRIVATE_FIXTURE');
  };
  await app.sendImage(file);
  assert.equal(alerts.length, 3);
  assert.equal(app.replyingTo.messageId, 'retain');
  assert.doesNotMatch(alerts.join(' '), /PRIVATE_FIXTURE/);
  assert.equal(element('attach-button').disabled, false);
  assert.equal(element('camera-button').disabled, false);
});

test('a late selection or cancellation from the previous picker has no power over the next one', async (t) => {
  const { app, element, visit, requests } = fixture(t);
  app.bindPhotoPicker('attach-button', 'image-input');
  const button = element('attach-button');
  button.click();
  const first = element('image-input');
  visit('two');
  button.click();
  const second = element('image-input');
  const send = t.mock.method(app, 'sendImage');
  first.files = [file];
  first.dispatchEvent(new Event('change'));
  first.dispatchEvent(new Event('cancel'));
  assert.equal(send.mock.callCount(), 0);
  second.files = [file];
  second.dispatchEvent(new Event('change'));
  await send.mock.calls[0].result;
  assert.deepEqual(
    requests.map((x) => x.body.contactId),
    ['two'],
  );
});

test('selecting then clearing a reply invalidates the unquoted photo being prepared', async (t) => {
  const { app, requests } = fixture(t);
  const loading = Promise.withResolvers();
  app.fileToBase64 = () => loading.promise;
  const pending = app.sendImage(file);
  app.replyingTo = reply('temporary');
  app.clearReply();
  loading.resolve('AAAA');
  await pending;
  assert.equal(requests.length, 0);
});

test('selecting a new reply in the same chat enables a separate upload', async (t) => {
  const { app, element } = fixture(t);
  const pending = Promise.withResolvers(),
    started = Promise.withResolvers();
  app.replyingTo = reply('first');
  app.apiFetch = async () => {
    started.resolve();
    return pending.promise;
  };
  const first = app.sendImage(file);
  await started.promise;
  app.replyingTo = reply('new');
  app.updateReplyOnlyControls();
  assert.equal(element('attach-button').disabled, false);
  app.apiFetch = async () => confirmed('second');
  await app.sendImage(file);
  pending.resolve(confirmed('first'));
  await first;
  assert.deepEqual(
    app.messages
      .get('one')
      .map((m) => m.replyContext.messageId)
      .sort(),
    ['first', 'new'],
  );
});

test('a late confirmation saves the photo without scrolling a later visit to the same chat', async (t) => {
  const { app, visit, updated, rendered } = fixture(t);
  const response = Promise.withResolvers(),
    started = Promise.withResolvers();
  app.apiFetch = async () => {
    started.resolve();
    return response.promise;
  };
  const upload = app.sendImage(file);
  await started.promise;
  visit('two');
  visit('one');
  response.resolve(confirmed('photo'));
  await upload;
  assert.equal(app.messages.get('one')[0].id, 'photo');
  assert.deepEqual(updated, ['one']);
  assert.deepEqual(rendered, []);
});

test('an aborted confirmation after transmission is never reported as a cancelled selection', async (t) => {
  const { app, alerts } = fixture(t);
  app.apiFetch = async () => ({
    ok: true,
    json: async () => {
      throw new DOMException('Interrupted', 'AbortError');
    },
  });
  await app.sendImage(file);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /could not confirm photo delivery/i);
  assert.doesNotMatch(alerts[0], /not sent|select the photo/i);
});
