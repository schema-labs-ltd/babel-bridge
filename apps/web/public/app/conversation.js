// Opening a conversation and loading, paginating and rendering its messages.

import {
  conversationContextMethods,
  placeResult,
} from './conversation-context.js?v=20261220-quote';
import { quoteMethods } from './conversation-quote.js?v=20261220-history';
import { conversationPageMethods } from './conversation-pages.js?v=20261226-quote';
import {
  captureReading,
  movedUp,
  resetReading,
  restoreReading,
  updateReading,
} from './conversation-scroll.js?v=20261220-history';

// A live update replaces every filtered row. Keep keyboard focus only when
// the exact same control survives, without scrolling away from the reader.
function replaceRows(app, list, html) {
  const action = app.historyAction();
  const active = document.activeElement;
  const earlierFocused =
    active?.parentElement === list && active.matches('.history-earlier');
  const id =
    active?.matches('[data-message-action="show-in-chat"], .quoted-message') &&
    list.contains(active)
      ? active.closest('.message')?.dataset.messageId
      : null;
  list.innerHTML = html;
  if (action) {
    list.prepend(action);
    if (
      active === action ||
      (earlierFocused && action.matches('.history-earlier'))
    )
      action.focus({ preventScroll: true });
  }
  // The request owns this node and removes it on completion or cancellation.
  const indicator = app.historyIndicator();
  if (indicator) list.prepend(indicator);
  if (!id) return;
  for (const button of list.querySelectorAll(
    active.matches('.quoted-message')
      ? '.quoted-message'
      : '[data-message-action="show-in-chat"]',
  )) {
    if (button.closest('.message')?.dataset.messageId === id) {
      button.focus({ preventScroll: true });
      return;
    }
  }
}

