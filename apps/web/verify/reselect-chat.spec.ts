import { expect, openApp, test } from "./support.ts";

test("choosing the open chat keeps the history load, search, place and quoted reply", async ({
  page,
  guard,
}) => {
  const chat = "447700900003@s.whatsapp.net";
  const messages = Array.from({ length: 30 }, (_, i) => ({
    id: "sample-" + i,
    timestamp: 1797638400000 + i * 1000,
    contactId: chat,
    isFromMe: false,
    content: { type: "text", body: "Sample message " + i },
  }));
  let resume!: () => void;
  const held = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const historyUrl = (url: URL) =>
    url.pathname === "/api/messages/" + encodeURIComponent(chat);
  let loads = 0;
  await page.route(historyUrl, async (route) => {
    loads++;
    await held;
    await route.fulfill({ json: { messages, hasMore: false } });
  });
  const sends: unknown[] = [];
  await page.route("**/api/send", (route) => {
    sends.push(route.request().postDataJSON());
    return route.fulfill({
      json: { messageId: "confirmed", timestamp: Date.now() },
    });
  });
  await page.route("**/api/contacts/*/read", (route) =>
    route.fulfill({ json: { success: true, unreadCount: 0 } }),
  );
  await openApp(page);
  const draft = page.locator("#message-input");
  const contact = page.locator(`.contact-item[data-contact-id="${chat}"]`);
  const palette = page.locator("#command-palette-input");
  const choose = async (name: string) => {
    await page.keyboard.press("Control+k");
    await palette.fill(name);
    await page
      .locator("#command-palette-results button")
      .filter({ has: page.getByText(name, { exact: true }) })
      .press("Enter");
    await expect(palette).toBeHidden();
  };

  await contact.click();
  await expect.poll(() => loads).toBe(1);
  const depth = await page.evaluate(() => history.length);
  try {
    await draft.fill("Still loading");
    await choose("Sam");
    await expect(draft).toHaveValue("Still loading");
    expect(await page.evaluate(() => history.length)).toBe(depth);
  } finally {
    resume();
  }
  const list = page.locator("#messages-list");
  const source = list.locator('.message[data-message-id="sample-29"]');
  await expect(source).toBeVisible();
  await guard.waitForApiIdle();
  expect(loads).toBe(1);

  await source.locator('[data-message-action="reply"]').press("Enter");
  await draft.fill("A quoted reply");
  const quote = page.locator("#reply-preview");
  await expect(quote).toContainText("Sample message 29");
  await page.locator("#chat-menu-button").click();
  await page.locator("#chat-search-toggle").click();
  const search = page.locator("#chat-search-input");
  await search.fill("Sample message");
  await expect(list.locator(".message")).toHaveCount(messages.length);
  await guard.waitForApiIdle();
  const position = await list.evaluate((el) => {
    el.scrollTop = (el.scrollHeight - el.clientHeight) / 3;
    return el.scrollTop;
  });
  expect(position).toBeGreaterThan(0);

  const checkConversation = async () => {
    await expect(quote).toContainText("Sample message 29");
    await expect(quote).toBeVisible();
    await expect(draft).toHaveValue("A quoted reply");
    await expect(search).toBeVisible();
    await expect(search).toHaveValue("Sample message");
    expect(await page.evaluate(() => history.length)).toBe(depth);
    expect(await list.evaluate((el) => el.scrollTop)).toBeCloseTo(position, 0);
  };
  if (!(await page.locator("#back-button").isVisible())) {
    await contact.click();
    await checkConversation();
  }
  await search.focus();
  await choose("Sam");
  await checkConversation();
  await expect(search).toBeFocused();

  await search.press("Escape");
  await draft.press("Control+Enter");
  await expect(draft).toHaveValue("");
  expect(sends).toEqual([
    expect.objectContaining({
      contactId: chat,
      text: "A quoted reply",
      replyTo: "sample-29",
      replyToText: "Sample message 29",
    }),
  ]);

  await source.locator('[data-message-action="reply"]').press("Enter");
  await expect(quote).toBeVisible();
  await choose("Lucía");
  await expect(page.locator("#chat-name")).toHaveText("Lucía");
  await expect(quote).toBeHidden();
  await expect(draft).toHaveValue("");
});
