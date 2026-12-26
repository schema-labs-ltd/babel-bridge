// Reply targeting, the send button and AI compose and reply.

import {
  removed,
  replyChange,
  replySource,
} from './message-version.js?v=20261226-quote';
import { textPreview } from './text-preview.js?v=20261226-unicode';
import { suggestDemoReply } from '../app-state.js?v=20261103-web-conversation';

// Each generation owns one input, quote, visit and session. Cancelling a
// request stops its UI work even if the server has already produced a reply.
function startDraft(app, kind, input, button) {
  app.cancelAiDraft();
  const request = {
    kind,
    input,
    button,
    original: input.value,
    target: app.composerTarget(),
    controller: new AbortController(),
  };
  app.aiDraft = request;
  if (kind === 'compose') app.showAIComposing(true);
  if (button) {
    button.classList.add('loading');
    button.disabled = true;
  }
  return request;
}

function ownsDraft(app, request) {
  return (
    app.aiDraft === request &&
    !app.authExpired &&
    app.ownsComposerTarget(request.target) &&
    request.input === document.getElementById('message-input') &&
    request.input.value === request.original
  );
}

function finishDraft(app, request) {
  if (app.aiDraft !== request) return;
  app.aiDraft = null;
  if (request.button) {
    request.button.classList.remove('loading');
    request.button.disabled = false;
  }
  if (request.kind === 'compose') app.showAIComposing(false);
}

function demoDraft(app, message) {
  const contactId = app.currentContactId;
  return suggestDemoReply({
    message,
    contact: app.contacts.find((entry) => entry.id === contactId) || {},
    metadata: app.getContactMetadata(contactId),
  });
}

