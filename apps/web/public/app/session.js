// Signing in reconnects the socket each time. UI listeners live for the page.
import { createReliableFetch } from '../send-recovery.js?v=20261220-photo';

export const sessionMethods = {
  async init() {
    // The password form must work whenever the overlay shows, including
    // when a session that started from a stored token ends later.
    this.bindPasswordEvents();

    // Check if authentication is required
    const authRequired = await this.checkAuth();

    if (authRequired && !this.authToken) {
      this.showPasswordOverlay();
      return;
    }

    // If we have a token, verify it's still valid
    if (authRequired && this.authToken) {
      const valid = await this.verifyToken();
      if (!valid) {
        this.authToken = null;
        localStorage.removeItem('wa_auth_token');
        this.showPasswordOverlay();
        return;
      }
    }

    // Auth passed, continue with normal initialization
    this.startApp();
  },

  startApp() {
    this.cancelAiDraft?.();
    this.authExpired = false;
    this.resetAvatars?.(true);
    this.composerSession = Symbol();
    this.textSends?.clear();
    this.recentArrivals?.clear();
    this.resetTranslationWork?.();
    this.photoUpload = null;
    // Logout discards the previous account's pending receipts. Recreate
    // the tracker on sign-in without ever rebinding page listeners.
    this.startViewedMessageTracking();
    this.viewedMessageTracker.setPaused(false);
    document.getElementById('password-overlay')?.classList.add('hidden');
    this.connectWebSocket();
    // Signing in again after the session expires starts the app a second
    // time. Its listeners are already bound, and binding them again would
    // make every tap run twice, so Send would post the message twice.
    if (this.appStarted) {
      if (this.currentContactId) this.updateReplyOnlyControls();
      // An open socket won't run its onopen recovery on sign-in.
      if (this.ws && this.ws.readyState === WebSocket.OPEN)
        void this.loadContacts();
      return;
    }
    this.appStarted = true;
    this.bindEvents();
    this.updateInputPlaceholder();
    this.setupVisualViewport();
    this.updateNotificationPrompt();
    this.setupNotificationPermissionRequest();
    this.renderQuickReplies();
    this.updateConversationMenuUI();
    this.updateStarredToggleUI();
    this.updateChatSearchUI();
    this.syncInboxControls();
    this.syncAppearanceControls();
    this.updateWorkspaceUI();
    this.renderVisitorDashboard();
  },

  async checkAuth() {
    try {
      const response = await fetch('/api/auth/check');
      const data = await response.json();
      return data.required;
    } catch (err) {
      console.error('Failed to check auth:', err);
      return false;
    }
  },

  async verifyToken() {
    try {
      // Try to make an authenticated request to verify token is valid
      const response = await this.apiFetch('/api/status', {
        headers: this.getAuthHeaders(),
      });
      return response.ok;
    } catch (err) {
      return false;
    }
  },

  showPasswordOverlay() {
    this.resetReading?.();
    this.cancelConversationLoad?.();
    this.authExpired = true;
    this.invalidateReply?.('Session ended');
    this.resetAvatars?.();
    this.textSends?.clear();
    this.recentArrivals?.clear();
    this.resetTranslationWork?.();
    this.cancelAiDraft?.();
    this.viewedMessageTracker?.setPaused(true);
    document.getElementById('password-overlay')?.classList.remove('hidden');
    document.getElementById('connecting-overlay')?.classList.add('hidden');
    document.getElementById('password-input')?.focus();
  },

  bindPasswordEvents() {
    const form = document.getElementById('password-form');
    const input = document.getElementById('password-input');
    const error = document.getElementById('password-error');

    form?.addEventListener('submit', (event) => {
      event.preventDefault();
      this.handleLogin();
    });

    input?.addEventListener('input', () => {
      error?.classList.add('hidden');
    });
  },

  async handleLogin() {
    const input = document.getElementById('password-input');
    const submit = document.getElementById('password-submit');
    const error = document.getElementById('password-error');

    const password = input?.value;
    if (!password || submit.disabled) return;

    submit.disabled = true;
    error?.classList.add('hidden');

    try {
      const response = await fetch('/api/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      });

      const result = await response.json();

      if (result.success) {
        // Store token
        if (result.token) {
          this.authToken = result.token;
          localStorage.setItem('wa_auth_token', result.token);
        }

        // Clear password input
        if (input) input.value = '';

        // Start the app
        this.startApp();
      } else {
        if (error) error.textContent = result.error || 'Unable to sign in.';
        error?.classList.remove('hidden');
        input?.focus();
        input?.select();
      }
    } catch (err) {
      console.error('Login failed:', err);
      error?.classList.remove('hidden');
    } finally {
      submit.disabled = false;
    }
  },

  // Get auth headers for API requests
  getAuthHeaders(baseHeaders = {}) {
    const headers = { ...baseHeaders };
    if (this.authToken) {
      headers['Authorization'] = `Bearer ${this.authToken}`;
    }
    return headers;
  },

  async apiFetch(url, options = {}) {
    this.reliableFetch ||= createReliableFetch();
    const token = this.authToken;
    const response = await this.reliableFetch(url, {
      ...options,
      headers: this.getAuthHeaders(options.headers || {}),
    });
    // A delayed response from an expired session cannot sign out the new one.
    if (
      response.status === 401 &&
      !options.signal?.aborted &&
      (!this.authToken || token === this.authToken)
    ) {
      this.showPasswordOverlay();
    }
    return response;
  },
};
