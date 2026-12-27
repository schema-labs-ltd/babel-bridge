import { rememberReading } from './conversation-scroll.js?v=20261227-dialog';
import { ignoreShortcut } from './keyboard.js';
import {
  canSearch,
  checkContext,
  checkPage,
  contextTarget,
  splitMatch,
  readSaved,
} from './saved-search-data.js?v=20261226-match';

const labels = {
  original: 'Original',
  translation: 'Translation',
  caption: 'Caption',
  translatedCaption: 'Translated caption',
};
const media = {
  image: 'Photo',
  video: 'Video',
  document: 'Document',
  audio: 'Audio',
  sticker: 'Sticker',
  location: 'Location',
  contact: 'Contact',
  poll: 'Poll',
  text: 'Text',
};
const when = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

function node(tag, text, style) {
  const item = document.createElement(tag);
  item.textContent = text;
  if (style) item.className = style;
  return item;
}

// Build only text nodes, even when the search phrase or message looks like HTML.
function highlighted(tag, text, query, style) {
  const parts = query && splitMatch(text, query);
  if (!parts) return node(tag, text, style);
  const [before, match, after] = parts;
  const item = node(tag, '', style);
  item.append(before, node('mark', match), after);
  return item;
}

function hitButton(hit, name, query) {
  const button = node('button', '', 'saved-hit');
  button.type = 'button';
  button.append(
    node('strong', name),
    highlighted('span', hit.excerpt, query, 'saved-excerpt'),
    node('small', labels[hit.source] + ' · ' + when.format(hit.timestamp)),
  );
  return button;
}

function messageLine(row, name, query) {
  const line = node('article', '');
  const speaker = row.isFromMe ? 'You' : row.senderName || name;
  line.append(node('strong', speaker));
  if (query) {
    line.setAttribute('aria-current', 'true');
    line.tabIndex = -1;
    line.append(node('span', 'Match', 'saved-match'));
  }
  if (row.kind !== 'text') line.append(node('small', media[row.kind]));
  if (row.originalText) line.append(highlighted('p', row.originalText, query));
  if (row.translatedText && row.translatedText !== row.originalText)
    line.append(
      node('small', 'Translation'),
      highlighted('p', row.translatedText, query, 'saved-translation'),
    );
  line.append(node('small', when.format(row.timestamp)));
  return line;
}

const prompt = 'Enter a phrase to search messages saved across all chats.';

