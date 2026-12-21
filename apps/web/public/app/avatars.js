// Rows have different heights. Find the viewport in the current list without
// measuring every contact on each scroll. Include one neighbour on each side.
export function nearbyRows(rows, top, bottom) {
  if (bottom <= top) return [];
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (rows[mid].getBoundingClientRect().bottom <= top) low = mid + 1;
    else high = mid;
  }
  if (low === rows.length || rows[low].getBoundingClientRect().top >= bottom)
    return [];
  const nearby = [];
  for (let i = Math.max(low - 1, 0); i < rows.length; i++) {
    const row = rows[i];
    nearby.push(row);
    if (row.getBoundingClientRect().top >= bottom) break;
  }
  return nearby;
}

function paint(avatar, url) {
  const initial = avatar?.firstElementChild;
  if (!initial || initial.tagName !== 'SPAN') return;
  const image = document.createElement('img');
  image.alt = '';
  image.dataset.avatarFallback = initial.textContent;
  image.src = url;
  // Keep the fold mark inside a group's avatar.
  initial.replaceWith(image);
}

function restoreInitial(image) {
  const span = document.createElement('span');
  span.textContent = image.dataset.avatarFallback || '?';
  image.replaceWith(span);
}

// Missing photos and temporary errors are retried on the next visit or
// redraw after the cooldown. No timers or persistent storage.
function cooldown(app, id, delay) {
  const misses = app.avatarRetry;
  misses.delete(id);
  misses.set(id, Date.now() + delay);
  if (misses.size > 256) misses.delete(misses.keys().next().value);
}

export const avatarMethods = {
  resetAvatars(active = false) {
    this.stopWatchingAvatars?.();
    this.avatarSession?.abort();
    this.avatarPhone = null;
    this.avatarSession = active ? new AbortController() : null;
    // A queued redraw can still see contacts from before the account change.
    this.avatarContactsReady = false;
    this.avatarCache = new Map();
    this.avatarFetching = new Set();
    this.avatarRetry = new Map();
    document
      .querySelectorAll?.(
        '#contacts-list img[data-avatar-fallback], .chat-header img[data-avatar-fallback]',
      )
      .forEach(restoreInitial);
  },

  watchAvatars(list) {
    if (!this.avatarContactsReady || this.authExpired || this.demoMode) return;
    const avatars = new Map();
    this.avatarRows = avatars;
    let frame = null;
    const schedule = () => {
      if (frame === null && this.avatarRows === avatars)
        frame = requestAnimationFrame(sample);
    };
    const sample = () => {
      frame = null;
      avatars.clear();
      const { top, bottom, width } = list.getBoundingClientRect();
      if (!width) return;
      for (const row of nearbyRows(
        list.children,
        Math.max(0, top),
        Math.min(window.innerHeight, bottom),
      )) {
        const id = row.dataset.contactId;
        if (!id) continue;
        const avatar = row.querySelector('.avatar');
        avatars.set(id, avatar);
        // Even a known URL can require another image request. Only
        // attach it when the contact is on screen or nearby.
        const url = this.avatarCache.get(id);
        if (url) paint(avatar, url);
        else this.fetchAvatar(id);
      }
    };
    const observer =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(schedule)
        : null;
    observer?.observe(list);
    list.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    schedule();
    this.stopWatchingAvatars = () => {
      observer?.disconnect();
      list.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      if (frame !== null) cancelAnimationFrame(frame);
      avatars.clear();
      this.avatarRows = null;
      this.stopWatchingAvatars = null;
    };
  },

  async fetchAvatar(id) {
    const session = this.avatarSession;
    if (
      !this.avatarContactsReady ||
      this.demoMode ||
      this.authExpired ||
      this.avatarCache.has(id) ||
      this.avatarFetching.has(id) ||
      this.avatarRetry.get(id) > Date.now()
    )
      return;
    this.avatarFetching.add(id);
    try {
      const response = await this.apiFetch(
        '/api/avatar/' + encodeURIComponent(id),
        {
          signal: session.signal,
        },
      );
      const data = response.ok ? await response.json() : null;
      if (session !== this.avatarSession) return;
      if (typeof data?.url !== 'string' || !data.url.trim()) {
        cooldown(this, id, data?.url === null ? 60000 : 10000);
        return;
      }
      this.avatarRetry.delete(id);
      this.avatarCache.set(id, data.url);
      paint(this.avatarRows?.get(id), data.url);
      if (this.currentContactId === id)
        paint(document.querySelector('.chat-header .avatar'), data.url);
    } catch {
      if (session === this.avatarSession) cooldown(this, id, 10000);
    } finally {
      if (session === this.avatarSession) this.avatarFetching.delete(id);
    }
  },

  avatarFailed(image) {
    const id =
      image.closest('.contact-item')?.dataset.contactId ??
      (image.closest('.chat-header') && this.currentContactId);
    if (
      image.isConnected &&
      id &&
      this.avatarCache.get(id) === image.getAttribute('src')
    ) {
      this.avatarCache.delete(id);
      cooldown(this, id, 10000);
    }
    restoreInitial(image);
  },

  renderAvatarImage(url, initial) {
    const attr = (s) => this.escapeHtml(s).replaceAll('"', '&quot;');
    return `<img src="${attr(url)}" alt="" data-avatar-fallback="${attr(initial)}">`;
  },
};
