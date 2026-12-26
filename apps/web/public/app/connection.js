// Viewport, WebSocket connection, live status and QR linking.

import { markArrivalsViewed } from './live-arrivals.js';
import { checkReply } from './message-version.js?v=20261226-quote';
import {
  reconnectDelay,
  mergeMessageUpdate,
} from '../send-recovery.js?v=20261226-quote';
import { calculateViewportLayout } from '../viewport.js?v=20260616-reactions-ui';

export const connectionMethods = {
  // Keep the app height aligned with iOS Safari's real usable screen area.
  // We only apply a JS viewport override while the keyboard is open. When the
  // keyboard is closed we fall back to CSS large-viewport sizing so the app can
  // occupy the full screen instead of stopping above Safari's bottom chrome.
  setupVisualViewport() {
    const root = document.documentElement;
    let frame = null;

    const updateViewportHeight = () => {
      if (frame !== null) {
        cancelAnimationFrame(frame);
      }

      frame = requestAnimationFrame(() => {
        const viewport = window.visualViewport;
        const layout = calculateViewportLayout({
          innerHeight: window.innerHeight,
          viewportHeight: viewport?.height,
          viewportOffsetTop: viewport?.offsetTop,
        });

        if (layout.effectiveHeight === null) {
          root.style.removeProperty('--viewport-height');
        } else {
          root.style.setProperty(
            '--viewport-height',
            `${layout.effectiveHeight}px`,
          );
        }
        root.style.setProperty(
          '--keyboard-offset',
          `${layout.keyboardOffset}px`,
        );
        frame = null;
      });
    };

    updateViewportHeight();

    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', updateViewportHeight);
      window.visualViewport.addEventListener('scroll', updateViewportHeight);
    }

    window.addEventListener('resize', updateViewportHeight);
    window.addEventListener('orientationchange', updateViewportHeight);
    window.addEventListener('pageshow', updateViewportHeight);
  },

  // Handle logout
  async handleLogout() {
    const confirmed = confirm(
      'Are you sure you want to logout?\n\n' +
        'This will:\n' +
        '- Disconnect from WhatsApp\n' +
        '- Delete all messages and contacts\n' +
        '- Clear the session (require new QR scan)\n\n' +
        'This action cannot be undone.',
    );

    if (!confirmed) return;
    this.savedSearch?.close();
    this.cancelAiDraft?.();

    try {
      const response = await this.apiFetch('/api/logout', {
        method: 'POST',
        headers: this.getAuthHeaders(),
      });

      const result = await response.json();

      if (result.success) {
        this.resetReading?.();
        this.viewedMessageTracker?.setPaused(true);
        clearInterval(this.viewedMessagesTimer);
        this.viewedMessagesTimer = null;
        localStorage.removeItem('wa_pending_viewed_messages_v1');
        this.viewedMessageTracker = null;
        // Clear local storage
        localStorage.removeItem('wa_auth_token');
        this.authToken = null;

        // Clear local data
        this.contacts = [];
        this.cancelConversationLoad?.();
        this.cancelAiDraft?.();
        this.messagesHasMore?.clear();
        this.historyCursors?.clear();
        this.fullyLoadedContacts?.clear();
        this.messages.clear();
        this.topics?.reset();
        this.resetAvatars?.();
        this.currentContactId = null;
        this.clearReply?.();
        this.composerSession = Symbol();
        this.textSends?.clear();
        this.recentArrivals?.clear();
        this.resetTranslationWork?.();
        this.photoUpload = null;
        this.qrData = null;

        // Clear the UI
        document.getElementById('contacts-list').innerHTML = `
          <div class="empty-state">
            <p>No conversations yet</p>
            <p class="hint">Messages will appear here</p>
          </div>
        `;

        // Show connecting overlay - bridge will restart and send new QR
        this.showConnecting();

        // The WebSocket will receive the new QR code when bridge restarts
      } else {
        alert('Logout failed: ' + (result.error || 'Unknown error'));
      }
    } catch (err) {
      console.error('Logout failed:', err);
      alert('Logout failed: ' + err.message);
    }
  },

  // Update placeholder to show correct keyboard shortcut for OS
  updateInputPlaceholder() {
    const input = document.getElementById('message-input');
    if (input) {
      const isMac = navigator.platform.toUpperCase().indexOf('MAC') >= 0;
      const shortcut = isMac ? '⌘+Enter' : 'Ctrl+Enter';
      input.placeholder =
        this.isMobile() || window.matchMedia('(pointer: coarse)').matches
          ? 'Type a message'
          : `Type a message (${shortcut} to send)`;
    }
  },

  handleResponsiveLayoutChange() {
    const isMobile = this.isMobile();

    if (isMobile !== this.mobileLayoutActive) {
      this.mobileLayoutActive = isMobile;
      this.workspaceExpanded = !isMobile;
    }

    if (!isMobile) {
      document.getElementById('workspace-backdrop')?.classList.add('hidden');
    }

    this.updateInputPlaceholder();
    this.updateWorkspaceUI();
  },

  // Tells the server whether this tab is in front of the user. While an app is, WhatsApp sees
  // the account online, as with WhatsApp Web, and sends typing indicators.
  sendPresence(socket = this.ws) {
    if (socket?.readyState !== WebSocket.OPEN) return;
    const active = document.visibilityState === 'visible';
    socket.send(JSON.stringify({ type: 'presence', active }));
  },

  // WebSocket connection
  connectWebSocket() {
    if (this.demoMode || this.authExpired) return;
    if (
      this.ws &&
      [WebSocket.OPEN, WebSocket.CONNECTING].includes(this.ws.readyState)
    )
      return;
    clearTimeout(this.reconnectTimer);

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const tokenQuery = this.authToken
      ? `?token=${encodeURIComponent(this.authToken)}`
      : '';
    const wsUrl = `${protocol}//${window.location.host}/ws${tokenQuery}`;

    const socket = new WebSocket(wsUrl);
    this.ws = socket;
    this.lastLiveMessage = Date.now();

    this.ws.onopen = () => {
      this.savedSearch?.changed();
      this.translationComparison?.changed();
      clearInterval(this.liveWatchdog);
      this.sendPresence(socket);
      this.liveWatchdog = setInterval(() => {
        if (this.ws === socket && Date.now() - this.lastLiveMessage > 50000)
          socket.close();
        else this.sendPresence(socket);
      }, 10000);
      this.setLiveReconnectBanner(false);
      void this.recoverLiveMessages();
    };

    this.ws.onmessage = (event) => {
      if (this.ws !== socket) return;
      this.lastLiveMessage = Date.now();
      this.reconnectAttempt = 0;
      const data = JSON.parse(event.data);
      this.handleMessage(data);
    };

    this.ws.onclose = async () => {
      if (this.demoMode || this.ws !== socket) return;
      clearInterval(this.liveWatchdog);
      this.setLiveReconnectBanner(true);
      try {
        await this.apiFetch('/api/status');
      } catch {
        /* Network still unavailable. */
      }
      if (this.authExpired || this.ws !== socket) return;
      this.reconnectAttempt = (this.reconnectAttempt || 0) + 1;
      this.reconnectTimer = setTimeout(
        () => this.connectWebSocket(),
        reconnectDelay(this.reconnectAttempt),
      );
    };

    this.ws.onerror = (err) => {
      console.error('WebSocket error:', err);
    };
  },

  // Like WhatsApp, a reconnect shows as "Connecting…" under the chat's name rather than a banner
  // over the conversation, and only once it has lasted a moment, so a quick blip shows nothing.
  setLiveReconnectBanner(reconnecting) {
    clearTimeout(this.connectionStatusTimer);
    const status = document.getElementById('chat-connection-status');
    if (!status) return;
    // Demo mode has no live connection to lose.
    if (!reconnecting || this.demoMode) {
      status.classList.add('hidden');
      status.closest('.chat-info')?.classList.remove('is-connecting');
      return;
    }
    this.connectionStatusTimer = setTimeout(() => {
      if (this.demoMode) return;
      status.classList.remove('hidden');
      status.closest('.chat-info')?.classList.add('is-connecting');
    }, 2000);
  },

  async recoverLiveMessages() {
    if (this.demoMode) return;
    if (this.liveRecoveryRunning) {
      this.liveRecoveryPending = true;
      return;
    }
    this.liveRecoveryRunning = true;
    try {
      do {
        this.liveRecoveryPending = false;
        await this.loadContacts();
        if (this.currentContactId)
          await this.loadMessages(this.currentContactId);
        await this.topics?.load();
      } while (this.liveRecoveryPending && !this.authExpired);
    } finally {
      this.liveRecoveryRunning = false;
    }
  },

  async refreshAfterBecomingVisible() {
    if (
      document.visibilityState !== 'visible' ||
      this.demoMode ||
      this.authExpired
    )
      return;
    if (!this.ws || this.ws.readyState === WebSocket.CLOSED)
      this.connectWebSocket();
    // A topic can finish while the page is suspended, even if its socket still
    // appears open. Reload the catalog and selected page independently.
    await this.topics?.load();
  },

  handleMessageUpdate(message) {
    this.savedSearch?.changed(message.id);
    this.translationComparison?.changed(message.id);
    if (this.liveRecoveryRunning) this.liveRecoveryPending = true;
    this.prepareMessageForCache(message);
    this.topics?.update(message);
    const rows = mergeMessageUpdate(
      this.messages.get(message.contactId) || [],
      message,
    );
    this.messages.set(message.contactId, rows);
    if (this.replySource?.id === message.id)
      checkReply(
        this,
        rows.find((row) => row.id === message.id),
      );
    this.scheduleRenderContacts();
    if (this.currentContactId === message.contactId)
      this.refreshCurrentConversationView();
  },

  // Handle incoming WebSocket messages
  handleMessage(data) {
    switch (data.type) {
      case 'topics_updated':
        void this.topics?.load();
        break;
      case 'conversation_settings_updated':
        this.conversationSettingsClient.apply(data.chat_id, data.settings);
        break;
      case 'status':
        void this.handleStatus(data);
        break;

      case 'qr':
        this.showQRCode(data.data);
        break;

      case 'connected':
        this.handleConnected(data);
        break;

      case 'disconnected':
        void this.handleDisconnected();
        break;

      case 'voice_ready':
        this.savedSearch?.changed(data.message_id);
        this.translationComparison?.changed(data.message_id);
        window.dispatchEvent(
          new CustomEvent('voice-ready', { detail: data.message_id }),
        );
        break;
      case 'message_updated':
        this.handleMessageUpdate(data.message);
        break;
      case 'resync':
        this.savedSearch?.changed();
        this.translationComparison?.changed();
        void this.recoverLiveMessages();
        break;
      case 'send_result':
        void this.recoverLiveMessages();
        break;
      case 'message':
        this.savedSearch?.changed(data.message.id);
        this.translationComparison?.changed(data.message.id);
        this.handleNewMessage(data.message);
        break;

      case 'reaction':
        this.handleReactionMessage(data.message);
        break;

      case 'typing':
        this.handleTyping(data);
        break;

      case 'messages_viewed': {
        markArrivalsViewed(
          this,
          data.chat_id,
          data.unread_count === 0 ? null : data.message_ids || [],
        );
        const contact = this.contacts.find((c) => c.id === data.chat_id);
        if (contact) {
          contact.unreadCount = data.unread_count;
          this.scheduleRenderContacts();
        }
        break;
      }

      case 'mark_as_read':
        this.handleMarkAsRead(data.chat_id);
        break;

      case 'error':
        console.error('Error:', data.error);
        break;
    }
  },

  // Handle mark-as-read event from another device
  handleMarkAsRead(chatId) {
    markArrivalsViewed(this, chatId);
    const contact = this.contacts.find((c) => c.id === chatId);
    if (contact) {
      contact.unreadCount = 0;
      this.scheduleRenderContacts();
    }
  },

  // Toggle pin status for a contact
  async togglePin(contactId) {
    const contact = this.contacts.find((c) => c.id === contactId);
    if (!contact) return;

    const nextPinnedAt = contact.pinnedAt != null ? null : Date.now();
    contact.pinnedAt = nextPinnedAt;
    this.updateContactMetadata(contactId, { pinnedAt: nextPinnedAt });
    this.scheduleRenderContacts();
    if (contactId === this.currentContactId) {
      this.updateChatHeaderNote();
      this.renderConversationWorkspace();
    }
  },

  // Handle status update
  async handleStatus(data) {
    if (data.connection_state) {
      this.connectionState = data.connection_state;
      this.qrData = data.qr || null;
    }
    if (data.connected) {
      this.handleConnected(data);
    } else {
      await this.handleDisconnected();
    }
  },

  // Show connecting overlay
  showConnecting() {
    if (this.demoMode) return;
    if (this.qrData) {
      this.showQRCode(this.qrData);
      return;
    }

    document.getElementById('qr-overlay').classList.add('hidden');
    document.getElementById('connecting-overlay').classList.remove('hidden');
    document.getElementById('main-container').classList.add('hidden');
  },

  showCachedWorkspaceDisconnected() {
    document.getElementById('qr-overlay')?.classList.add('hidden');
    document.getElementById('connecting-overlay')?.classList.add('hidden');
    document.getElementById('main-container')?.classList.remove('hidden');
    const userName = document.getElementById('user-name');
    const userPhone = document.getElementById('user-phone');
    if (userName && userName.textContent === 'Loading...') {
      userName.textContent = 'WhatsApp disconnected';
    }
    if (userPhone && !userPhone.textContent) {
      userPhone.textContent = 'Cached inbox available';
    }

    if (!this.currentContactId) {
      document.getElementById('no-chat-selected')?.classList.remove('hidden');
      document.getElementById('chat-view')?.classList.add('hidden');
      document.getElementById('main-container')?.classList.remove('chat-open');
    }

    this.updateSendButton();
    this.renderVisitorDashboard();
  },

  // Show QR code
  showQRCode(qrData) {
    this.resetAvatars?.();
    this.connectionRevision = (this.connectionRevision || 0) + 1;
    this.connected = false;
    this.qrData = qrData;
    document.getElementById('connecting-overlay').classList.add('hidden');
    document.getElementById('qr-overlay').classList.remove('hidden');
    document.getElementById('main-container').classList.add('hidden');

    const container = document.getElementById('qr-container');
    container.replaceChildren();
    try {
      new QRCode(container, {
        text: qrData,
        width: 264,
        height: 264,
        colorDark: '#000000',
        colorLight: '#ffffff',
        correctLevel: QRCode.CorrectLevel.L,
      });
    } catch {
      // A pairing payload is private and cannot be entered manually.
      container.textContent =
        'Could not display the QR code. Refresh the page to try again.';
    } finally {
      // QRCode.js puts the payload in a tooltip as well as the graphic.
      container.removeAttribute('title');
    }
  },

  // Handle connected state
  handleConnected(data) {
    this.connectionRevision = (this.connectionRevision || 0) + 1;
    // A password-free server may relink without a sign-in in between.
    if (
      !this.avatarSession ||
      (data.phone && this.avatarPhone && data.phone !== this.avatarPhone)
    )
      this.resetAvatars?.(true);
    if (data.phone) this.avatarPhone = data.phone;
    this.startViewedMessageTracking();
    this.connectionState = 'connected';
    this.connected = true;
    this.qrData = null;
    this.notificationsReadyAt = Date.now() + 10000;

    document.getElementById('qr-overlay').classList.add('hidden');
    document.getElementById('connecting-overlay').classList.add('hidden');
    document.getElementById('main-container').classList.remove('hidden');

    // Update user info
    if (data.name) {
      document.getElementById('user-name').textContent = data.name;
    }
    if (data.phone) {
      document.getElementById('user-phone').textContent = '+' + data.phone;
    }

    // Load contacts
    this.loadContacts();

    // Load global usage
    this.fetchGlobalUsage();
  },

  // Handle disconnected state
  async handleDisconnected() {
    if (this.demoMode) return;

    this.connected = false;
    const revision = (this.connectionRevision =
      (this.connectionRevision || 0) + 1);
    this.qrData = null;

    const qrData = await this.fetchCurrentQRCode();
    if (this.connected || revision !== this.connectionRevision) return;
    if (qrData) {
      this.showQRCode(qrData);
      return;
    }
    if (this.connectionState === 'linking_required') {
      this.resetAvatars?.();
      this.showConnecting();
      return;
    }

    const loadedContacts = await this.loadContacts();
    if (this.connected || revision !== this.connectionRevision) return;
    if (this.qrData) {
      this.showQRCode(this.qrData);
      return;
    }

    if (loadedContacts && this.contacts.length > 0) {
      this.showCachedWorkspaceDisconnected();
    } else {
      this.showConnecting();
    }
  },

  async fetchCurrentQRCode() {
    try {
      const response = await this.apiFetch('/api/qr');
      if (!response.ok) {
        return null;
      }

      const data = await response.json();
      return data.qr || null;
    } catch (err) {
      console.warn('Failed to check current QR code:', err);
      return null;
    }
  },
};