export function bindSavedSearch(app) {
  const launch = document.getElementById('saved-search-open');
  if (!launch || app.savedSearch) return;
  const dialog = document.createElement('dialog');
  dialog.id = 'saved-search';
  dialog.setAttribute('aria-labelledby', 'saved-search-heading');
  dialog.innerHTML = `
    <header><h2 id="saved-search-heading">Search messages</h2>
      <button type="button" id="saved-search-close">Close</button></header>
    <form autocomplete="off">
      <input id="saved-search-query" aria-label="Message text" placeholder="Words or phrase" autocomplete="off" spellcheck="false" autocapitalize="off" enterkeyhint="search">
      <button type="button" id="saved-search-clear">Clear</button>
      <button class="saved-primary" type="submit">Search</button>
    </form>
    <nav hidden aria-label="Message context">
      <button id="saved-search-back">Back to results</button>
      <button id="saved-search-chat" class="saved-primary" hidden>Open chat</button>
    </nav>
    <p role="status" tabindex="-1" id="saved-search-status"></p>
    <button id="saved-search-retry" hidden>Try again</button>
    <div id="saved-search-results"></div>
    <div id="saved-search-context" hidden></div>
    <button id="saved-search-older" hidden>Search older</button>`;
  document.body.append(dialog);
  const get = (selector) => dialog.querySelector(selector);
  const form = get('form'),
    input = get('input'),
    nav = get('nav');
  const status = get('#saved-search-status'),
    retry = get('#saved-search-retry');
  const results = get('#saved-search-results'),
    context = get('#saved-search-context');
  const older = get('#saved-search-older'),
    back = get('#saved-search-back'),
    chat = get('#saved-search-chat');

  const ids = new Set();
  const chats = new Set();
  let session,
    request,
    query = '',
    cursor = null,
    selected = null;
  const contact = (id) => app.contacts.find((c) => c.id === id);
  const ready = () => dialog.open && canSearch(app, session);
  const describe = () =>
    ids.size
      ? ids.size +
        (ids.size === 1 ? ' match' : ' matches') +
        (cursor ? ' · More messages to search' : '')
      : cursor
        ? 'No matches yet. Search older messages to continue.'
        : 'No messages matched this phrase.';
  function stop() {
    request?.controller.abort();
    request = null;
    retry.hidden = true;
    older.disabled = false;
  }
  function showResults() {
    stop();
    form.hidden = results.hidden = false;
    context.hidden = nav.hidden = chat.hidden = true;
    context.replaceChildren();
    older.hidden = !cursor;
  }
  function reset(message = '') {
    query = '';
    cursor = selected = null;
    ids.clear();
    chats.clear();
    results.replaceChildren();
    showResults();
    status.textContent = message;
  }
  // A single mobile Back entry contains no query, chat or message data.
  // Reopening during history.back() waits for its pop before marking again.
  let returnFocus, restorePlace;
  let returning = false;
  let mobile = false;
  function markOpen() {
    if (mobile && !returning && !history.state?.savedSearch)
      history.pushState({ savedSearch: true }, '');
  }
  function close(replacing = false) {
    if (!session && !dialog.open) return false;
    session?.signal.removeEventListener('abort', close);
    session = null;
    input.value = '';
    reset();
    dialog.close();
    // The inbox can be hidden by a phone chat, including after rotation.
    const menu = document.getElementById('chat-menu-button');
    for (const control of [returnFocus, menu, launch]) {
      if (!control?.isConnected || control === document.body) continue;
      control.focus({ preventScroll: true });
      if (document.activeElement === control) break;
    }
    returnFocus = null;
    restorePlace?.();
    restorePlace = null;
    if (!returning && history.state?.savedSearch) {
      if (replacing === true) return true;
      returning = true;
      history.back();
    }
    return false;
  }
  function stale() {
    reset('Messages changed. Search again for current results.');
    input.focus();
  }
  function changed(id) {
    if (!dialog.open || (!request && !ids.size && !cursor)) return;
    if (!id || ids.has(id) || selected?.neighbors.has(id)) return stale();
    request?.changes.add(id);
  }
  // A long original can put the matching translation far outside the pane.
  // On rotation, follow the phrase only if the reader hasn't scrolled away.
  context.addEventListener('scroll', () => {
    if (
      !selected?.anchor ||
      selected.width !== context.clientWidth ||
      selected.height !== context.clientHeight
    )
      return;
    const view = context.getBoundingClientRect();
    const row = selected.anchor.getBoundingClientRect();
    selected.follow = row.bottom > view.top && row.top < view.bottom;
  });
  function keepInView(opening = false) {
    if (!dialog.open) return;
    const list = selected ? context : results;
    const item = selected ? selected.anchor : document.activeElement;
    if (!item || !list.contains(item)) return;
    if (selected) {
      selected.width = list.clientWidth;
      selected.height = list.clientHeight;
      if (!selected.follow) return;
    }
    const view = list.getBoundingClientRect();
    const row = item.getBoundingClientRect();
    const visible =
      Math.min(view.bottom, row.bottom) - Math.max(view.top, row.top);
    // Preserve the saved offset in the list unless the result is out of view.
    const needed = selected ? row.height : Math.min(44, row.height);
    if (opening || visible + 0.5 < Math.min(needed, view.height))
      item.scrollIntoView({
        block: row.height > view.height ? 'start' : 'center',
      });
  }
  const resized = () => keepInView();
  if (typeof ResizeObserver !== 'undefined') {
    const observer = new ResizeObserver(resized);
    observer.observe(results);
    observer.observe(context);
  } else window.addEventListener('resize', resized);

  function backToResults() {
    if (!selected) return close();
    const { button, top } = selected;
    selected = null;
    showResults();
    status.textContent = describe();
    results.scrollTop = top;
    button.focus({ preventScroll: true });
    keepInView();
  }

  async function load() {
    const moveFocus = [older, retry].includes(document.activeElement);
    stop();
    if (!ready()) {
      status.textContent = 'Connect and load your chats before searching.';
      return;
    }
    const op = { controller: new AbortController(), changes: new Set() };
    request = op;
    const current = () => request === op && ready();
    const target = selected && contextTarget(selected.hit, query);
    older.disabled = true;
    status.textContent = target
      ? 'Loading nearby messages…'
      : cursor
        ? 'Searching older messages…'
        : 'Searching messages…';
    // Retry disappears and Search older is disabled during the request.
    if (moveFocus) (target ? back : status).focus({ preventScroll: true });
    try {
      const data = await readSaved(
        app,
        op.controller.signal,
        target ? '/api/message-context' : '/api/message-search',
        target || (cursor ? { query, cursor } : { query }),
      );
      if (!current() || data === undefined) return;
      if (target) {
        if (data === null || !contact(target.contactId)) {
          status.textContent =
            'This message changed or is no longer available.';
          return;
        }
        checkContext(data, target);
        if (data.messages.some((m) => op.changes.has(m.messageId)))
          return stale();
        const name = app.getContactDisplayName(contact(target.contactId));
        const lines = data.messages.map((m) =>
          messageLine(m, name, m.messageId === target.messageId ? query : ''),
        );
        selected.neighbors = new Set(data.messages.map((m) => m.messageId));
        context.append(...lines);
        if (data.earlierIncomplete)
          context.prepend(
            node('p', 'Some earlier messages could not be shown.'),
          );
        if (data.laterIncomplete)
          context.append(node('p', 'Some later messages could not be shown.'));
        status.textContent = name + ' · Saved messages';
        chat.hidden = false;
        const match = context.querySelector('[aria-current]');
        const translated = ['translation', 'translatedCaption'].includes(
          selected.hit.source,
        );
        // Prefer the field from the result. The translation may have changed
        // since the search, and identical fields are only displayed once.
        selected.anchor =
          (translated && match.querySelector('.saved-translation mark')) ||
          match.querySelector('mark') ||
          match;
        selected.follow = true;
        match.focus({ preventScroll: true });
        keepInView(true);
      } else {
        checkPage(data, cursor, ids);
        if (
          data.matches.some(
            (hit) => op.changes.has(hit.messageId) || !contact(hit.contactId),
          )
        )
          return stale();
        const buttons = data.matches.map((hit) => {
          const button = hitButton(
            hit,
            app.getContactDisplayName(contact(hit.contactId)),
            query,
          );
          button.addEventListener('click', () => {
            if (!ready() || !results.contains(button)) return;
            stop();
            selected = {
              button,
              hit,
              top: results.scrollTop,
              neighbors: new Set(),
            };
            form.hidden = results.hidden = older.hidden = true;
            context.hidden = nav.hidden = false;
            back.focus();
            void load();
          });
          return button;
        });
        for (const hit of data.matches) {
          ids.add(hit.messageId);
          chats.add(hit.contactId);
        }
        results.append(...buttons);
        cursor = data.nextCursor;
        older.hidden = !cursor;
        older.disabled = false;
        status.textContent = describe();
        (buttons[0] || (cursor ? older : input)).focus();
      }
    } catch {
      if (!current()) return;
      status.textContent = target
        ? 'Could not load nearby messages.'
        : 'Could not search messages.';
      retry.hidden = false;
      retry.focus();
    } finally {
      if (current()) request = null;
    }
  }

  function open(trigger) {
    if (dialog.open) return;
    returnFocus = trigger;
    restorePlace = rememberReading(
      app,
      document.getElementById('messages-list'),
    );
    session = app.avatarSession;
    session?.signal.addEventListener('abort', close);
    reset(prompt);
    dialog.showModal();
    // Keep ownership across rotation, including a phone opened in landscape.
    mobile = app.isMobile() || window.matchMedia('(pointer: coarse)').matches;
    markOpen();
    input.focus();
  }
  launch.addEventListener('click', () => open(launch));
  input.addEventListener('input', () => reset(input.value ? '' : prompt));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    reset();
    query = input.value.trim();
    if (!query || [...query].length > 120) {
      status.textContent = 'Enter between 1 and 120 characters.';
      input.focus();
      return;
    }
    void load();
  });
  get('#saved-search-clear').addEventListener('click', () => {
    input.value = '';
    reset(prompt);
    input.focus();
  });
  get('#saved-search-close').addEventListener('click', close);
  back.addEventListener('click', backToResults);
  retry.addEventListener('click', load);
  older.addEventListener('click', load);
  chat.addEventListener('click', () => {
    const id = selected?.hit.contactId;
    if (!ready() || chat.hidden || !contact(id)) return stale();
    void app.selectContact(id);
  });
  // A disabled or hidden button can briefly leave focus on the document.
  // Keep global shortcuts out of the underlying workspace in that case too.
  document.addEventListener(
    'keydown',
    (event) => {
      if (!dialog.open) return;
      event.stopPropagation();
      if (ignoreShortcut(event)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        backToResults();
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k')
        event.preventDefault();
    },
    true,
  );
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    backToResults();
  });
  dialog.addEventListener('close', () => {
    if (!dialog.open) close();
  });
  app.savedSearch = {
    open,
    close,
    changed,
    contactsChanged() {
      if (dialog.open && [...chats].some((id) => !contact(id))) stale();
    },
    popstate() {
      if (returning) returning = false;
      else if (dialog.open) backToResults();
      else return !!history.state?.savedSearch;
      if (dialog.open) markOpen();
      return true;
    },
  };
}