export const conversationMethods = {
  ...conversationPageMethods,
  ...conversationContextMethods,
  ...quoteMethods,
  resetReading() {
    this.clearConversationContext();
    this.quoteScrollTop = null;
    resetReading(this);
  },
  // Select a contact
  async selectContact(contactId) {
    // Inbox clicks, notifications and the palette can all point at the
    // displayed conversation. Dismiss the picker without starting a new
    // visit, losing the quoted reply or pushing a second Back entry.
    if (
      contactId === this.currentContactId &&
      document.getElementById('main-container')?.classList.contains('chat-open')
    ) {
      // Pop the search entry. Only a different chat replaces it below.
      this.savedSearch?.close();
      this.closeCommandPalette({ restoreFocus: true });
      return;
    }
    const replaceSearch = this.savedSearch?.close(this.isMobile());
    try {
      this.closeCommandPalette();
      this.resetTranslationWork?.();
      this.cancelConversationLoad();
      this.chatVisit = Symbol();
      this.currentContactId = contactId;
      this.topics?.selectChat();
      void this.conversationSettingsClient
        .load(contactId)
        .catch((error) => console.warn(error.message));
      this.messageSearchQuery = '';
      this.starredOnly = false;

      // Clear any pending reply from previous chat
      this.clearReply();
      this.restoreDraftForCurrentContact();
      const cached = this.messages.get(contactId);
      const hasPage = this.messagesHasMore.has(contactId);
      this.trimCachedMessages(contactId, false, this.initialMessageLimit);
      // Clear any previous rows before this visit can receive live updates.
      this.showMessagesLoading();

      const contact = this.contacts.find((c) => c.id === contactId);

      // Update UI
      document.getElementById('no-chat-selected').classList.add('hidden');
      document.getElementById('chat-view').classList.remove('hidden');

      // Add chat-open class for mobile view
      document.getElementById('main-container').classList.add('chat-open');

      // Push history state for mobile back button
      if (this.isMobile()) {
        history[replaceSearch ? 'replaceState' : 'pushState'](
          { chat: contactId },
          '',
          `?chat=${encodeURIComponent(contactId)}`,
        );
      }

      // Update chat header
      if (contact) {
        const displayName = this.getContactDisplayName(contact);
        document.getElementById('chat-name').textContent = displayName;

        const initial = (displayName || '?').charAt(0).toUpperCase();
        // Get avatar container - it's the .avatar element in .chat-header
        const avatarContainer = document.querySelector('.chat-header .avatar');
        const avatarUrl = this.avatarCache.get(contactId);

        if (avatarContainer) {
          if (avatarUrl) {
            avatarContainer.innerHTML = this.renderAvatarImage(
              avatarUrl,
              initial,
            );
          } else {
            avatarContainer.innerHTML = `<span>${this.escapeHtml(initial)}</span>`;
            // Fetch avatar if not cached
            this.fetchAvatar(contactId);
          }
        }
      }

      const cachedUsage = this.conversationUsageCache.get(contactId);
      this.updateConversationUsageDisplay(cachedUsage || { costUsd: 0 });

      this.scheduleConversationUsageFetch(contactId);

      // Re-render contacts to update active state and unread
      this.scheduleRenderContacts();
      this.renderQuickReplies();
      this.closeConversationMenu();
      document.getElementById('chat-search-bar')?.classList.add('hidden');
      const chatSearchInput = document.getElementById('chat-search-input');
      if (chatSearchInput) chatSearchInput.value = '';
      this.updateChatSearchUI();
      this.updateStarredToggleUI();
      this.updateChatHeaderNote();
      this.updateWorkspaceUI();
      this.renderComposerAssist();

      // Update send button state and focus input (only on desktop)
      this.updateSendButton();
      if (!this.isMobile()) {
        document.getElementById('message-input').focus();
      }

      this.setupScrollHandler();
      if (cached?.length || hasPage || this.demoMode)
        this.refreshCurrentConversationView();
      // An event may have populated the cache before the first page arrived.
      if (!hasPage && !this.demoMode) await this.loadMessages(contactId);
    } catch (err) {
      console.error('Error selecting contact:', err);
    }
  },

  showMessagesLoading() {
    this.resetReading();
    const container = document.getElementById('messages-list');
    if (!container) return;

    container.innerHTML = `
      <div class="messages-loading-state">
        <div class="loading-spinner"></div>
        <span>Loading messages...</span>
      </div>
    `;
  },

  trimCachedMessages(
    contactId,
    preserveVisible = false,
    limit = this.messageCacheLimit,
  ) {
    const messages = this.messages.get(contactId);
    if (
      !messages ||
      messages.length <= limit ||
      this.demoMode ||
      (preserveVisible && this.currentContactId === contactId)
    )
      return;
    this.messages.set(contactId, messages.slice(-limit));
    this.historyCursors?.delete(contactId);
    this.fullyLoadedContacts.delete(contactId);
    if (this.messagesHasMore.has(contactId))
      this.messagesHasMore.set(contactId, true);
  },

  scheduleDeferredWork(callback, delay = 80) {
    const run = () => window.setTimeout(callback, delay);

    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(callback, { timeout: delay + 200 });
      return;
    }

    if (typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(run);
      return;
    }

    window.setTimeout(callback, delay);
  },

  scheduleConversationUsageFetch(contactId) {
    if (this.conversationUsageTimer) {
      clearTimeout(this.conversationUsageTimer);
      this.conversationUsageTimer = null;
    }

    this.conversationUsageTimer = window.setTimeout(() => {
      this.conversationUsageTimer = null;
      this.scheduleDeferredWork(() => {
        if (contactId === this.currentContactId) {
          this.fetchConversationUsage(contactId);
        }
      }, 40);
    }, 0);
  },

  scheduleLinkPreviewLoad(root = document) {
    if (this.linkPreviewLoadTimer) {
      clearTimeout(this.linkPreviewLoadTimer);
      this.linkPreviewLoadTimer = null;
    }

    const activeContactId = this.currentContactId;
    this.linkPreviewLoadTimer = window.setTimeout(() => {
      this.linkPreviewLoadTimer = null;
      this.scheduleDeferredWork(() => {
        if (activeContactId !== this.currentContactId) {
          return;
        }

        const scope = root && root.isConnected ? root : document;
        this.loadVisibleLinkPreviews(scope);
      });
    }, 0);
  },

  updateEarlierButton(
    button = document
      .getElementById('messages-list')
      ?.querySelector('.history-earlier'),
  ) {
    if (!button) return;
    if (!this.messagesHasMore.get(this.currentContactId)) button.remove();
    else
      button.disabled = Boolean(
        this.conversationLoad ||
        (this.quotePoint && this.quotePoint.state !== 'found'),
      );
  },

  // Set up scroll handler for infinite scroll
  setupScrollHandler() {
    const container = document.getElementById('messages-list');
    if (!container) return;

    // Remove existing handler if any
    container.removeEventListener('scroll', this.handleMessagesScroll);

    // Add scroll handler
    this.handleMessagesScroll = () => {
      const upward = movedUp(this, container);
      updateReading(this, container);
      // Load more when scrolled near the top (within 200px)
      // Bringing a quote into view is not a request for another page.
      const placed = this.quoteScrollTop === container.scrollTop;
      if (!placed) this.quoteScrollTop = null;
      if (
        upward &&
        container.scrollTop < 200 &&
        this.currentContactId &&
        !this.conversationLoad &&
        !this.conversationRetry &&
        !this.messageSearchQuery &&
        !this.starredOnly &&
        !container.querySelector('.history-earlier:focus') &&
        !placed &&
        (!this.quotePoint || this.quotePoint.state === 'found')
      ) {
        this.loadOlderMessages(this.currentContactId);
      }
      this.scheduleLinkPreviewLoad(container);
    };

    container.addEventListener('scroll', this.handleMessagesScroll);
  },

  // Show loading indicator at top of messages
  showLoadingIndicator() {
    const container = document.getElementById('messages-list');
    if (!container) return;

    // Remove existing indicator
    const existing = container.querySelector('.loading-more-indicator');
    if (existing) existing.remove();

    // Add new indicator at top
    const indicator = document.createElement('div');
    indicator.className = 'loading-more-indicator';
    indicator.setAttribute('role', 'status');
    indicator.style.top = `${Math.max(0, container.scrollTop) + 8}px`;
    indicator.innerHTML =
      '<div class="loading-spinner"></div><span>Loading older messages...</span>';
    container.prepend(indicator);
    const button = container.querySelector('.history-earlier');
    // Automatic paging can start well below the button.
    if (button) {
      const { top, bottom } = button.getBoundingClientRect();
      const progress = indicator.getBoundingClientRect();
      if (progress.bottom > top && progress.top < bottom)
        indicator.classList.add('covers-earlier');
    }
    return indicator;
  },

  // Prepend older messages to the list (maintaining scroll position)
  prependMessages(olderMessages) {
    const container = document.getElementById('messages-list');
    const displayMessages = (olderMessages || []).filter((message) =>
      this.isDisplayableMessage(message),
    );
    if (!container || displayMessages.length === 0) return;

    // Remember scroll position from bottom
    const scrollHeightBefore = container.scrollHeight;
    const scrollTopBefore = container.scrollTop;

    // Build HTML for older messages
    let html = '';
    let lastDate = null;

    for (const message of displayMessages) {
      const messageDate = new Date(message.timestamp).toDateString();
      if (messageDate !== lastDate) {
        html += `<div class="date-separator"><span>${this.formatDate(message.timestamp)}</span></div>`;
        lastDate = messageDate;
      }
      html += this.renderMessage(message);
    }

    // Remove loading indicator and first date separator if it will be duplicated
    const firstDateSep = container.querySelector('.date-separator');
    if (firstDateSep && displayMessages.length > 0) {
      // Check if dates match (approximately)
      if (
        firstDateSep.textContent.includes(
          this.formatDate(
            displayMessages[displayMessages.length - 1].timestamp,
          ).split(',')[0],
        )
      ) {
        firstDateSep.remove();
      }
    }

    // Keep the action above all dates. Include any change to its height
    // in the same scroll correction as the prepended rows.
    const action = this.historyAction();
    container.querySelector('.history-earlier')?.remove();
    container.insertAdjacentHTML('afterbegin', html);
    if (action) container.prepend(action);

    // Restore scroll position (keep viewing the same messages)
    const scrollHeightAfter = container.scrollHeight;
    container.scrollTop =
      scrollTopBefore + (scrollHeightAfter - scrollHeightBefore);
    updateReading(this, container);

    // Load link previews after the DOM settles
    this.scheduleLinkPreviewLoad(container);
  },

  // Render messages
  renderMessages(messages, arrival, target) {
    const container = document.getElementById('messages-list');
    if (this.topics?.selectedId)
      messages = this.getVisibleMessagesForCurrentConversation();
    const displayMessages = (messages || []).filter((message) =>
      this.isDisplayableMessage(message),
    );

    if (displayMessages.length === 0) {
      resetReading(this);
      const emptyMessage = this.messageSearchQuery
        ? 'No messages match your search yet'
        : this.starredOnly
          ? 'No starred messages in this conversation yet'
          : 'No messages yet';
      replaceRows(
        this,
        container,
        `<div class="empty-state"><p>${this.escapeHtml(emptyMessage)}</p></div>`,
      );
      this.updateChatSearchUI();
      this.renderComposerAssist();
      return;
    }

    const position = captureReading(this, container);
    let html = '';
    let lastDate = null;

    for (const message of displayMessages) {
      // Add date separator if needed
      const messageDate = new Date(message.timestamp).toDateString();
      if (messageDate !== lastDate) {
        html += `<div class="date-separator"><span>${this.formatDate(message.timestamp)}</span></div>`;
        lastDate = messageDate;
      }

      html += this.renderMessage(message);
    }

    replaceRows(this, container, html);
    if (target) {
      placeResult(container, target);
      updateReading(this, container);
    } else restoreReading(this, container, position, arrival);

    // Defer previews until after the first paint.
    this.scheduleLinkPreviewLoad(container);
    this.updateChatSearchUI();
    this.renderComposerAssist();
  },

  // Load link previews for messages near the viewport.
  loadVisibleLinkPreviews(root = document) {
    const containers = root.querySelectorAll(
      '.link-previews-container[data-urls]',
    );
    containers.forEach((container) => {
      if (
        container.dataset.previewLoaded === 'true' ||
        container.dataset.previewLoading === 'true'
      ) {
        return;
      }

      const rect = container.getBoundingClientRect();
      const viewportHeight =
        window.innerHeight || document.documentElement.clientHeight || 0;
      const isNearViewport =
        rect.bottom >= -300 && rect.top <= viewportHeight + 600;
      if (!isNearViewport) {
        return;
      }

      try {
        const urls = JSON.parse(container.dataset.urls);
        if (urls && urls.length > 0) {
          const messageEl = container.closest('.message');
          if (messageEl) {
            this.loadLinkPreviews(messageEl, urls);
          }
        }
      } catch (e) {
        console.error('Failed to parse URLs:', e);
      }
    });
  },
};
