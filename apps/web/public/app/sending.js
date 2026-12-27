// Sending messages, images and reactions.

import { replyChange } from './message-version.js?v=20261226-quote';
import {
  simulateTranslation,
  upsertDraft,
} from '../app-state.js?v=20261103-web-conversation';

// A linked-device echo can carry the delivered text and receipt before the
// response with the quote and translation arrives. Never undo a later edit.
function completeEcho(echo, sent) {
  if (
    !echo ||
    echo.content?.type !== 'text' ||
    echo.content.edited_at_ms ||
    !(echo.isFromMe || echo.is_from_me)
  )
    return false;
  let changed = false;
  if (sent.replyContext && !echo.replyContext && !echo.content.reply_context) {
    echo.replyContext = sent.replyContext;
    changed = true;
  }
  if (sent.isTranslated) {
    if (!echo.isTranslated && !echo.is_translated) {
      echo.isTranslated = true;
      changed = true;
    }
    for (const [key, alias] of [
      ['originalText', 'original_text'],
      ['translatedText', 'translated_text'],
      ['sourceLanguage', 'source_language'],
    ]) {
      if (sent[key] && !echo[key] && !echo[alias]) {
        echo[key] = sent[key];
        changed = true;
      }
    }
    if (
      sent.content.showTranslatedPrimary &&
      !echo.content.showTranslatedPrimary &&
      !echo.content.show_translated_primary
    ) {
      echo.content.showTranslatedPrimary = true;
      changed = true;
    }
  }
  return changed;
}

