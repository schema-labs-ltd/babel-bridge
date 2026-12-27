import type { Locator, WebSocketRoute } from "@playwright/test";
import { expect, openApp, openChat, test } from "./support.ts";

const chat = "447700900003@s.whatsapp.net";
const prefix =
  "  أين نلتقي؟\n<img src=x onerror=alert(1)> & <i>text</i>\n".padEnd(119, "س");
const original =
  prefix +
  "🍎" +
  "عند المدخل الرئيسي\n".repeat(90) +
  "الرسالة".repeat(65) +
  "\nEnd of message  ";
const translation = "Where shall we meet?\nBy the main entrance.";
const action = { name: "Compare original and translation" };

test("Compare translations without leaving a reply or sending message text", async ({
  page,
  guard,
}, info) => {
  const rows = Array.from({ length: 28 }, (_, i) => ({
    id: "sample-" + i,
    timestamp: 1797638400000 + i * 1000,
    contactId: chat,
    isFromMe: true,
    content: { type: "text", body: "Sample " + i },
  }));
  // The preceding message reflows across many lines on a phone. The new
  // landscape scroll range can be shorter than the original reading offset.
  rows[11].content.body = "A long message before the comparison. ".repeat(120);
  const incoming = {
    ...rows[12],
    id: 't"] & #. /[b',
    isFromMe: false,
    isTranslated: true,
    translatedText: translation,
    sourceLanguage: "Arabic",
    content: { type: "text", body: original },
  };
  const outgoing = {
    ...rows[13],
    isTranslated: true,
    originalText: "Meet by the café.",
    translatedText: "Nos vemos en el café.",
    sourceLanguage: "Spanish",
    content: {
      type: "text",
      body: "Meet by the café.",
      showTranslatedPrimary: true,
    },
  };
  const caption = {
    ...rows[14],
    isFromMe: false,
    isTranslated: true,
    translatedText: "An apple",
    content: { type: "image", caption: "Una manzana", has_media: true },
  };
  rows.splice(12, 3, incoming, outgoing, {
    ...caption,
    content: { ...caption.content, body: "" },
  });
  await page.route(
    (url) => url.pathname === "/api/messages/" + encodeURIComponent(chat),
    (route) => route.fulfill({ json: { messages: rows, hasMore: false } }),
  );
  // The fixture replaces message storage. Validate its synthetic receipts here
  // instead of sending unknown IDs to the release server.
  await page.route(
    "/api/contacts/" + encodeURIComponent(chat) + "/read",
    (route) => {
      const { messageIds } = route.request().postDataJSON();
      expect(messageIds.length).toBeGreaterThan(0);
      for (const id of messageIds)
        expect([incoming.id, caption.id]).toContain(id);
      return route.fulfill({ json: { success: true, unreadCount: 0 } });
    },
  );
  let stream!: WebSocketRoute;
  await page.routeWebSocket(
    (url) => url.pathname === "/ws",
    (route) => {
      stream = route;
      route.connectToServer();
    },
  );
  // Never touch a developer's clipboard, even on browsers that grant access.
  await page.addInitScript(() => {
    const writes: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        async writeText(value: string) {
          writes.push(value);
          if (writes.length === 3) throw new Error("private clipboard details");
          if (writes.length === 4)
            await new Promise<void>((resolve) =>
              window.addEventListener("finish-test-copy", () => resolve(), {
                once: true,
              }),
            );
        },
        writes,
      },
    });
  });
  const writes = () =>
    page.evaluate(
      () => (navigator.clipboard as unknown as { writes: string[] }).writes,
    );
  await openApp(page);
  await openChat(page, chat);
  const input = page.locator("#message-input");
  const list = page.locator("#messages-list");
  const preview = page.locator("#reply-preview");
  await input.fill("My unfinished reply");
  await list
    .locator(
      '.message[data-message-id="sample-27"] [data-message-action="reply"]',
    )
    .press("Enter");
  await expect(preview).toContainText("Sample 27");
  const trigger = list.getByRole("button", action).first();
  await trigger.scrollIntoViewIfNeeded();
  const activate = async (control: Locator) => {
    if (info.project.use.hasTouch) await control.tap();
    else await control.press("Enter");
  };
  const dialog = page.getByRole("dialog", { name: "Message translation" });
  const close = dialog.getByRole("button", { name: "Close" });
  const body = dialog.getByRole("region", { name: "Message versions" });
  const offset = () => list.evaluate((el) => el.scrollTop);
  await guard.waitForApiIdle();
  const unexpected: string[] = [];
  page.on("request", (req) => {
    const path = new URL(req.url()).pathname;
    if (/^\/api\/(?:send|media|translate)/.test(path)) unexpected.push(path);
  });
  const before = await offset();
  expect(await trigger.evaluate((el) => el.tabIndex)).toBe(0);
  // The preview cutoff falls inside the emoji. Show only whole characters.
  expect(
    await trigger.locator(".original-tooltip [dir=auto]").textContent(),
  ).toBe(prefix + "…");
  if (!info.project.use.hasTouch) {
    await trigger.hover();
    await expect(trigger.locator(".original-tooltip")).toBeVisible();
  }
  await activate(trigger);
  await expect(close).toBeFocused();
  await expect(dialog.locator("h3")).toHaveText([
    "Translation",
    "Original messageArabic",
  ]);
  expect(await dialog.locator("p").allTextContents()).toEqual([
    translation,
    original,
  ]);
  await expect(dialog.locator("p").last()).toHaveCSS("direction", "rtl");
  await expect(dialog.locator("img, i, a, audio")).toHaveCount(0);
  await close.press("Control+k");
  await expect(page.locator("#command-palette-input")).toBeHidden();
  expect(await writes()).toEqual([]);
  await dialog.screenshot({ path: info.outputPath("compare-translation.png") });
  const copyTranslation = dialog.getByRole("button", {
    name: "Copy translation",
  });
  const copyOriginal = dialog.getByRole("button", {
    name: "Copy original message",
  });
  await activate(copyTranslation);
  await expect(dialog.getByRole("status")).toHaveText("Translation copied.");
  await activate(copyOriginal);
  await expect(dialog.getByRole("status")).toHaveText(
    "Original message copied.",
  );
  expect(await writes()).toEqual([translation, original]);
  await activate(copyTranslation);
  await expect(dialog.getByRole("status")).toHaveText(
    "Couldn’t copy. Select the text and copy it manually.",
  );
  await expect(dialog.locator("p").first()).toHaveCSS("user-select", "text");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  expect(Math.abs((await offset()) - before)).toBeLessThan(2);
  await expect(input).toHaveValue("My unfinished reply");
  await expect(preview).toContainText("Sample 27");

  const beforeResize = await offset();
  await activate(trigger);
  const size = page.viewportSize()!;
  for (const viewport of [
    { width: 320, height: 640 },
    { width: 844, height: 390 },
    { width: 1366, height: 1024 },
    size,
  ]) {
    await page.setViewportSize(viewport);
    await expect
      .poll(() =>
        dialog.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          return (
            rect.top >= 0 &&
            rect.bottom <= window.innerHeight + 1 &&
            rect.left >= 0 &&
            rect.right <= window.innerWidth + 1 &&
            el.scrollWidth <= el.clientWidth
          );
        }),
      )
      .toBe(true);
    await body.evaluate((el) => (el.scrollTop = el.scrollHeight));
    await expect
      .poll(() =>
        body.evaluate(
          (el) =>
            el.scrollWidth <= el.clientWidth &&
            el.scrollTop > 0 &&
            el.lastElementChild!.getBoundingClientRect().bottom <=
              el.getBoundingClientRect().bottom + 1,
        ),
      )
      .toBe(true);
    await expect(close).toBeInViewport({ ratio: 1 });
  }
  await activate(close);
  await expect(trigger).toBeFocused();
  await expect(trigger).toBeInViewport();
  expect(await offset()).toBeCloseTo(beforeResize, 0);

  // A reader can also dismiss the dialog without rotating back. The old
  // offset may fall outside the new viewport, but the action must be visible.
  await activate(trigger);
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(close).toBeInViewport();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(trigger).toBeInViewport();
  await expect(input).toHaveValue("My unfinished reply");
  await expect(preview).toContainText("Sample 27");
  await page.setViewportSize(size);

  const sent = list.getByRole("button", action).nth(1);
  await activate(sent);
  await expect(dialog.locator("p")).toHaveText([
    outgoing.translatedText,
    outgoing.originalText,
  ]);
  await activate(dialog.getByRole("button", { name: "Copy original draft" }));
  await expect.poll(async () => (await writes()).length).toBe(4);
  await activate(close);
  await activate(list.getByRole("button", action).nth(2));
  await page.evaluate(() =>
    window.dispatchEvent(new Event("finish-test-copy")),
  );
  await expect(
    dialog.getByRole("heading", { name: "Original caption" }),
  ).toBeVisible();
  await expect(dialog.locator("p")).toHaveText([
    caption.translatedText,
    caption.content.caption,
  ]);
  await expect(dialog.getByRole("status")).toBeEmpty();
  await activate(close);

  await activate(trigger);
  const edited = { ...incoming, translatedText: "New translation" };
  stream.send(JSON.stringify({ type: "message_updated", message: edited }));
  await expect(dialog).toHaveCount(0);
  await activate(trigger);
  await expect(dialog.locator("p").first()).toHaveText(edited.translatedText);
  stream.send(
    JSON.stringify({
      type: "message_updated",
      message: { ...edited, content: { type: "revoked" } },
    }),
  );
  await expect(dialog).toHaveCount(0);
  await expect(list.getByRole("button", action)).toHaveCount(2);
  await expect(input).toHaveValue("My unfinished reply");
  await expect(preview).toContainText("Sample 27");
  expect(unexpected).toEqual([]);
  expect(await writes()).toEqual([
    translation,
    original,
    translation,
    outgoing.originalText,
  ]);
});
