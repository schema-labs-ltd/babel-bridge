import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chatGptStatusText,
  setupChatGptSignIn,
} from '../public/chatgpt-signin.js';

test('signed-out status says which credential text AI uses', () => {
  assert.match(
    chatGptStatusText({
      available: true,
      signedIn: false,
      apiKeyConfigured: true,
    }),
    /API key/,
  );
  assert.match(
    chatGptStatusText({
      available: true,
      signedIn: false,
      apiKeyConfigured: false,
    }),
    /Sign in/,
  );
  assert.match(chatGptStatusText({ available: false }), /isn’t available/);
});

test('signed-in status names the account and the voice note limit', () => {
  const withKey = chatGptStatusText({
    available: true,
    signedIn: true,
    email: 'a@example.com',
    apiKeyConfigured: true,
  });
  assert.match(withKey, /a@example\.com/);
  assert.match(withKey, /still use the server’s API key/);
  const withoutKey = chatGptStatusText({
    available: true,
    signedIn: true,
    apiKeyConfigured: false,
  });
  assert.match(withoutKey, /need an OpenAI API key/);
});

const sol = { slug: 'gpt-6.1-sol', displayName: 'Sol' };
const luna = { slug: 'gpt-6.1-luna', displayName: 'Luna' };
const signedIn = {
  available: true,
  signedIn: true,
  model: sol.slug,
  models: [sol, luna],
};
const signedOut = { available: true, signedIn: false };

async function setup(t, initial, respond) {
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) {
      const listeners = {};
      elements.set(id, {
        id,
        hidden: false,
        disabled: false,
        value: '',
        textContent: '',
        children: [],
        addEventListener: (type, fn) => {
          listeners[type] = fn;
        },
        dispatch: (type, event) => listeners[type]?.(event),
        replaceChildren(...children) {
          this.children = children;
        },
      });
    }
    return elements.get(id);
  };
  globalThis.document = {
    getElementById: element,
    createElement: () => ({ value: '', textContent: '' }),
  };
  t.after(() => {
    delete globalThis.document;
  });
  const requests = [];
  const chatGpt = setupChatGptSignIn({
    async apiFetch(path, { method = 'GET', body }) {
      requests.push([method, path]);
      if (path === '/api/chatgpt') return Response.json(initial);
      return respond(body);
    },
  });
  await chatGpt.refresh();
  assert.deepEqual(requests, [['GET', '/api/chatgpt']]);
  return {
    requests,
    select: element('chatgpt-model-select'),
    refresh: element('chatgpt-refresh-models'),
    message: element('chatgpt-error'),
    account: element('chatgpt-signed-in'),
    signOut: element('chatgpt-sign-out'),
  };
}

test('choosing a ChatGPT model saves the chosen model, not the previous one', async (t) => {
  const { select, requests } = await setup(t, signedIn, (body) =>
    Response.json({ ...signedIn, model: JSON.parse(body).model }),
  );
  assert.equal(select.value, sol.slug);
  select.value = luna.slug;
  select.dispatch('change', { target: select });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(requests[1], ['PUT', '/api/chatgpt/model']);
  assert.equal(select.value, luna.slug);
});

test('refreshing adds new models and keeps the chosen model selected', async (t) => {
  const nova = { slug: 'nova', displayName: 'Nova' };
  const { refresh, select, message, requests, account } = await setup(
    t,
    signedIn,
    () => Response.json({ ...signedIn, models: [nova, sol, luna] }),
  );
  assert.equal(account.hidden, false);
  const pending = refresh.dispatch('click');
  assert.equal(refresh.disabled, true);
  assert.equal(select.disabled, true);
  assert.match(message.textContent, /Refreshing/);
  await pending;
  assert.deepEqual(requests.slice(1), [
    ['POST', '/api/chatgpt/models/refresh'],
  ]);
  assert.deepEqual(
    select.children.map((option) => option.textContent),
    ['Nova', 'Sol', 'Luna'],
  );
  assert.equal(select.value, sol.slug);
  assert.equal(refresh.disabled, false);
  assert.equal(select.disabled, false);
  assert.equal(message.hidden, true);
});

test('refresh explains when the server falls back to the first remaining model', async (t) => {
  const { refresh, select, message } = await setup(t, signedIn, () =>
    Response.json({ ...signedIn, models: [luna], model: luna.slug }),
  );
  await refresh.dispatch('click');
  assert.equal(select.value, luna.slug);
  assert.equal(message.hidden, false);
  assert.match(message.textContent, /no longer available.*first listed model/);
});

test('failed refresh shows the server error without changing the list or selection', async (t) => {
  const { refresh, select, message } = await setup(
    t,
    { ...signedIn, model: luna.slug },
    () =>
      Response.json({ error: 'Model service unavailable' }, { status: 502 }),
  );
  await refresh.dispatch('click');
  assert.equal(message.hidden, false);
  assert.equal(message.textContent, 'Model service unavailable');
  assert.deepEqual(
    select.children.map((option) => option.value),
    [sol.slug, luna.slug],
  );
  assert.equal(select.value, luna.slug);
  assert.equal(refresh.disabled, false);
  assert.equal(select.disabled, false);
});

test('signing out hides the account controls including model refresh', async (t) => {
  const { signOut, account, requests } = await setup(t, signedIn, () =>
    Response.json({ ...signedOut, revocationConfirmed: true }),
  );
  await signOut.dispatch('click');
  assert.deepEqual(requests[1], ['POST', '/api/chatgpt/sign-out']);
  assert.equal(account.hidden, true);
});
