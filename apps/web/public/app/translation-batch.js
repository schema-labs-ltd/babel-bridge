import { needsIncomingTranslation } from '../app-state-core.js?v=20261220-batch';

export function translationTarget(app) {
  return {
    contactId: app.currentContactId,
    visit: app.chatVisit,
    session: app.composerSession,
    demo: app.demoMode,
    revision: app.translationRevision,
  };
}

export function canContinue(app, target) {
  return (
    !app.authExpired &&
    app.currentContactId === target.contactId &&
    app.chatVisit === target.visit &&
    app.composerSession === target.session &&
    app.demoMode === target.demo &&
    app.translationRevision === target.revision &&
    app.getContactMetadata(target.contactId).translationEnabled
  );
}

export function sourceFor(row) {
  const { content } = row;
  return {
    id: row.id,
    type: content?.type || row.contentType || row.content_type || 'text',
    text: content?.body || content?.caption || content?.text,
    edit: content?.edited_at_ms || 0,
    language: row.sourceLanguage || row.source_language,
  };
}

export function sameSource(previous, source) {
  return (
    previous &&
    previous.id === source.id &&
    previous.type === source.type &&
    previous.edit === source.edit &&
    previous.text === source.text
  );
}

export function requestInProgress(app, source) {
  const task = app.manualTranslations?.get(source.id);
  if (task && canContinue(app, task.target) && sameSource(task.source, source))
    return task.result;
}

function report(batch) {
  if (!batch.done) {
    if (batch.stopping) return 'Stopping after this message…';
    return `Checking message ${batch.processed + 1} of ${batch.total}…`;
  }
  const summary =
    batch.stopping && batch.processed < batch.total
      ? `Stopped after ${batch.processed} of ${batch.total}.`
      : `Checked ${batch.total} message${batch.total === 1 ? '' : 's'}.`;
  return [
    summary,
    batch.skipped ? `${batch.skipped} skipped.` : '',
    batch.failed ? `${batch.failed} failed.` : '',
  ]
    .filter(Boolean)
    .join(' ');
}

function render(batch) {
  const panel = document.getElementById('translation-progress');
  if (!panel) return;
  panel.hidden = !batch;
  if (!batch) return;
  panel.querySelector('[role="status"]').textContent = report(batch);
  const action = panel.querySelector('#translation-action');
  action.textContent = batch.done ? 'Dismiss' : 'Stop';
  action.disabled = !batch.done && batch.stopping;
  panel.querySelector('#translation-retry').hidden =
    !batch.done || !batch.failed;
}

export const batchMethods = {
  resetTranslationWork({ refreshControls = false } = {}) {
    const batch = this.translationBatch;
    this.translationComparison?.close();
    this.manualTranslations?.clear();
    this.translationRevision = Symbol();
    this.translationBatch = null;
    render(null);
    if (refreshControls && batch && !batch.done) {
      this.updateConversationMenuUI();
      this.renderConversationWorkspace();
    }
  },

  stopOrDismissTranslation() {
    const batch = this.translationBatch;
    if (!batch) return;
    if (batch.done) this.translationBatch = null;
    else batch.stopping = true;
    render(this.translationBatch);
  },

  async translateUntranslatedIncomingMessages(retry = false) {
    const target = translationTarget(this);
    const { contactId } = target;
    if (!contactId || this.authExpired) return;
    if (!canContinue(this, target)) {
      alert(
        'Translation is off for this conversation. Enable Translate messages in Conversation settings first.',
      );
      return;
    }
    const previous = this.translationBatch;
    if (previous && !previous.done && canContinue(this, previous)) return;
    const failures =
      retry && previous?.done && canContinue(this, previous)
        ? previous.failures
        : null;
    // Remember manual work started before or during the batch. A failed
    // individual request must not be automatically retried on reaching it.
    const items = new Map();
    for (const row of this.getUntranslatedIncomingMessagesForCurrentConversation()) {
      const source = sourceFor(row);
      if (!retry || sameSource(failures?.get(row.id), source))
        items.set(row.id, { source, result: requestInProgress(this, source) });
    }
    if (!items.size) {
      this.translationBatch = null;
      render(null);
      this.updateConversationMenuUI();
      this.renderConversationWorkspace();
      return;
    }

    const batch = {
      ...target,
      items,
      total: items.size,
      processed: 0,
      skipped: 0,
      failed: 0,
      stopping: false,
      done: false,
      failures: new Map(),
    };
    this.translationBatch = batch;
    const current = () =>
      this.translationBatch === batch && canContinue(this, batch);
    this.updateConversationMenuUI();
    this.renderConversationWorkspace();
    try {
      for (const [id, item] of items) {
        if (!current() || batch.stopping) break;
        const row = this.messages.get(contactId)?.find((m) => m.id === id);
        if (
          !needsIncomingTranslation(row) ||
          !sameSource(item.source, sourceFor(row))
        ) {
          batch.skipped++;
        } else {
          render(batch);
          const result = await (item.result ??
            this.translateMessage(id, {
              silent: true,
              rerender: false,
            }));
          if (!current()) break;
          if (result === 'failed') {
            batch.failed++;
            batch.failures.set(id, item.source);
          } else if (result !== 'checked') batch.skipped++;
        }
        items.delete(id);
        batch.processed++;
      }
    } finally {
      items.clear();
      if (this.translationBatch === batch) {
        if (!current()) this.resetTranslationWork();
        else {
          batch.done = true;
          render(batch);
          this.refreshCurrentConversationView();
          this.updateConversationMenuUI();
          this.renderConversationWorkspace();
        }
      }
    }
  },
};
