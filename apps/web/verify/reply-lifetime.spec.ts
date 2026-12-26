import type { Page, WebSocketRoute } from "@playwright/test";
import { expect, openApp, openChat, test } from "./support.ts";

const contactId = "447700900003@s.whatsapp.net";
const original = {
  id: "FAKE-S1",
  contactId,
  timestamp: 1700000000000,
  isFromMe: false,
  content: { type: "text", body: "Initial text" },
};
const edited = {
  ...original,
  content: { type: "text", body: "New wording", edited_at_ms: 1700000001000 },
};

async function setup(page: Page, replyOnly = false) {
  let stream!: WebSocketRoute;
  await page.routeWebSocket(
    (url) => url.pathname === "/ws",
    (route) => {
      stream = route;
      route.connectToServer();
    },
  );
  await page.route("**/api/contacts/*/settings", (route) =>
    route.fulfill({ json: { replyOnly, translationEnabled: false } }),
  );
  const messages = (url: URL) =>
    url.pathname === "/api/messages/" + encodeURIComponent(contactId);
  await page.route(messages, (route) =>
    route.fulfill({ json: { messages: [original], hasMore: false } }),
  );
  const sends: unknown[] = [];
  await page.route("**/api/send", (route) => {
    sends.push(route.request().postDataJSON());
    return route.fulfill({
      json: {
        success: true,
        messageId: "synthetic-sent",
        timestamp: original.timestamp + 5000,
      },
    });
  });
  await openApp(page);
  await openChat(page, contactId);
  const source = page.locator('.message[data-message-id="FAKE-S1"]');
  const reply = source.locator('[data-message-action="reply"]');
  await reply.press("Enter");
  const draft = page.locator("#message-input");
  const quote = page.locator("#reply-preview");
  const send = page.locator("#send-button");
  const dismiss = page.locator("#reply-preview-close");
  await expect(quote).toContainText("Initial text");
  await draft.fill("My draft");
  await expect(send).toBeEnabled();
  const update = (message: object) =>
    stream.send(JSON.stringify({ type: "message_updated", message }));
  return {
    source,
    reply,
    draft,
    quote,
    send,
    dismiss,
    update,
    sends,
    stream,
    messages,
  };
}

test("an edit retires only its own quote and lets the writer choose the new wording", async ({
  page,
}, info) => {
  const { source, reply, draft, quote, send, update, sends } =
    await setup(page);
  update({ ...edited, contactId: "another-chat" });
  update({
    ...original,
    deliveryStatus: "read",
    translatedText: "Translated",
    isTranslated: true,
  });
  await expect(quote).toContainText("Initial text");
  update(edited);
  await expect(source).toContainText("New wording");
  await expect(quote).toContainText("Message edited");
  await expect(quote).not.toContainText("Initial text");
  await expect(send).toBeDisabled();
  await expect(page.locator("#voice-record-button")).toBeDisabled();
  await expect(page.locator("#attach-button")).toBeDisabled();
  await expect(draft).toHaveValue("My draft");
  await quote.screenshot({ path: info.outputPath("reply-retired.png") });
  await draft.fill("Revised draft");
  await draft.press("Control+Enter");
  expect(sends).toEqual([]);
  await reply.press("Enter");
  await expect(quote).toContainText("New wording");
  update(original);
  await expect(send).toBeEnabled();
  await send.click();
  await expect(draft).toHaveValue("");
  expect(sends).toEqual([
    expect.objectContaining({
      text: "Revised draft",
      replyTo: original.id,
      replyToText: "New wording",
    }),
  ]);
});

test("a revocation without an edit clock stops a voice preview and keeps Reply only enforced", async ({
  page,
}) => {
  const { source, reply, draft, quote, send, dismiss, update, sends } =
    await setup(page, true);
  update(edited);
  await expect(quote).toContainText("Message edited");
  await reply.press("Enter");
  await expect(quote).toContainText("New wording");
  await page.locator("#voice-record-button").click();
  const dialog = page.locator("dialog.voice-dialog");
  await expect(dialog).toBeVisible();
  update({ ...original, content: { type: "revoked" } });
  await expect(dialog).toBeHidden();
  await expect(quote).toContainText("Message unavailable");
  await expect(quote).not.toContainText("New wording");
  update(edited);
  await expect(source).not.toContainText("New wording");
  await expect(reply).toHaveCount(0);
  await dismiss.click();
  await expect(quote).toBeHidden();
  await expect(page.locator("#reply-only-hint")).toBeVisible();
  await expect(send).toBeDisabled();
  await expect(draft).toHaveValue("My draft");
  expect(sends).toEqual([]);
});

test("a complete refresh missing the source requires deliberate cancellation before an unquoted send", async ({
  page,
}) => {
  const { draft, quote, send, dismiss, sends, stream, messages, source } =
    await setup(page);
  await page.route(messages, (route) =>
    route.fulfill({ json: { messages: [], hasMore: false } }),
  );
  stream.send(JSON.stringify({ type: "resync" }));
  await expect(quote).toContainText("Message unavailable");
  await expect(source).toHaveCount(0);
  await expect(send).toBeDisabled();
  expect(sends).toEqual([]);
  await dismiss.click();
  await expect(draft).toHaveValue("My draft");
  await expect(send).toBeEnabled();
  await send.click();
  await expect(draft).toHaveValue("");
  expect(sends).toEqual([{ contactId, text: "My draft" }]);
});
