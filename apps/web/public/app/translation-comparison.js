import {
  conversationPoint,
  sameConversation,
} from './conversation-context.js?v=20261220-quote';
import { rememberReading } from './conversation-scroll.js?v=20261227-dialog';
import { ignoreShortcut } from './keyboard.js';

function available(...values) {
  return values.find((value) => typeof value === 'string' && value.trim());
}

// Preserve the exact strings (including leading spaces and newlines) for copy.
// An outgoing message can show either the draft or what was sent as its primary text.
export function translationVersions(message) {
  if (!message || !(message.isTranslated || message.is_translated)) return null;
  const content = message.content ?? {};
  const kind = String(
    content.type || message.contentType || message.content_type || '',
  ).toLowerCase();
  if (['revoked', 'deleted', 'protocol', 'reaction'].includes(kind))
    return null;
  const outgoing = Boolean(message.isFromMe || message.is_from_me);
  const caption = Boolean(available(content.caption));
  const voice = kind === 'audio' || kind === 'voice';
  const translated = available(message.translatedText, message.translated_text);
  const stored = available(content.caption, content.body, content.text);
  // An outgoing echo may contain just the translated body. It isn't a draft.
  const original = available(
    message.originalText,
    message.original_text,
    outgoing && stored === translated ? undefined : stored,
  );
  const delivery = message.deliveryStatus ?? message.delivery_status;
  const sent = outgoing && delivery !== 'uncertain' && delivery !== 'sending';
  if (!original && !translated) return null;
  const language = available(message.sourceLanguage, message.source_language);
  const draftFirst =
    outgoing &&
    !(content.showTranslatedPrimary || content.show_translated_primary);
  const versions = [
    {
      label: voice
        ? 'Original transcript'
        : caption
          ? 'Original caption'
          : outgoing
            ? 'Original draft'
            : 'Original message',
      language: outgoing ? undefined : language,
      text: original,
    },
    {
      label: voice
        ? 'Translated transcript'
        : caption
          ? 'Translated caption'
          : sent
            ? 'Sent translation'
            : 'Translation',
      language: outgoing ? language : undefined,
      text: translated,
    },
  ];
  return draftFirst ? versions : versions.reverse();
}

function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(text) {
  const node = element('button', text);
  node.type = 'button';
  return node;
}

export function compareTranslation(app, trigger) {
  const row = trigger.closest('.message');
  const list = document.getElementById('messages-list');
  if (
    !list ||
    !row ||
    row.parentElement !== list ||
    !app.currentContactId ||
    app.authExpired
  )
    return;
  const point = conversationPoint(app, row);
  function read() {
    if (!sameConversation(app, point)) return null;
    const messages = point.topic
      ? app.topics.messages
      : app.messages.get(point.contact);
    const message = messages?.find(
      (item) =>
        item.id === point.id &&
        (item.contactId ?? item.contact_id) === point.contact,
    );
    return translationVersions(message);
  }
  const versions = read();
  if (!versions) return;
  app.translationComparison?.close();
  const restorePlace = rememberReading(app, list);
  const dialog = element('dialog');
  dialog.id = 'translation-comparison';
  dialog.setAttribute('aria-labelledby', 'translation-comparison-title');
  const title = element('h2', 'Message translation');
  title.id = 'translation-comparison-title';
  const header = element('header');
  const done = button('Close');
  header.append(title, done);
  const body = element('div');
  body.className = 'comparison-body';
  body.tabIndex = 0;
  body.setAttribute('role', 'region');
  body.setAttribute('aria-label', 'Message versions');
  const status = element('div');
  status.setAttribute('role', 'status');
  dialog.append(header, body, status);

  const session = app.avatarSession;
  const controls = [];
  let copying = false;
  let closed = false;
  const observer = new MutationObserver(check);
  function currentTrigger() {
    if (!sameConversation(app, point)) return null;
    for (const entry of list.children) {
      if (entry.dataset.messageId === point.id)
        return entry.querySelector(
          '[data-message-action="compare-translation"]',
        );
    }
    return null;
  }
  function close() {
    if (closed) return;
    closed = true;
    observer.disconnect();
    session?.signal.removeEventListener('abort', close);
    if (app.translationComparison?.close === close)
      app.translationComparison = null;
    dialog.close();
    dialog.remove();
    dialog.replaceChildren();
    if (session?.signal.aborted) return;
    const target = currentTrigger();
    if (!target) return;
    restorePlace?.();
    // If the screen stayed rotated, the original offset might now be
    // outside the conversation. Keep the action reachable in that case.
    const clip = list.getBoundingClientRect();
    const bounds = target.getBoundingClientRect();
    if (bounds.bottom <= clip.top || bounds.top >= clip.bottom)
      target.scrollIntoView({ block: 'nearest' });
    target.focus({ preventScroll: true });
  }
  function check() {
    if (closed) return false;
    const current = read();
    if (
      !current ||
      !currentTrigger() ||
      versions.some(
        ({ label, language, text }, i) =>
          label !== current[i].label ||
          language !== current[i].language ||
          text !== current[i].text,
      )
    ) {
      close();
      return false;
    }
    return true;
  }

  for (const { label, language, text } of versions) {
    const section = element('section');
    const bar = element('div');
    const heading = element('h3', label);
    if (language) heading.append(element('bdi', language));
    bar.append(heading);
    const value = element('p', text ?? 'Text unavailable.');
    value.dir = 'auto';
    if (text) {
      const copy = button('Copy');
      copy.setAttribute('aria-label', 'Copy ' + label.toLowerCase());
      controls.push(copy);
      copy.addEventListener('click', async () => {
        if (copying || !check()) return;
        copying = true;
        status.textContent = '';
        for (const control of controls)
          control.setAttribute('aria-disabled', 'true');
        try {
          await navigator.clipboard.writeText(text);
          if (check()) status.textContent = label + ' copied.';
        } catch {
          if (check())
            status.textContent =
              'Couldn’t copy. Select the text and copy it manually.';
        } finally {
          copying = false;
          for (const control of controls)
            control.removeAttribute('aria-disabled');
        }
      });
      bar.append(copy);
    }
    section.append(bar, value);
    body.append(section);
  }
  done.addEventListener('click', close);
  dialog.addEventListener('close', close);
  dialog.addEventListener('keydown', (event) => {
    event.stopPropagation();
    if (ignoreShortcut(event)) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k')
      event.preventDefault();
  });
  app.translationComparison = {
    close,
    changed(id) {
      if (!id || id === point.id) close();
    },
  };
  session?.signal.addEventListener('abort', close);
  observer.observe(list, { childList: true });
  document.body.append(dialog);
  dialog.showModal();
  done.focus({ preventScroll: true });
}
