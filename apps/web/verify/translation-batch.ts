import type { Page } from "@playwright/test";
import { expect, openChat } from "./support.ts";

// Continue the real translate journey in a second chat. Hold the first
// response and fail the second once without changing any server settings.
export async function verifyTranslationBatch(page: Page) {
  const contactId = "447700900003@s.whatsapp.net";
  const encoded = encodeURIComponent(contactId);
  const rows = [1, 2, 3].map((i) => ({
    id: "batch-" + i,
    contactId,
    timestamp: 1797638400000 + i * 1000,
    isFromMe: false,
    content: { type: "text", body: "Sample " + i },
  }));
  await page.route(
    (url) => url.pathname === "/api/contacts/" + encoded + "/settings",
    (route) => route.fulfill({ json: { translationEnabled: true } }),
  );
  await page.route(
    (url) => url.pathname === "/api/messages/" + encoded,
    (route) => route.fulfill({ json: { messages: rows, hasMore: false } }),
  );
  // These messages exist only in this fixture. Leave every other read
  // request to the real server and the normal HTTP error guard.
  const readUrl = new URL("/api/contacts/" + encoded + "/read", page.url());
  const incoming = new Set(rows.map((row) => row.id));
  const acknowledged = new Set<string>();
  await page.route(
    (url) => url.href === readUrl.href,
    async (route) => {
      const request = route.request();
      const mediaType = request
        .headers()
        ["content-type"]?.split(";", 1)[0]
        .trim()
        .toLowerCase();
      if (request.method() !== "POST" || mediaType !== "application/json")
        return route.fallback();
      let receipt: { messageIds?: unknown } | null;
      try {
        receipt = request.postDataJSON();
      } catch {
        return route.fallback();
      }
      const ids = receipt?.messageIds;
      if (
        !receipt ||
        Object.keys(receipt).length !== 1 ||
        !Array.isArray(ids) ||
        !ids.length ||
        !ids.every((id) => incoming.has(id))
      )
        return route.fallback();
      await route.fulfill({ json: { success: true, unreadCount: 0 } });
      for (const id of ids) acknowledged.add(id);
    },
  );
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const requests: string[] = [];
  await page.route("**/api/translate", async (route) => {
    const { messageId } = route.request().postDataJSON();
    requests.push(messageId);
    const step = requests.length;
    if (step === 1) await held;
    return route.fulfill({
      json: {
        success: step !== 2,
        needsTranslation: step !== 1,
        sourceLanguage: step === 1 ? "English" : "Spanish",
        translatedText: step > 2 ? "Example translation" : null,
      },
    });
  });
  const back = page.locator("#back-button");
  if (await back.isVisible()) await back.click();
  const settings = page.waitForResponse(
    (url) =>
      new URL(url.url()).pathname === "/api/contacts/" + encoded + "/settings",
  );
  await openChat(page, contactId);
  await settings;
  await expect
    .poll(() => [...acknowledged].sort())
    .toEqual([...incoming].sort());
  const panel = page.locator("#translation-progress");
  const action = page.locator("#translation-action");
  const run = async (n: number) => {
    await page.locator("#chat-menu-button").click();
    const item = page.locator("#chat-translate-all");
    await expect(item).toHaveText("Translate " + n + " incoming messages");
    await item.click();
  };
  try {
    await run(3);
    await expect.poll(() => requests.length).toBe(1);
    await expect(panel.getByRole("status")).toHaveText(
      "Checking message 1 of 3…",
    );
    await expect(action).toBeInViewport({ ratio: 1 });
    await action.focus();
    await page.keyboard.press("Enter");
    await expect(action).toBeDisabled();
    await expect(panel).toContainText("Stopping after this message");
  } finally {
    release();
  }
  await expect(panel).toContainText("Stopped after 1 of 3.");
  expect(requests).toEqual(["batch-1"]);
  await run(2);
  await expect(panel).toContainText("1 failed.");
  const retry = panel.getByRole("button", { name: "Retry failed" });
  await expect(retry).toBeInViewport({ ratio: 1 });
  await retry.click();
  await expect(panel).toContainText("Checked 1 message.");
  await expect(retry).toBeHidden();
  expect(requests).toEqual(["batch-1", "batch-2", "batch-3", "batch-2"]);
  await expect(
    page.locator("#messages-list .translation-indicator"),
  ).toHaveCount(2);
  await panel.getByRole("button", { name: "Dismiss" }).click();
  await expect(panel).toBeHidden();
}
