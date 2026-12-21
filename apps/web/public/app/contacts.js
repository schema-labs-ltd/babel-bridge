// Contact list, avatars, previews and viewed-message tracking.

import { avatarMethods } from './avatars.js?v=20261221-avatars';
import { markArrivalsViewed } from './live-arrivals.js';
import {
  ViewedMessageTracker,
  visibleIncoming,
} from '../read-receipts.js?v=20261220-sampling';
import {
  describeMessageForPreview,
  getDraftPreview,
  tidyServerPreview,
} from '../app-state.js?v=20261103-web-conversation';

export const contactsMethods = {
  ...avatarMethods,
  // Load contacts from server
  async loadContacts() {
    const session = this.avatarSession;
    if (!session || this.demoMode || this.authExpired) return false;
    try {
      const response = await this.apiFetch('/api/contacts', {
        signal: session.signal,
      });
      if (!response.ok) return false;
      const contacts = await response.json();
      if (session !== this.avatarSession || session.signal.aborted)
        return false;
      this.contacts = contacts.map((contact) =>
        this.applyStoredContactMetadata(contact),
      );
      this.avatarContactsReady = true;
      this.savedSearch?.contactsChanged();
      this.syncInboxControls();
      this.renderContacts();
      if (
        this.currentContactId &&
        this.contacts.some((c) => c.id === this.currentContactId)
      )
        this.fetchAvatar(this.currentContactId);
      return true;
    } catch (err) {
      if (session === this.avatarSession)
        console.error('Failed to load contacts:', err);
      return false;
    }
  },

  scheduleRenderContacts() {
    if (this.contactsRenderTimer) return;

    this.contactsRenderTimer = setTimeout(() => {
      this.contactsRenderTimer = null;
      this.renderContacts();
    }, 50);
  },

  // Render contacts list
  renderContacts() {
    this.stopWatchingAvatars?.();
    const container = document.getElementById('contacts-list');
    this.renderVisitorDashboard();

    if (this.contacts.length === 0) {
      container.innerHTML = `
        <div class="empty-state">
          <p>No conversations yet</p>
          <p class="hint">Messages will appear here</p>
        </div>
      `;
      return;
    }

    this.syncInboxControls();
    const sorted = this.getFilteredContacts();
    if (sorted.length === 0) {
      container.innerHTML = `
        <div class="empty-state">
          <p>No conversations match this inbox view</p>
          <p class="hint">Try a different search or clear a few filters.</p>
          <button id="inbox-reset-empty" class="sidebar-reset-button">Reset inbox filters</button>
        </div>
      `;
      document
        .getElementById('inbox-reset-empty')
        ?.addEventListener('click', () => this.clearInboxFilters());
      return;
    }

    container.innerHTML = sorted
      .map((contact) => {
        const idAttr = this.escapeHtml(contact.id).replaceAll('"', '&quot;');
        const isGroup = contact.type === 'group';
        const isPinned = contact.pinnedAt != null;
        const displayName = this.getContactDisplayName(contact);
        const initial = (displayName || '?').charAt(0).toUpperCase();
        const time = this.formatTime(contact.lastMessageTime);
        const isActive = contact.id === this.currentContactId;
        const unread =
          contact.unreadCount > 0
            ? `<span class="unread-badge">${contact.unreadCount}</span>`
            : '';

        // Get last message preview - prefer saved drafts, then cached messages, then backend preview
        const messages = this.messages.get(contact.id) || [];
        const lastMessage = this.getLastDisplayableMessage(messages);
        const draftPreview = getDraftPreview(this.drafts, contact.id);
        let preview = '';
        let previewClass = draftPreview
          ? 'preview-text draft-preview'
          : 'preview-text';

        if (draftPreview) {
          preview = draftPreview;
        } else if (lastMessage) {
          // Use locally cached message for preview
          preview = this.getMessagePreview(lastMessage);
          // For groups, prefix with sender name if not from me
          if (isGroup && !lastMessage.isFromMe && lastMessage.senderName) {
            const senderFirst = lastMessage.senderName.split(' ')[0];
            if (!preview.startsWith('You: ')) {
              preview = `${senderFirst}: ${preview}`;
            }
          }
        } else if (contact.lastMessagePreview) {
          // Fall back to server-provided preview (used before messages are loaded)
          preview = tidyServerPreview(contact.lastMessagePreview);
        }

        // Group indicator (fold mark in corner)
        const groupIndicator = isGroup
          ? '<div class="group-indicator"></div>'
          : '';

        // Pin button (shows on hover, filled when pinned)
        const pinButton = `
        <button class="pin-button ${isPinned ? 'pinned' : ''}" 
                type="button"
                data-contact-action="toggle-pin"
                data-contact-id="${idAttr}"
                title="${isPinned ? 'Unpin' : 'Pin'}">
          <svg viewBox="0 0 24 24" width="14" height="14">
            <path fill="currentColor" d="M16 12V4h1V2H7v2h1v8l-2 2v2h5.2v6h1.6v-6H18v-2l-2-2z"/>
          </svg>
        </button>
      `;

        return `
        <div class="contact-item ${isActive ? 'active' : ''} ${isGroup ? 'is-group' : ''} ${isPinned ? 'is-pinned' : ''} ${contact.unreadCount > 0 ? 'has-unread' : ''}" data-contact-id="${idAttr}">
          <div class="avatar-container">
            <div class="avatar">
              <span>${this.escapeHtml(initial)}</span>
              ${groupIndicator}
            </div>
            ${pinButton}
          </div>
          <div class="contact-details">
            <div class="contact-header">
              <div class="contact-title">
                <span class="contact-name">${this.escapeHtml(displayName)}</span>
              </div>
              <span class="contact-time">${time}</span>
            </div>
            <div class="contact-preview">
              <span class="${previewClass}">${this.escapeHtml(preview)}</span>
              ${unread}
            </div>
          </div>
        </div>
      `;
      })
      .join('');

    this.watchAvatars(container);
    this.scheduleMetadataRefresh();
  },

  // Get message preview text
  getMessagePreview(message) {
    const isFromMe = message.isFromMe || message.is_from_me;
    const isTranslated = message.isTranslated || message.is_translated;
    const translatedText =
      message.translatedText || message.translated_text || '';
    const originalText = message.originalText || message.original_text || '';
    const prefix = isFromMe ? 'You: ' : '';
    const content = message.content || {};
    const bodyText = () => {
      if (isTranslated && isFromMe && originalText) return originalText;
      if (isTranslated && !isFromMe && translatedText) return translatedText;
      return content.body || content.text || '';
    };
    const captionText = () => {
      if (isTranslated && isFromMe && originalText) return originalText;
      if (isTranslated && !isFromMe && translatedText) return translatedText;
      return content.caption || '';
    };

    if (content.type === 'revoked') {
      return isFromMe
        ? '🚫 You deleted this message'
        : describeMessageForPreview(content);
    }
    const text = content.type === 'text' ? bodyText() : captionText();
    return prefix + describeMessageForPreview(content, text);
  },

  getMessageSenderJid(message) {
    const isFromMe = message.isFromMe || message.is_from_me;

    if (isFromMe) {
      const myPhone =
        document.getElementById('user-phone')?.textContent?.replace('+', '') ||
        '';
      return myPhone ? `${myPhone}@s.whatsapp.net` : '';
    }

    const senderJid = message.senderJid || message.sender_jid;
    if (senderJid) return senderJid;

    const senderPhone = message.senderPhone || message.sender_phone || '';
    if (!senderPhone) return '';
    return senderPhone.includes('@')
      ? senderPhone
      : `${senderPhone}@s.whatsapp.net`;
  },

  getLatestIncomingMessage(contactId) {
    const messages = this.messages.get(contactId) || [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i];
      if (!message.isFromMe && !message.is_from_me) {
        return message;
      }
    }
    return null;
  },

  async markViewedMessages(contactId, messageIds) {
    if (this.demoMode) return;
    const tracker = this.viewedMessageTracker;
    const response = await this.apiFetch(
      `/api/contacts/${encodeURIComponent(contactId)}/read`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...this.getAuthHeaders(),
        },
        body: JSON.stringify({ messageIds }),
      },
    );
    if (!response.ok) throw new Error('Unable to record viewed messages');
    const result = await response.json();
    if (!result.success) throw new Error('Unable to record viewed messages');
    if (tracker !== this.viewedMessageTracker) return;
    markArrivalsViewed(this, contactId, messageIds);
    const contact = this.contacts.find((c) => c.id === contactId);
    if (contact) {
      contact.unreadCount = result.unreadCount;
      this.scheduleRenderContacts();
    }
  },

  startViewedMessageTracking() {
    if (this.viewedMessageTracker) return;
    const tracker = new ViewedMessageTracker({
      send: (chat, ids) => this.markViewedMessages(chat, ids),
      pending: this.loadStoredJson('wa_pending_viewed_messages_v1'),
      save: (pending) => {
        if (!this.demoMode && tracker === this.viewedMessageTracker)
          localStorage.setItem(
            'wa_pending_viewed_messages_v1',
            JSON.stringify(pending),
          );
      },
    });
    tracker.setPaused(Boolean(this.authExpired));
    this.viewedMessageTracker = tracker;
    let retryAt = 0;
    this.viewedMessagesTimer = setInterval(() => {
      if (tracker.paused) return;
      const root = document.getElementById('messages-list');
      const chatView = document.getElementById('chat-view');
      const covered = [
        ...document.querySelectorAll('.modal, #saved-search[open]'),
      ].some(
        (el) =>
          !el.classList.contains('hidden') &&
          el.getBoundingClientRect().height > 0,
      );
      const active =
        document.visibilityState === 'visible' &&
        document.hasFocus() &&
        !covered &&
        root &&
        chatView &&
        !chatView.classList.contains('hidden') &&
        !!this.currentContactId;
      let visible = [];
      if (active) {
        const clip = root.getBoundingClientRect();
        const viewport = {
          top: Math.max(0, clip.top),
          bottom: Math.min(window.innerHeight, clip.bottom),
          left: Math.max(0, clip.left),
          right: Math.min(window.innerWidth, clip.right),
        };
        visible = visibleIncoming(
          root.getElementsByClassName('message incoming'),
          viewport,
          this.messages.get(this.currentContactId),
          this.currentContactId,
        );
      }
      const now = Date.now();
      tracker.sample(visible, { active, now });
      if (!this.demoMode && now >= retryAt) {
        retryAt = now + 1000;
        tracker.flush().catch(() => {
          retryAt = Date.now() + 10000;
        });
      }
    }, 200);
  },
};
