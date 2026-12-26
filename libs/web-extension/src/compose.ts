import {
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import {
  $,
  app,
  call,
  clearError,
  dateLabel,
  error,
  extensions,
  state,
  time,
} from "./state";
import {
  controls,
  drawMessages,
  invalidatePreparation,
  quoteText,
  rememberDraft,
} from "./chats";
import { loadMessages, selectChat } from "./views";

export async function messageAction(
  name: string,
  args: Record<string, unknown>,
) {
  const contact = state.selected;
  if (
    state.view !== "chats" ||
    !contact ||
    state.busy ||
    state.sending ||
    !state.send
  )
    return;
  const action = ++state.actionGeneration;
  state.busy = true;
  controls();
  drawMessages();
  try {
    await call(name, { contact_id: contact.id, ...args });
    if (action === state.actionGeneration && state.selected?.id === contact.id)
      await loadMessages();
  } catch (reason) {
    if (action === state.actionGeneration && state.selected?.id === contact.id)
      error(reason);
  } finally {
    if (
      action === state.actionGeneration &&
      state.selected?.id === contact.id
    ) {
      state.busy = false;
      controls();
      drawMessages();
    }
  }
}

export async function prepare() {
  if (
    state.view !== "chats" ||
    !state.selected ||
    state.busy ||
    state.sending ||
    !state.send
  )
    return;
  const contact = state.selected;
  const text = $<HTMLTextAreaElement>("draft").value.trim();
  if (!text) return;
  const reply = state.reply;
  if (reply && (!reply.id?.trim() || reply.contactId !== contact.id)) {
    error("Choose a message in this conversation before preparing a reply.");
    return;
  }
  const generation = state.chatGeneration;
  const revision = state.draftRevision;
  const action = ++state.actionGeneration;
  const current = () =>
    generation === state.chatGeneration &&
    revision === state.draftRevision &&
    action === state.actionGeneration &&
    state.send &&
    contact.id === state.selected?.id &&
    reply === state.reply;
  state.preparing = action;
  state.busy = true;
  clearError();
  controls();
  try {
    const result = await call("prepare_message", {
      contact_id: contact.id,
      text,
      translation_mode: "auto",
      ...(reply ? { reply_to_message_id: reply.id } : {}),
    });
    if (!current()) return;
    if ((result.replyToMessageId ?? null) !== (reply?.id ?? null))
      throw Error(
        "The prepared reply did not match your selection. Nothing was sent.",
      );
    if (
      !result.preparationToken ||
      !result.finalText ||
      result.recipient?.id !== contact.id
    )
      throw Error(
        "The prepared recipient could not be verified. Nothing was sent.",
      );
    state.prepared = result;
    state.idempotencyKey = crypto.randomUUID();
    $("confirm-recipient").textContent =
      `${result.recipient.name || result.recipient.phone || contact.id} · ${result.recipient.phone || contact.id}`;
    $("confirm-reply").hidden = !reply;
    $("confirm-reply-label").textContent = reply
      ? `Replying to · ${dateLabel(reply.timestamp)} · ${time(reply.timestamp)}`
      : "";
    $("confirm-quote").textContent = reply ? quoteText(reply) : "";
    $("confirm-text").textContent = result.finalText;
    $("confirm-original-text").textContent = result.originalText ?? text;
    $("confirm-original").hidden = !result.translated;
    $("confirm-language").textContent = result.translated
      ? `Translated to ${result.targetLanguage || "the conversation language"}`
      : "This message will be sent as written.";
    $("send-error").hidden = true;
    $<HTMLButtonElement>("confirm-send").disabled = false;
    $<HTMLDialogElement>("confirmation").showModal();
  } catch (reason) {
    if (current()) error(reason);
  } finally {
    if (state.preparing === action) state.preparing = null;
    if (
      action === state.actionGeneration &&
      contact.id === state.selected?.id
    ) {
      state.busy = false;
      controls();
    }
  }
}

export async function send() {
  const prepared = state.prepared;
  if (state.view !== "chats" || !prepared || state.sending || !state.send)
    return;
  if ((prepared.expiresAt ?? 0) <= Date.now()) {
    $("send-error").textContent =
      "This preview expired. Cancel and prepare the message again.";
    $("send-error").hidden = false;
    return;
  }
  if (
    !state.selected ||
    prepared.recipient?.id !== state.selected.id ||
    (prepared.replyToMessageId ?? null) !== (state.reply?.id ?? null)
  ) {
    invalidatePreparation();
    error("The conversation or reply changed. Please review a new message.");
    return;
  }
  state.sending = true;
  $<HTMLButtonElement>("confirm-send").disabled = true;
  $<HTMLButtonElement>("cancel-send").disabled = true;
  $<HTMLTextAreaElement>("draft").disabled = true;
  controls();
  try {
    await call(
      prepared.replyToMessageId ? "reply_to_message" : "send_message",
      {
        preparation_token: prepared.preparationToken,
        idempotency_key: state.idempotencyKey,
      },
    );
    $<HTMLTextAreaElement>("draft").value = "";
    rememberDraft();
    state.reply = null;
    state.prepared = null;
    state.idempotencyKey = "";
    $("confirm-quote").textContent = "";
    $("confirm-reply").hidden = true;
    $<HTMLDialogElement>("confirmation").close();
    await loadMessages();
  } catch (reason) {
    $("send-error").textContent =
      `${reason instanceof Error ? reason.message : String(reason)} Retry uses the same send key to prevent duplicates.`;
    $("send-error").hidden = false;
  } finally {
    state.sending = false;
    $<HTMLButtonElement>("confirm-send").disabled = false;
    $<HTMLButtonElement>("cancel-send").disabled = false;
    $<HTMLTextAreaElement>("draft").disabled = false;
    controls();
  }
}

export function hostContext() {
  const context = app.getHostContext();
  if (context?.theme) applyDocumentTheme(context.theme);
  if (context?.styles?.variables)
    applyHostStyleVariables(context.styles.variables);
  $("expand").hidden =
    !context?.availableDisplayModes?.includes("fullscreen") ||
    context.displayMode === "fullscreen";
  const link = extensions.deepLink.getCurrent()?.url;
  if (link && link !== state.lastDeepLink) {
    state.lastDeepLink = link;
    const linkGeneration = ++state.linkGeneration;
    try {
      const url = new URL(link, "https://extension.invalid");
      if (url.origin !== "https://extension.invalid") return;
      const match = /^\/chats\/([^/]+)$/.exec(url.pathname);
      if (match) {
        const id = decodeURIComponent(match[1]);
        if (state.view !== "chats" || id !== state.selected?.id) {
          const generation = state.chatGeneration;
          const view = state.viewGeneration;
          void call("open_chat", { contact_id: id })
            .then((result) => {
              if (
                generation === state.chatGeneration &&
                view === state.viewGeneration &&
                linkGeneration === state.linkGeneration &&
                result.contact?.id === id
              )
                return selectChat(
                  result.contact,
                  result,
                  state.view === "chats",
                );
            })
            .catch((reason) => {
              if (
                generation === state.chatGeneration &&
                view === state.viewGeneration &&
                linkGeneration === state.linkGeneration
              )
                error(reason);
            });
        }
      }
    } catch (reason) {
      error(reason);
    }
  }
}
