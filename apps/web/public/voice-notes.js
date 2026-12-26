import { setupVoiceRecorder } from './voice-recorder.js?v=20261226-voice';
export { voicePayload } from './voice-recorder.js?v=20261226-voice';

// Translation previews stay separate from the send action. Prepared IDs survive HTTP retries.
export const VOICE_OPTIONS = [
  ['auto', 'Automatic · match pitch'],
  ['masculine', 'Masculine'],
  ['feminine', 'Feminine'],
  ['neutral', 'Neutral'],
];
export function setupVoiceNotes(app) {
  const demoPreferences = new Map();
  const api = async (path, body, method = 'POST', options = {}) => {
    if (app.demoMode) {
      if (path.startsWith('/api/voice/settings/')) {
        if (body) demoPreferences.set(path, body);
        return demoPreferences.get(path) || { voice: 'auto' };
      }
      throw new Error(
        'Connect a backend to translate and send real voice notes.',
      );
    }
    const response = await app.apiFetch(path, {
      ...options,
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.status === 404)
      throw new Error(
        'This server needs the voice-note update. Update the backend, then retry.',
      );
    const value = await response.json();
    if (!response.ok)
      throw new Error(
        value.error || 'Voice operation failed. Please try again.',
      );
    return value;
  };
  const el = (tag, text, cls) => {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  };
  const button = (text, action) => {
    const node = el('button', text, 'voice-button');
    node.type = 'button';
    node.onclick = action;
    return node;
  };
  const audio = (encoded, label) => {
    const box = el('div');
    box.append(el('p', label));
    const player = el('audio');
    player.controls = true;
    player.preload = 'metadata';
    player.src = `data:audio/mpeg;base64,${encoded}`;
    player.setAttribute('aria-label', label);
    player.onplay = () =>
      document.querySelectorAll('audio').forEach((other) => {
        if (other !== player) other.pause();
      });
    box.append(player);
    return box;
  };
  async function preference(container, scope) {
    const box = el('div', null, 'voice-preference');
    const label = el(
      'label',
      scope === 'outgoing'
        ? 'My translated voice '
        : 'Contact’s translated voice ',
    );
    const select = el('select');
    for (const [value, title] of VOICE_OPTIONS) {
      const option = el('option', title);
      option.value = value;
      select.append(option);
    }
    label.append(select);
    box.append(
      label,
      el(
        'p',
        'Automatic approximately matches vocal pitch; uncertain recordings use a neutral voice.',
        'voice-hint',
      ),
    );
    const status = el('p', '', 'voice-hint');
    status.setAttribute('role', 'status');
    box.append(status);
    container.prepend(box);
    select.disabled = true;
    try {
      select.value = (
        await api(
          `/api/voice/settings/${encodeURIComponent(scope)}`,
          undefined,
          'GET',
        )
      ).voice;
      select.disabled = false;
    } catch (error) {
      status.textContent = error.message;
    }
    const sampleBox = el('div');
    const previewVoice = button('Preview voice', async () => {
      previewVoice.disabled = select.disabled = true;
      try {
        const result = await api(
          `/api/voice/sample/${encodeURIComponent(select.value)}`,
        );
        sampleBox.replaceChildren(
          audio(
            result.audioData,
            select.value === 'auto'
              ? 'Neutral fallback sample · AI-generated'
              : 'Voice sample · AI-generated',
          ),
        );
      } catch (error) {
        status.textContent = error.message;
      } finally {
        previewVoice.disabled = select.disabled = false;
      }
    });
    box.append(previewVoice, sampleBox);
    select.onchange = async () => {
      sampleBox.querySelectorAll('audio').forEach((player) => player.pause());
      sampleBox.replaceChildren();
      select.disabled = true;
      try {
        await api(
          `/api/voice/settings/${encodeURIComponent(scope)}`,
          { voice: select.value },
          'PUT',
        );
        status.textContent = 'Voice saved';
        window.dispatchEvent(
          new CustomEvent('voice-preference-saved', { detail: scope }),
        );
      } catch (error) {
        status.textContent = error.message;
      } finally {
        select.disabled = false;
      }
    };
  }
  function preview(container, note) {
    if (note.isTranslated === false) {
      container.replaceChildren(
        el('h4', 'Original recording ready'),
        audio(note.audioData, 'Original voice note'),
      );
      return;
    }
    container.replaceChildren(
      el('h4', `Translated into ${note.targetLanguage}`),
      el('p', 'AI-generated voice', 'voice-hint'),
      audio(note.audioData, 'Translated voice'),
      audio(note.originalData, 'Original recording'),
    );
    const details = el('details');
    details.append(
      el('summary', 'Review transcript'),
      el('p', note.transcript),
      el('p', note.translation),
    );
    container.append(details);
    if (note.originalFollowUp)
      container.append(
        el(
          'p',
          'Your original recording will follow the translation.',
          'voice-hint',
        ),
      );
  }
  setupVoiceRecorder(app, { el, button, api, preference, preview });

  window.addEventListener('voice-preference-saved', (event) => {
    if (event.detail !== app.currentContactId) return;
    document.querySelectorAll('.message-audio').forEach((node) => {
      node.hidden = false;
      delete node.dataset.voiceMounted;
      if (node.nextElementSibling?.classList.contains('voice-inline'))
        node.nextElementSibling.remove();
    });
  });
  app.translateVoiceMessage = (id) => {
    const action = [
      ...document.querySelectorAll('button.voice-translate-action'),
    ].find((button) => button.dataset.voiceMessageId === id);
    if (action && !action.disabled) action.click();
  };
  const readyIDs = new Set();
  window.addEventListener('voice-ready', (event) => {
    readyIDs.add(event.detail);
    for (const btn of document.querySelectorAll(
      'button.voice-translate-action',
    )) {
      if (btn.dataset.voiceMessageId === event.detail && !btn.disabled)
        btn.click();
    }
  });
  // Mount on actual message IDs, including lazy-loaded audio. Observer does not perform AI requests.
  const scan = () => {
    document.querySelectorAll('.message-audio').forEach((node) => {
      if (node.dataset.voiceMounted === 'true') return;
      const owner = node.closest('[data-message-id]');
      const id = owner?.dataset.messageId;
      if (!id || owner.querySelector('.voice-translate-action')) return;
      node.dataset.voiceMounted = 'true';
      const box = el('div', null, 'voice-inline');
      const translate = button('Translate voice', async () => {
        status.textContent = '';
        translate.disabled = true;
        translate.textContent = 'Translating voice…';
        try {
          const note = await api(
            `/api/voice/translate/${encodeURIComponent(id)}`,
          );
          preview(box, note);
          node.hidden = true;
        } catch (error) {
          translate.disabled = false;
          translate.textContent = 'Retry voice translation';
          status.textContent = error.message;
        }
      });
      translate.classList.add('voice-translate-action');
      translate.dataset.voiceMessageId = id;
      const status = el('p', '', 'voice-hint');
      status.setAttribute('role', 'status');
      box.append(translate, status);
      node.after(box);
      // Keep a marker after the preview replaces its button.
      box.classList.add('voice-translate-action');
      const message = [...app.messages.values()]
        .flat()
        .find((message) => message.id === id);
      if (readyIDs.has(id) || message?.isTranslated) translate.click();
    });
  };
  new MutationObserver(scan).observe(
    document.getElementById('messages-list') || document.body,
    { childList: true, subtree: true },
  );
  scan();
  for (const [id, getScope] of [
    ['settings-modal', () => app.settingsContactId],
    ['appearance-modal', () => 'outgoing'],
  ]) {
    const modal = document.getElementById(id);
    if (!modal) continue;
    new MutationObserver(() => {
      if (modal.classList.contains('hidden')) {
        modal.querySelectorAll('audio').forEach((player) => player.pause());
        return;
      }
      const scope = getScope();
      if (!scope) return;
      modal.dataset.voiceScope = scope;
      modal.querySelector('.voice-preference')?.remove();
      preference(modal.querySelector('.modal-body'), scope);
    }).observe(modal, { attributes: true, attributeFilter: ['class'] });
  }
}
