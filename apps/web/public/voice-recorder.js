export function voicePayload(contactId, mediaData, reply) {
  return {
    contactId,
    mediaData,
    replyTo: reply?.messageId || null,
    replyToSender: reply?.senderJid || null,
    replyToText: reply?.text || null,
  };
}

function stopTracks(stream) {
  stream?.getTracks().forEach((track) => track.stop());
}

function clearAudio(container) {
  for (const player of container.querySelectorAll('audio')) {
    player.pause();
    player.removeAttribute('src');
    player.load();
  }
  container.replaceChildren();
}

function encode(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(new Error('Could not read the recording.'));
    reader.readAsDataURL(blob);
  });
}

export function setupVoiceRecorder(
  app,
  { el, button, api, preference, preview },
) {
  const dialog = el('dialog', null, 'voice-dialog');
  dialog.setAttribute('aria-label', 'Voice note');
  document.body.append(dialog);
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    if (!app.voiceRecording?.sending) app.voiceRecording?.cancel();
  });
  // Native close events are queued. A later opening may already be waiting
  // for settings, or showing a different recording in this same dialog.
  dialog.addEventListener('close', () => {
    if (!dialog.open && app.voiceRecording?.shown) app.voiceRecording.cancel();
  });
  window.addEventListener('pagehide', () => app.voiceRecording?.cancel());

  const recordButton = button('Record voice note', open);
  recordButton.id = 'voice-record-button';
  recordButton.title = 'Record a voice note';
  recordButton.textContent = '🎙';
  recordButton.setAttribute('aria-label', 'Record voice note');
  document.getElementById('message-input')?.before(recordButton);

  async function open() {
    if (
      !app.currentContactId ||
      app.authExpired ||
      app.replyOnlyBlocked() ||
      dialog.open
    )
      return;
    app.voiceRecording?.cancel();
    let target = app.composerTarget();
    const { contactId, reply } = target;
    const session = app.avatarSession?.signal;
    const preparation = new AbortController();
    const owner = { check, cancel, shown: false, sending: false };
    app.voiceRecording = owner;
    session?.addEventListener('abort', cancel, { once: true });
    let stream, recorder, timer;
    let clearingReply = false;
    let sent = false;

    function cleanRecording() {
      clearInterval(timer);
      if (recorder) {
        recorder.onstop = recorder.ondataavailable = recorder.onerror = null;
        try {
          if (recorder.state !== 'inactive') recorder.stop();
        } catch {
          // A recorder can already have lost its source. Still release every track.
        }
        recorder = null;
      }
      stopTracks(stream);
      stream = null;
    }

    function cancel() {
      if (app.voiceRecording !== owner) return;
      app.voiceRecording = null;
      session?.removeEventListener('abort', cancel);
      preparation.abort();
      cleanRecording();
      dialog.close();
      clearAudio(dialog);
    }

    function check() {
      if (app.voiceRecording !== owner) return false;
      if (
        app.authExpired ||
        session?.aborted ||
        (owner.shown && !dialog.open) ||
        (!clearingReply &&
          (!app.ownsComposerTarget(target) ||
            (!sent && app.replyOnlyBlocked())))
      ) {
        cancel();
        return false;
      }
      return true;
    }

    let settings;
    try {
      settings = await app.conversationSettingsClient.load(contactId);
    } catch (error) {
      if (check()) {
        cancel();
        alert(error.message);
      }
      return;
    }
    if (!check()) return;
    if (settings.replyOnly && (!reply || reply.isFromMe !== false)) {
      cancel();
      alert(
        'Reply only · Choose an incoming message and tap Reply before recording.',
      );
      return;
    }
    dialog.replaceChildren(el('h3', 'Voice note'));
    if (settings.translationEnabled) {
      const prefs = el('div');
      dialog.append(prefs);
      await preference(prefs, 'outgoing');
      if (!check()) return;
    }
    const status = el(
      'p',
      settings.translationEnabled
        ? 'Record up to three minutes. Listen to the translation before sending.'
        : 'Translation is off. Record up to three minutes and review your original recording before sending.',
    );
    status.setAttribute('role', 'status');
    const content = el('div', null, 'voice-preview');
    const controls = el('div', null, 'voice-actions');
    const close = button('Close', cancel);
    const record = button('Start recording', capture);
    controls.append(record, close);
    dialog.append(status, content, controls);
    dialog.showModal();
    owner.shown = true;

    function finish() {
      record.disabled = true;
      try {
        if (recorder.state !== 'inactive') recorder.stop();
      } catch {
        recorder.onerror?.();
      }
    }

    async function capture() {
      if (!check() || record.disabled || sent) return;
      record.disabled = true;
      if (recorder) {
        finish();
        return;
      }
      try {
        if (
          !navigator.mediaDevices?.getUserMedia ||
          typeof MediaRecorder === 'undefined'
        )
          throw new Error(
            'Recording requires HTTPS or localhost and a browser with microphone support.',
          );
        status.textContent = 'Waiting for microphone access…';
        // Permission cannot be cancelled by the page. Retire its own stream
        // immediately if the dialog, account, chat or quote has moved on.
        const acquired = await navigator.mediaDevices.getUserMedia({
          audio: true,
        });
        if (!check()) {
          stopTracks(acquired);
          return;
        }
        stream = acquired;
        const mimeType = [
          'audio/webm;codecs=opus',
          'audio/mp4',
          'audio/ogg;codecs=opus',
        ].find((type) => MediaRecorder.isTypeSupported(type));
        const take = new MediaRecorder(
          stream,
          mimeType ? { mimeType } : undefined,
        );
        recorder = take;
        const chunks = [];
        take.ondataavailable = (event) => chunks.push(event.data);
        take.onerror = () => {
          if (!check() || recorder !== take) return;
          cleanRecording();
          record.disabled = false;
          record.textContent = 'Start recording';
          status.textContent = 'Recording failed. Please try again.';
        };
        take.onstop = () => {
          if (!check() || recorder !== take) return;
          cleanRecording();
          void prepare(new Blob(chunks, { type: take.mimeType }));
        };
        take.start();
        record.disabled = false;
        record.textContent = 'Stop and review';
        let seconds = 0;
        status.textContent = 'Recording · 0s / 180s';
        timer = setInterval(() => {
          if (!check() || recorder !== take) return;
          seconds++;
          status.textContent = `Recording · ${seconds}s / 180s`;
          if (seconds >= 180 && take.state === 'recording') finish();
        }, 1000);
      } catch (error) {
        if (!check()) return;
        cleanRecording();
        status.textContent = error.message;
        record.disabled = false;
      }
    }

    async function prepare(blob) {
      record.disabled = true;
      status.textContent = 'Preparing voice note…';
      try {
        if (blob.size > 16 * 1024 * 1024)
          throw new Error('Recording is too large. Please use a shorter note.');
        const data = await encode(blob);
        if (!check()) return;
        const note = await api(
          '/api/voice/prepare',
          voicePayload(contactId, data, reply),
          'POST',
          { signal: preparation.signal },
        );
        if (!check()) return;
        preview(content, note);
        record.hidden = true;
        status.textContent = 'Listen to the recording, then send when ready.';
        offerSend(note);
      } catch (error) {
        if (!check()) return;
        status.textContent = error.message;
        record.disabled = false;
        record.textContent = 'Record again';
      }
    }

    function offerSend(note) {
      const again = button('Record again', () => {
        if (!check() || owner.sending) return;
        clearAudio(content);
        send.remove();
        again.remove();
        record.disabled = record.hidden = false;
        record.textContent = 'Start recording';
        status.textContent = 'Ready to record';
      });
      const send = button(
        note.isTranslated === false
          ? 'Send voice note'
          : 'Send translated voice note',
        async () => {
          if (!check() || owner.sending || sent) return;
          owner.sending = true;
          send.disabled = close.disabled = again.disabled = true;
          status.textContent = 'Sending…';
          let result;
          try {
            result = await api(
              '/api/voice/send',
              { preparationId: note.id },
              'POST',
              {
                beforeSend() {
                  if (!check())
                    throw new Error('Voice note selection changed.');
                },
              },
            );
          } catch (error) {
            if (!check()) return;
            status.textContent = error.message;
            send.textContent = 'Check send result';
            send.disabled = again.disabled = false;
            return;
          } finally {
            owner.sending = false;
            close.disabled = false;
          }
          if (!check()) return;
          sent = true;
          status.textContent = result.warning || 'Voice note sent';
          send.remove();
          again.remove();
          if (reply) {
            clearingReply = true;
            try {
              app.clearReply();
              target = app.composerTarget();
            } finally {
              clearingReply = false;
            }
          }
          await app.loadContacts();
          if (check()) await app.loadMessages(contactId);
        },
      );
      controls.prepend(send, again);
    }
  }
}
