import { expect, openApp, openChat, test } from "./support.ts";

test("search from a chat returns to its draft, quote and visible trigger", async ({
  page,
  guard,
}, info) => {
  // Use a stable conversation. Lucía receives a timed message from the bridge.
  // Keep the first day in view with a short, scrollable chat on small screens.
  const chat = "447700900003@s.whatsapp.net";
  const messages = Array.from(
    { length: page.viewportSize()!.height < 700 ? 4 : 12 },
    (_, i) => ({
      id: "search-anchor-" + i,
      timestamp: 1797638400000 + i * 1000 + (i >= 3 ? 86_400_000 : 0),
      contactId: chat,
      isFromMe: false,
      content: { type: "text", body: "Saved message " + i },
    }),
  );
  await page.route(
    (url) => url.pathname === "/api/messages/" + encodeURIComponent(chat),
    (route) => route.fulfill({ json: { messages, hasMore: false } }),
  );
  await page.route("**/api/contacts/*/read", (route) =>
    route.fulfill({ json: { success: true, unreadCount: 0 } }),
  );
  await openApp(page);
  const inbox = page.locator("#inbox-search-input");
  await inbox.fill("Sam");
  await openChat(page, chat);
  const mobile = await page.locator("#back-button").isVisible();
  const menu = page.locator("#chat-menu-button");
  const draft = page.locator("#message-input");
  const query = page.locator("#saved-search-query");
  const palette = page.locator("#command-palette-input");
  const dialog = page.locator("#saved-search");
  const current = page.locator("#chat-search-input");
  const quote = page.locator("#reply-preview");
  const list = page.locator("#messages-list");
  await list.locator('[data-message-action="reply"]').first().press("Enter");
  await expect(quote).toBeVisible();
  await draft.fill("Quote in progress");
  // A keyboard shortcut from another dialog must not close the chat beneath it.
  const modal = page.locator("dialog.voice-dialog");
  await modal.evaluate((el: HTMLDialogElement) => el.showModal());
  // Do not consume browser shortcuts or try to open an obscured palette.
  expect(
    await modal.evaluate((el) =>
      [
        { key: "/" },
        { key: "k", ctrlKey: true },
        { key: "f", metaKey: true },
      ].every((key) =>
        el.dispatchEvent(
          new KeyboardEvent("keydown", {
            ...key,
            bubbles: true,
            cancelable: true,
          }),
        ),
      ),
    ),
  ).toBe(true);
  await expect(palette).toBeHidden();
  await modal.evaluate((el: HTMLDialogElement) => el.close());
  await expect(quote).toBeVisible();
  const before = page.url();
  const quoted = await quote.textContent();
  await guard.waitForApiIdle();
  const position = await list.evaluate((el) => {
    // WebKit scrolls the first reply control into view. Keep that native
    // position, or scroll into history on browsers that leave it at the top.
    if (!el.scrollTop) el.scrollTop = (el.scrollHeight - el.clientHeight) / 3;
    return el.scrollTop;
  });
  expect(position).toBeGreaterThan(0);
  const requests: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (/^\/api\/(message-search|message-context|send|messages\/)/.test(path))
      requests.push(path);
  });
  const sameConversation = async () => {
    await expect(dialog).toBeHidden();
    await expect(page).toHaveURL(before);
    await expect(draft).toBeVisible();
    await expect(draft).toHaveValue("Quote in progress");
    await expect(quote).toBeVisible();
    expect(await quote.textContent()).toBe(quoted);
    await expect(inbox).toHaveValue("Sam");
    await expect(current).toBeHidden();
    expect(await list.evaluate((el) => el.scrollTop)).toBeCloseTo(position, 0);
  };

  await menu.click();
  const actions = page.locator("#chat-actions-menu");
  await expect(actions.getByText("Search this chat")).toBeVisible();
  await actions.screenshot({
    path: info.outputPath("chat-search-actions.png"),
  });
  await actions
    .getByRole("menuitem", { name: "Search saved messages" })
    .click();
  await expect(actions).toBeHidden();
  await expect(query).toBeFocused();
  if (mobile) {
    const portrait = page.viewportSize()!;
    await page.setViewportSize({ width: 932, height: 390 });
    await expect(query).toBeInViewport();
    await page.setViewportSize(portrait);
  }
  await query.fill("never submitted");
  await query.press("Escape");
  await sameConversation();
  await expect(menu).toBeFocused();
  await expect
    .poll(() => page.evaluate(() => !!history.state?.savedSearch))
    .toBe(false);
  await guard.waitForApiIdle();
  expect(requests).toEqual([]);

  await draft.press("Control+k");
  const commands = page.locator("#command-palette-results");
  for (const removed of ["workspace panel", "Today dashboard"]) {
    await palette.fill(removed);
    await expect(commands.locator("button")).toHaveCount(0);
  }
  await palette.fill("saved messages");
  await palette.press("Enter");
  await expect(palette).toBeHidden();
  await expect(query).toBeFocused();
  await expect(query).toHaveValue("");
  await query.fill("Photos from yesterday");
  await query.press("Enter");
  await dialog.locator(".saved-hit").first().click();
  await expect(dialog.locator("[aria-current]")).toBeVisible();
  if (mobile) {
    await page.goBack();
    await expect(dialog.locator(".saved-hit").first()).toBeFocused();
    await page.goBack();
  } else {
    await page.keyboard.press("Escape");
    await expect(dialog.locator(".saved-hit").first()).toBeFocused();
    await page.keyboard.press("Escape");
  }
  await sameConversation();
  await expect(draft).toBeFocused();
  expect(requests).toEqual(["/api/message-search", "/api/message-context"]);

  await draft.press("Control+k");
  await palette.fill("Search inbox");
  await palette.press("Enter");
  await expect(inbox).toBeVisible();
  await expect(inbox).toBeFocused();
  await expect(inbox).toHaveValue("Sam");
  if (mobile) {
    await expect(draft).toBeHidden();
    await openChat(page, chat);
    await expect(draft).toHaveValue("Quote in progress");
    await menu.press("/");
    await expect(inbox).toBeFocused();
  } else {
    await sameConversation();
  }
});