export const sendingMethods = {
  textSendFor(contactId) {
    const send = this.textSends?.get(contactId);
    if (
      send &&
      !this.authExpired &&
      send.session === this.composerSession &&
      send.demo === this.demoMode
    )
      return send;
  },

  // Send a message
  async sendMessage() {
    const input = document.getElementById('message-input');
    const original = input.value;
    const text = original.trim();

    if (!text || !this.currentContactId || this.replyOnlyBlocked()) return;

    if (
      this.aiDraft?.kind === 'compose' ||
      this.authExpired ||
      this.textSendFor(this.currentContactId)?.pending
    )
      return;
    this.cancelAiDraft?.();
    const target = this.composerTarget();
    const { contactId, visit, session, demo } = target;
    const revision = this.draftRevision;
    const view = this.reading;
    const capturedReply = this.replyingTo ? { ...this.replyingTo } : null;
    const sendButton = document.getElementById('send-button');
    sendButton.disabled = true;

    // Capture reply state before clearing
    const replyTo = capturedReply ? capturedReply.messageId : null;
    const replyToSender = capturedReply ? capturedReply.senderJid : null;

    if (this.demoMode) {
      const replyContext = capturedReply ? { ...capturedReply } : null;
      const metadata = this.getContactMetadata(contactId);
      const targetLanguage = metadata.targetLanguage || 'Spanish';
      const translatedText =
        metadata.translationEnabled === true
          ? simulateTranslation(text, targetLanguage)
          : null;
      const sendOriginalFollowUp = Boolean(
        metadata.sendOriginalFollowUp && translatedText,
      );
      const localMessage = {
        id: `demo-out-${Date.now()}`,
        timestamp: Date.now(),
        contactId: contactId,
        isFromMe: true,
        isForwarded: false,
        senderJid: this.getMessageSenderJid({ isFromMe: true }),
        content: {
          type: 'text',
          body: text,
          showTranslatedPrimary: sendOriginalFollowUp,
        },
        isTranslated: Boolean(translatedText),
        originalText: text,
        translatedText,
        sourceLanguage: targetLanguage,
        replyContext,
      };

      input.value = '';
      this.drafts = upsertDraft(this.drafts, contactId, '');
      this.persistDrafts();
      this.renderQuickReplies();
      this.clearReply();
      this.updateSendButton();
      this.autoResizeTextarea(input);

      if (!this.messages.has(contactId)) {
        this.messages.set(contactId, []);
      }
      this.messages.get(contactId).push(localMessage);
      if (sendOriginalFollowUp) {
        this.messages.get(contactId).push({
          id: `demo-original-${Date.now()}`,
          timestamp: Date.now() + 1,
          contactId: contactId,
          isFromMe: true,
          isForwarded: false,
          senderJid: this.getMessageSenderJid({ isFromMe: true }),
          content: { type: 'text', body: text },
          isTranslated: false,
        });
      }
      this.refreshCurrentConversationView(localMessage);
      this.scrollToBottom();
      this.updateContactInList(localMessage);
      this.renderConversationWorkspace();
      sendButton.disabled = this.replyOnlyBlocked();
      this.updateSendButton();
      return;
    }

    // Only the small status object lives in the map, never draft or quote text.
    const operation = { session, demo, pending: true };
    this.textSends ??= new Map();
    this.textSends.set(contactId, operation);
    const active = () => this.textSendFor(contactId) === operation;
    const source = this.replySource;
    const retired = new Error('Quoted message changed');
    const canQuote = () => {
      if (!source) return true;
      if (source.invalidated) return false;
      const row = this.messages
        .get(contactId)
        ?.find((entry) => entry.id === source.id);
      // An active older quote can be outside a partial refresh. Once we
      // navigate away, require the original row to still be verifiable.
      return row ? !replyChange(source, row) : this.replySource === source;
    };
    const uncertain =
      'Couldn’t confirm delivery. Check this chat before retrying.';
    let confirmed = false;
    this.updateSendButton();
    try {
      const requestBody = {
        contactId: contactId,
        text: text,
      };

      // Add reply params if replying
      if (replyTo) {
        requestBody.replyTo = replyTo;
        if (replyToSender) {
          requestBody.replyToSender = replyToSender;
        }
        requestBody.replyToText = capturedReply?.text || null;
        requestBody.replyToSenderName = capturedReply?.senderName || null;
      }

      const response = await this.apiFetch('/api/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
        beforeSend() {
          if (!active()) throw new Error('Session changed');
          // Hashing the send body is asynchronous. Preserve a confirmed
          // choice across navigation, but never dispatch a stale source.
          if (!canQuote()) throw retired;
        },
      });

      const result = await response.json();
      if (!active()) return;

      if (
        !response.ok ||
        result?.success === false ||
        typeof result?.messageId !== 'string' ||
        !result.messageId.trim()
      ) {
        if (response.headers?.get('X-Delivery-State') === 'failed')
          operation.notice =
            'Message not sent. Check your draft and try again.';
        else operation.notice = uncertain;
        return;
      }
      confirmed = true;

      // Save reply context before clearing (for local message display)
      const replyContext = capturedReply ? { ...capturedReply } : null;

      if (
        this.ownsComposerTarget(target) &&
        !this.aiDraft &&
        this.draftRevision === revision &&
        document.getElementById('message-input') === input &&
        input.value === original
      ) {
        input.value = '';
        this.drafts = upsertDraft(this.drafts, contactId, '');
        this.persistDrafts();
        this.renderQuickReplies();
        this.clearReply();
        this.updateSendButton();
        this.autoResizeTextarea(input);
      }
      this.scheduleRenderContacts();

      // Create a local message representation with translation info from response
      const localMessage = {
        id: result.messageId,
        timestamp: result.timestamp || Date.now(),
        contactId: contactId,
        isFromMe: true,
        isForwarded: false,
        senderJid: this.getMessageSenderJid({ isFromMe: true }),
        content: {
          type: 'text',
          body: text,
          showTranslatedPrimary:
            result.originalFollowUpSent ||
            Boolean(result.originalFollowUpError),
        },
        // Include translation info if the message was translated
        isTranslated: result.isTranslated || false,
        originalText: result.isTranslated ? text : null, // What user typed (English)
        translatedText: result.translatedText || null, // What was sent (foreign language)
        sourceLanguage: result.sourceLanguage || null, // Target language
        // Include reply context if this was a reply
        replyContext: replyContext,
      };

      // Add to local store and display
      if (!this.messages.has(contactId)) {
        this.messages.set(contactId, []);
      }

      const messages = this.messages.get(contactId);
      // Either echo can precede the response, independently of the other.
      const added = [];
      const originalId =
        result.originalFollowUpSent && result.originalMessageId;
      const index = messages.findIndex((m) => m.id === localMessage.id);
      const next = originalId
        ? messages.findIndex((m) => m.id === originalId)
        : -1;
      const echo = messages[index];
      let reconcile = completeEcho(echo, localMessage);
      if (!echo) {
        if (next < 0) messages.push(localMessage);
        else messages.splice(next, 0, localMessage);
        added.push(localMessage);
      } else if (
        next >= 0 &&
        index > next &&
        echo.timestamp === messages[next].timestamp
      ) {
        // WhatsApp timestamps can tie. The translation was sent first.
        messages.splice(index, 1);
        messages.splice(next, 0, echo);
        reconcile = true;
      }
      if (originalId && next < 0 && originalId !== localMessage.id) {
        const followUp = {
          id: originalId,
          timestamp: result.originalTimestamp || localMessage.timestamp,
          contactId,
          isFromMe: true,
          isForwarded: false,
          senderJid: localMessage.senderJid,
          content: { type: 'text', body: text },
          isTranslated: false,
        };
        messages.push(followUp);
        added.push(followUp);
      }
      if (added.length) messages.sort((a, b) => a.timestamp - b.timestamp);
      if (this.currentContactId === contactId) {
        if (added.length || reconcile)
          this.refreshCurrentConversationView(
            !reconcile && added.length === 1 ? added[0] : undefined,
          );
        // The live echo can precede the acknowledgement. Only this visit
        // follows the send, including when the echo already added the row.
        if (this.chatVisit === visit && this.reading === view)
          this.scrollToBottom();
        this.updateChatHeaderNote();
        this.renderConversationWorkspace();
      }

      // Update contact list
      for (const message of added) this.updateContactInList(message);

      // Refresh usage stats if translation occurred
      if (result.isTranslated) {
        this.fetchGlobalUsage();
        this.fetchConversationUsage(contactId);
      }

      if (result.originalFollowUpError)
        operation.notice =
          'Translation sent. Check the chat for the original before sending it again.';
    } catch (error) {
      if (error === retired) {
        if (source === this.replySource)
          this.invalidateReply('Message changed');
        else if (!this.replyInvalidated || this.currentContactId !== contactId)
          operation.notice = 'Message not sent. Choose a reply again.';
        return;
      }
      operation.notice = confirmed
        ? 'Message sent. Refresh to see the latest messages.'
        : uncertain;
    } finally {
      if (active()) {
        operation.pending = false;
        if (!operation.notice) this.textSends.delete(contactId);
        if (this.currentContactId === contactId) this.updateSendButton();
      }
    }
  },

  composerTarget() {
    return {
      contactId: this.currentContactId,
      visit: this.chatVisit,
      session: this.composerSession,
      demo: this.demoMode,
      reply: this.replyingTo,
      replyVisit: this.replyVisit,
    };
  },

  ownsComposerTarget(target) {
    return Boolean(
      target &&
      this.currentContactId === target.contactId &&
      this.chatVisit === target.visit &&
      this.replyVisit === target.replyVisit &&
      this.replyingTo === target.reply &&
      this.composerSession === target.session &&
      this.demoMode === target.demo,
    );
  },

  async sendImage(file, target = this.composerTarget()) {
    if (!file || !target.contactId) return;
    const { contactId, reply, session, demo } = target;
    const view = this.reading;
    const signedIn = () =>
      !this.authExpired &&
      session === this.composerSession &&
      demo === this.demoMode;
    const sameSelection = () =>
      signedIn() && this.ownsComposerTarget(target) && !this.replyOnlyBlocked();
    const selectionChanged = new Error('Photo selection changed');
    const cancelled = () => {
      if (signedIn())
        alert(
          'Photo not sent. Check the chat and reply, then select the photo again.',
        );
    };
    if (!sameSelection()) return cancelled();
    if (this.ownsComposerTarget(this.photoUpload)) return;

    // Check file size (limit to 16MB)
    if (file.size > 16 * 1024 * 1024) {
      alert('Image is too large. Maximum size is 16MB.');
      return;
    }

    // Check file type
    const allowedImageTypes = new Set([
      'image/jpeg',
      'image/png',
      'image/gif',
      'image/webp',
    ]);
    if (!allowedImageTypes.has(String(file.type || '').toLowerCase())) {
      alert('Please select a JPEG, PNG, GIF, or WebP image file.');
      return;
    }

    this.photoUpload = target;
    this.updateReplyOnlyControls();
    const replyContext = reply ? { ...reply } : null;
    try {
      const mediaData = await this.fileToBase64(file);
      if (!sameSelection()) return cancelled();
      const body = { contactId, mediaData, mimeType: file.type, caption: null };
      if (replyContext?.messageId) {
        body.replyTo = replyContext.messageId;
        if (replyContext.senderJid) body.replyToSender = replyContext.senderJid;
        body.replyToText = replyContext.text || null;
        body.replyToSenderName = replyContext.senderName || null;
      }

      let result;
      if (demo) {
        result = { messageId: 'demo-img-' + Date.now() };
      } else {
        const response = await this.apiFetch('/api/send-image', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          beforeSend() {
            if (!sameSelection()) throw selectionChanged;
          },
        });
        result = await response.json();
        if (!response.ok || result.success === false)
          throw new Error('Unconfirmed photo');
      }
      if (!signedIn()) return;
      if (reply && this.ownsComposerTarget(target)) this.clearReply();

      const localMessage = {
        id: result.messageId || 'temp-img-' + Date.now(),
        timestamp: result.timestamp || Date.now(),
        contactId,
        isFromMe: true,
        isForwarded: false,
        senderJid: this.getMessageSenderJid({ isFromMe: true }),
        content: { type: 'image', mime_type: file.type, media_data: mediaData },
        replyContext,
      };
      if (!this.messages.has(contactId)) this.messages.set(contactId, []);
      const messages = this.messages.get(contactId);
      const added = !messages.some((m) => m.id === localMessage.id);
      if (added) messages.push(localMessage);
      if (
        this.currentContactId === contactId &&
        this.chatVisit === target.visit
      ) {
        if (added) this.refreshCurrentConversationView(localMessage);
        if (this.reading === view) this.scrollToBottom();
      }
      this.updateContactInList(localMessage);
    } catch (error) {
      if (error === selectionChanged) return cancelled();
      if (signedIn())
        alert(
          'Could not confirm photo delivery. Check the original chat before retrying.',
        );
    } finally {
      if (this.photoUpload === target) {
        this.photoUpload = null;
        if (signedIn() && this.ownsComposerTarget(target))
          this.updateReplyOnlyControls();
      }
    }
  },

  // Convert file to base64
  fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        // Remove the data URL prefix (e.g., "data:image/jpeg;base64,")
        const base64 = reader.result.split(',')[1];
        resolve(base64);
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  },

  // Send a reaction to a message
  async sendReaction(messageId, contactId, senderJid, emoji) {
    // Close any open reaction pickers
    document
      .querySelectorAll('.reaction-picker.show')
      .forEach((el) => el.classList.remove('show'));

    if (!messageId || !contactId) {
      console.error('Missing messageId or contactId for reaction');
      return;
    }

    try {
      const response = await this.apiFetch('/api/react', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contactId: contactId,
          messageId: messageId,
          senderJid: senderJid || null,
          emoji: emoji,
        }),
      });

      const result = await response.json();

      if (!response.ok) {
        throw new Error(result.error || 'Failed to send reaction');
      }

      if (result.success === false)
        throw new Error(result.error || 'Failed to send reaction');
      this.handleReactionMessage(
        result.reaction || {
          id: `confirmed-reaction-${crypto.randomUUID()}`,
          contactId,
          timestamp: Date.now(),
          isFromMe: true,
          contentType: 'Reaction',
          content: { type: 'reaction', target_message_id: messageId, emoji },
        },
      );

      console.log('Reaction sent successfully');
    } catch (err) {
      console.error('Failed to send reaction:', err);
      alert('Failed to send reaction: ' + err.message);
    }
  },
};
