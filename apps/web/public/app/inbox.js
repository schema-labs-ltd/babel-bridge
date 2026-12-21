// Inbox filters, visitor dashboard and the demo workspace.

import {
  buildVisitorDashboard,
  createDemoWorkspace,
  getContactActionSnapshot,
  normalizeInboxFilters,
  getVisibleContacts,
  tidyServerPreview,
} from '../app-state.js?v=20261220-inbox';

export const inboxMethods = {
  syncInboxControls() {
    const controlsAvailable = this.inboxFilterControlsAvailable();
    const normalizedFilters = normalizeInboxFilters(this.contactFilters, {
      controlsAvailable,
      visibleFilters: this.visibleInboxFilterKeys(),
    });
    const filtersChanged = Object.keys(this.contactFilters).some(
      (key) => this.contactFilters[key] !== normalizedFilters[key],
    );
    if (filtersChanged) {
      this.contactFilters = normalizedFilters;
      this.persistInboxPreferences();
    }

    const searchInput = document.getElementById('inbox-search-input');
    if (searchInput && searchInput.value !== this.sidebarSearchQuery) {
      searchInput.value = this.sidebarSearchQuery;
    }

    document.querySelectorAll('[data-inbox-filter]').forEach((button) => {
      const key = button.dataset.inboxFilter;
      const active = Boolean(this.contactFilters[key]);
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    });
    const noFilter = !Object.values(this.contactFilters).some(Boolean);
    document.querySelectorAll('[data-inbox-all]').forEach((button) => {
      button.classList.toggle('active', noFilter);
      button.setAttribute('aria-pressed', String(noFilter));
    });
  },

  // WhatsApp's chips are a single choice: All, Unread or Groups.
  selectInboxChip(filterName) {
    for (const key of Object.keys(this.contactFilters)) {
      this.contactFilters[key] = key === filterName;
    }
    this.persistInboxPreferences();
    this.syncInboxControls();
    this.renderContacts();
  },

  inboxFilterControlsAvailable() {
    const filterRow = document.querySelector('.inbox-filter-row');
    return Boolean(
      filterRow && window.getComputedStyle(filterRow).display !== 'none',
    );
  },

  visibleInboxFilterKeys() {
    return Array.from(document.querySelectorAll('[data-inbox-filter]'))
      .filter((button) => window.getComputedStyle(button).display !== 'none')
      .map((button) => button.dataset.inboxFilter);
  },

  setInboxSearchQuery(value) {
    this.sidebarSearchQuery = String(value || '').trimStart();
    this.persistInboxPreferences();
    this.renderContacts();
  },

  toggleInboxFilter(filterName) {
    if (!(filterName in this.contactFilters)) return;
    this.contactFilters[filterName] = !this.contactFilters[filterName];
    this.persistInboxPreferences();
    this.syncInboxControls();
    this.renderContacts();
  },

  clearInboxFilters() {
    this.sidebarSearchQuery = '';
    for (const key of Object.keys(this.contactFilters)) {
      this.contactFilters[key] = false;
    }
    this.persistInboxPreferences();
    this.syncInboxControls();
    this.renderContacts();
  },

  buildMessagePreviewLookup() {
    const previewByContact = {};
    for (const contact of this.contacts) {
      const messages = this.messages.get(contact.id) || [];
      const lastMessage = this.getLastDisplayableMessage(messages);
      if (lastMessage) {
        previewByContact[contact.id] = this.getMessagePreview(lastMessage);
      } else if (contact.lastMessagePreview) {
        previewByContact[contact.id] = tidyServerPreview(
          contact.lastMessagePreview,
        );
      }
    }
    return previewByContact;
  },

  getFilteredContacts() {
    const now = Date.now();
    const messagesByContact = Object.fromEntries(this.messages.entries());
    const effectiveFilters = normalizeInboxFilters(this.contactFilters, {
      controlsAvailable: this.inboxFilterControlsAvailable(),
      visibleFilters: this.visibleInboxFilterKeys(),
    });
    const searchQuery = String(this.sidebarSearchQuery || '').trim();
    return getVisibleContacts({
      inboxOrder: true,
      contacts: this.contacts,
      drafts: this.drafts,
      searchQuery,
      filters: effectiveFilters,
      messagePreviewByContact: searchQuery
        ? this.buildMessagePreviewLookup()
        : undefined,
      metadataByContact: this.contactMetadata,
      messagesByContact,
      now,
    });
  },

  getContactActionSnapshot(contactId, now = Date.now()) {
    const contact = this.contacts.find((entry) => entry.id === contactId) || {
      id: contactId,
    };
    return getContactActionSnapshot({
      contact,
      drafts: this.drafts,
      metadata: this.getContactMetadata(contactId),
      messages: this.messages.get(contactId) || [],
      now,
    });
  },

  getVisitorDashboardData(now = Date.now()) {
    return buildVisitorDashboard({
      contacts: this.contacts,
      drafts: this.drafts,
      metadataByContact: this.contactMetadata,
      messagesByContact: Object.fromEntries(this.messages.entries()),
      now,
    });
  },

  applyInboxPreset(preset = 'all') {
    this.sidebarSearchQuery = '';
    for (const key of Object.keys(this.contactFilters)) {
      this.contactFilters[key] = false;
    }

    const filterKeyByPreset = {
      needsReply: 'needsReplyOnly',
      dueReminders: 'dueRemindersOnly',
      drafts: 'draftsOnly',
      openTasks: 'tasksOnly',
      pinned: 'pinnedOnly',
    };

    const filterKey = filterKeyByPreset[preset];
    if (filterKey) {
      this.contactFilters[filterKey] = true;
    }

    this.persistInboxPreferences();
    this.syncInboxControls();
    this.renderContacts();
  },

  renderVisitorDashboard() {
    const container = document.getElementById('visitor-dashboard');
    if (container) {
      container.classList.add('hidden');
    }
    return;
  },

  startDemoWorkspace() {
    this.cancelAiDraft?.();
    this.cancelConversationLoad?.();
    this.messagesHasMore?.clear();
    this.historyCursors?.clear();
    this.fullyLoadedContacts?.clear();
    const demo = createDemoWorkspace();
    this.demoMode = true;
    this.resetAvatars?.();
    this.textSends?.clear();
    this.recentArrivals?.clear();
    this.resetTranslationWork?.();
    this.connected = true;
    this.setLiveReconnectBanner(false);

    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
      this.ws = null;
    }

    this.contacts = demo.contacts.map((contact) => ({ ...contact }));
    this.messages = new Map(
      Object.entries(demo.messagesByContact).map(([contactId, messages]) => [
        contactId,
        messages.map((message) => ({
          ...message,
          content: { ...(message.content || {}) },
        })),
      ]),
    );
    this.contactMetadata = {
      ...this.contactMetadata,
      ...demo.metadataByContact,
    };
    this.drafts = {
      ...demo.drafts,
      ...this.drafts,
    };
    this.quickReplies =
      this.quickReplies.length > 0 ? this.quickReplies : demo.quickReplies;
    this.globalUsage = demo.globalUsage;
    this.resetReading?.();
    this.currentContactId = null;

    document.getElementById('password-overlay')?.classList.add('hidden');
    document.getElementById('qr-overlay')?.classList.add('hidden');
    document.getElementById('connecting-overlay')?.classList.add('hidden');
    document.getElementById('main-container')?.classList.remove('hidden');
    document.getElementById('no-chat-selected')?.classList.remove('hidden');
    document.getElementById('chat-view')?.classList.add('hidden');
    document.getElementById('main-container')?.classList.remove('chat-open');

    const userName = document.getElementById('user-name');
    const userPhone = document.getElementById('user-phone');
    if (userName) userName.textContent = 'Demo Visitor';
    if (userPhone) userPhone.textContent = 'Sample inbox';

    this.persistDrafts();
    this.saveStoredArray(this.quickRepliesStorageKey, this.quickReplies);
    this.syncInboxControls();
    this.renderContacts();
    this.updateGlobalUsageDisplay();
    this.renderQuickReplies();
    this.renderVisitorDashboard();
    this.updateWorkspaceUI();
  },
};