export const repliesAiMethods = {
  // Set reply state for a message
  setReplyTo(message) {
    const source = replySource(message, this.currentContactId);
    if (source.contactId !== this.currentContactId || removed(message)) return;
    this.cancelAiDraft?.();
    this.replyInvalidated = null;
    this.replySource = source;
    const content = message.content;
    const isFromMe = Boolean(message.isFromMe || message.is_from_me);

    // Get message preview text for display
    let previewText = '';
    switch (content.type) {
      case 'text':
        previewText = content.body || content.text || '';
        break;
      case 'image':
        previewText = content.caption || '[ Image ]';
        break;
      case 'video':
        previewText = content.caption || '[ Video ]';
        break;
      case 'audio':
        previewText = content.isVoiceNote ? '[ Voice Note ]' : '[ Audio ]';
        break;
      case 'document':
        previewText = '[ Document: ' + (content.fileName || 'file') + ' ]';
        break;
      case 'sticker':
        previewText = '[ Sticker ]';
        break;
      default:
        previewText = '[ Message ]';
    }

    // Get sender name
    let senderName = 'You';
    if (!isFromMe) {
      senderName =
        message.senderName ||
        message.sender_name ||
        message.senderPhone ||
        message.sender_phone ||
        'Unknown';
    }

    // Get sender JID for the reply
    const senderJid = this.getMessageSenderJid(message);

    // Capture image data if replying to an image (for AI compose)
    let imageData = null;
    let imageType = null;
    if (content.type === 'image') {
      const mediaData = content.media_data || content.mediaData;
      if (mediaData) {
        imageData = mediaData;
        imageType = content.mime_type || content.mimeType || 'image/jpeg';
      }
    }

    this.replyVisit = Symbol();
    this.replyingTo = {
      messageId: message.id,
      senderJid: senderJid,
      senderName: senderName,
      text: textPreview(previewText, 100),
      isFromMe: isFromMe,
      imageData: imageData,
      imageType: imageType,
    };

    this.updateReplyPreview();

    // Focus the input
    document.getElementById('message-input').focus();
  },

  invalidateReply(reason) {
    if (!this.replyingTo) return;
    if (this.replySource) this.replySource.invalidated = true;
    this.replySource = null;
    this.replyInvalidated = reason;
    this.replyingTo = null;
    this.replyVisit = Symbol();
    this.cancelAiDraft?.();
    this.updateReplyPreview();
  },

  // Only a deliberate cancellation or new selection releases an invalid reply.
  clearReply() {
    this.cancelAiDraft?.();
    this.replyInvalidated = null;
    this.replySource = null;
    this.replyVisit = Symbol();
    this.replyingTo = null;
    this.updateReplyPreview();
  },

  // Update the reply preview UI
  updateReplyPreview() {
    this.updateReplyOnlyControls();
    const previewContainer = document.getElementById('reply-preview');
    if (!previewContainer) return;

    const senderEl = previewContainer.querySelector('.reply-preview-sender');
    const textEl = previewContainer.querySelector('.reply-preview-text');
    const reason = this.replyInvalidated;
    if (senderEl)
      senderEl.textContent = reason || this.replyingTo?.senderName || '';
    if (textEl)
      textEl.textContent = reason
        ? 'Choose Reply again or cancel this reply.'
        : this.replyingTo?.text || '';
    if (reason) previewContainer.classList.add('reply-invalid');
    else previewContainer.classList.remove('reply-invalid');
    if (this.replyingTo || reason) {
      previewContainer.classList.remove('hidden');
    } else {
      previewContainer.classList.add('hidden');
    }
  },

  // Handle reply button click
  handleReplyClick(messageId) {
    // Close any open reaction pickers
    document
      .querySelectorAll('.reaction-picker.show')
      .forEach((el) => el.classList.remove('show'));

    // Find the message in our cache
    if (!this.currentContactId) return;

    const messages = this.messages.get(this.currentContactId);
    if (!messages) return;

    const message = messages.find((m) => m.id === messageId);
    if (message) {
      this.setReplyTo(message);
    }
  },

  // Update send button state
  updateSendButton() {
    const input = document.getElementById('message-input');
    const sendButton = document.getElementById('send-button');
    const dropdownToggle = document.getElementById('send-dropdown-toggle');
    const hasContent =
      input.value.trim() && this.currentContactId && this.connected;

    const send = this.textSendFor?.(this.currentContactId);
    const disabled =
      !hasContent ||
      send?.pending ||
      this.authExpired ||
      this.replyOnlyBlocked() ||
      this.aiDraft?.kind === 'compose';
    sendButton.disabled = Boolean(disabled);
    sendButton.title = send?.pending ? 'Sending message…' : 'Send message';
    const notice = document.getElementById('text-send-notice');
    if (notice) {
      notice.hidden = !send?.notice;
      const status = notice.querySelector('span');
      if (status && status.textContent !== (send?.notice || ''))
        status.textContent = send?.notice || '';
    }
    if (dropdownToggle) dropdownToggle.disabled = Boolean(disabled);
  },

  cancelAiDraft() {
    const request = this.aiDraft;
    if (!request) return;
    request.controller.abort();
    finishDraft(this, request);
  },

  async sendWithAI() {
    const input = document.getElementById('message-input');
    const prompt = input.value.trim();
    if (
      !prompt ||
      !this.currentContactId ||
      this.authExpired ||
      this.replyOnlyBlocked()
    )
      return;
    const request = startDraft(this, 'compose', input);
    const { reply, demo } = request.target;
    const eligible = () => ownsDraft(this, request) && !this.replyOnlyBlocked();
    try {
      let aiMessage;
      if (demo) {
        aiMessage = demoDraft(this, {
          content: { type: 'text', body: prompt },
        });
      } else {
        const requestBody = { prompt };
        if (reply) {
          requestBody.replyToText = reply.text;
          requestBody.replyToSender = reply.senderName;
          if (reply.imageData) {
            requestBody.replyToImage = reply.imageData;
            requestBody.replyToImageType = reply.imageType;
          }
        }
        const response = await this.apiFetch('/api/ai-compose', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(requestBody),
          signal: request.controller.signal,
        });
        const result = await response.json();
        if (
          !response.ok ||
          !result.success ||
          typeof result.message !== 'string' ||
          !result.message.trim()
        )
          throw new Error('AI draft unavailable');
        aiMessage = result.message.trim();
      }
      if (!eligible()) return;
      finishDraft(this, request);
      input.value = aiMessage;
      this.autoResizeTextarea(input);
      this.updateSendButton();
      this.handleDraftInput();
      input.focus();
    } catch {
      if (eligible()) alert('Couldn’t compose the draft. Please try again.');
    } finally {
      finishDraft(this, request);
    }
  },

  async generateAIReply(messageId) {
    const contactId = this.currentContactId;
    if (!contactId || this.authExpired) return;
    const source = () =>
      this.messages.get(contactId)?.find((m) => m.id === messageId);
    const message = source();
    if (!message || removed(message)) return;
    const original = replySource(message, contactId);
    const input = document.getElementById('message-input');
    const button = Array.from(
      document.querySelectorAll('#messages-list .ai-reply-btn'),
    ).find((b) => b.dataset.messageId === messageId);
    const request = startDraft(this, 'reply', input, button);
    const currentSource = () => {
      if (!ownsDraft(this, request)) return null;
      const current = source();
      return current && !replyChange(original, current) ? current : null;
    };
    try {
      let text;
      if (request.target.demo) {
        text = demoDraft(this, message);
      } else {
        const response = await this.apiFetch('/api/ai-reply', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contactId, messageId }),
          signal: request.controller.signal,
        });
        const result = await response.json();
        if (
          !response.ok ||
          !result.success ||
          typeof result.replyText !== 'string' ||
          !result.replyText.trim()
        )
          throw new Error('AI reply unavailable');
        text = result.replyText;
      }
      const current = currentSource();
      if (!current) return;
      finishDraft(this, request);
      this.setReplyTo(current);
      input.value = text;
      this.autoResizeTextarea(input);
      this.updateSendButton();
      this.handleDraftInput();
      input.focus();
    } catch {
      if (currentSource()) alert('Couldn’t draft a reply. Please try again.');
    } finally {
      finishDraft(this, request);
    }
  },

  // Show/hide AI composing indicator
  showAIComposing(show) {
    let indicator = document.getElementById('ai-composing-indicator');

    if (show) {
      if (!indicator) {
        indicator = document.createElement('div');
        indicator.id = 'ai-composing-indicator';
        indicator.className = 'ai-composing';
        indicator.innerHTML = `
          <div class="ai-composing-spinner"></div>
          <span>AI is composing your message...</span>
        `;

        const inputArea = document.querySelector('.message-input-area');
        const inputContainer = document.querySelector('.input-container');
        if (inputArea && inputContainer) {
          inputArea.insertBefore(indicator, inputContainer);
        }
      }
      indicator.style.display = 'flex';
    } else if (indicator) {
      indicator.style.display = 'none';
    }
    this.updateReplyOnlyControls();
  },

  // Auto-resize textarea (expands up to max-height)
  autoResizeTextarea(textarea) {
    textarea.style.height = 'auto';
    textarea.style.height = Math.min(textarea.scrollHeight, 150) + 'px';
  },
};
