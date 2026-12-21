import type { Page, WebSocketRoute } from "@playwright/test";
import { atLatest, expect, openApp, openChat, test } from "./support.ts";

// The connected bridge also injects a live message into Lucía's chat at
// ten seconds. Use Sam for the controlled timeline, leaving that stream live.
const readingChat = "447700900003@s.whatsapp.net";

async function setupReading(
  page: Page,
  earlier?: Promise<void>,
  preview = false,
) {
  const row = (index: number) => ({
    id: `reading-${index}`,
    timestamp: 1797638400000 + index * 1000,
    contactId: readingChat,
    isFromMe: false,
    content: { type: "text", body: `Reading message ${index}` },
  });
  const initial = Array.from({ length: 30 }, (_, i) => row(i));
  if (preview) initial[8].content.body = "Reading https://example.test/story";
  let stream: WebSocketRoute;
  await page.routeWebSocket(
    (url) => url.pathname === "/ws",
    (route) => {
      stream = route;
      route.connectToServer();
    },
  );
  const emit = (message: ReturnType<typeof row>, type = "message") =>
    stream.send(JSON.stringify({ type, message }));
  const receipts: string[] = [];
  await page.route("**/api/contacts/*/read", (route) => {
    receipts.push(...route.request().postDataJSON().messageIds);
    return route.fulfill({ json: { success: true, unreadCount: 0 } });
  });
  await page.route(
    (url) =>
      url.pathname === "/api/messages/" + encodeURIComponent(readingChat),
    async (route) => {
      const query = new URL(route.request().url()).searchParams;
      const older = query.has("beforeId");
      if (older) await earlier;
      const history = Array.from({ length: 10 }, (_, i) => row(i - 10));
      return route.fulfill({
        json: {
          messages: older ? history : initial,
          hasMore: Boolean(earlier) && !older && query.get("limit") !== "0",
        },
      });
    },
  );
  await openApp(page);
  await openChat(page, readingChat);
  const list = page.locator("#messages-list");
  const control = page.locator("#jump-latest");
  const message = (n: number) =>
    list.locator(`.message[data-message-id="reading-${n}"]`);
  return { message, emit, row, list, control, receipts };
}

test("read history through arrivals and edits, then jump to latest", async ({
  page,
  guard,
}) => {
  const { message, emit, row, list, control, receipts } =
    await setupReading(page);
  await guard.waitForApiIdle();
  await expect(message(29)).toBeInViewport();
  await expect(control).toBeHidden();
  await list.evaluate(
    (el) => (el.scrollTop = Math.round(el.scrollHeight * 0.3)),
  );
  await expect(control).toHaveAccessibleName("Jump to latest");
  await expect(control).toBeVisible();
  const top = () =>
    message(12).evaluate((el) => el.getBoundingClientRect().top);
  const baseline = await top();
  await message(12).evaluate((el) => el.setAttribute("data-retained", "yes"));

  const family = "120363000000000001@g.us";
  const chat = page.locator(`.contact-item[data-contact-id="${family}"]`);
  const unread = chat.locator(".unread-badge");
  const before = Number((await unread.allTextContents())[0] || 0);
  emit(row(30));
  await expect(control).toHaveAccessibleName("Jump to latest, 1 new message");
  emit(row(30));
  emit({ ...row(40), contactId: family });
  emit({ ...row(40), contactId: family });
  emit({ ...row(41), contactId: family });
  emit(row(31));
  await expect(control).toHaveAccessibleName("Jump to latest, 2 new messages");
  await expect(chat).toContainText("Reading message 41");
  await expect(unread).toHaveText(String(before + 2));
  await expect(message(30)).toHaveCount(1);
  await expect(message(12)).toHaveAttribute("data-retained", "yes");
  await expect(message(31)).not.toBeInViewport();
  expect(Math.abs((await top()) - baseline)).toBeLessThanOrEqual(1);
  const edit = row(2);
  const edited = {
    ...edit,
    content: {
      ...edit.content,
      edited_at_ms: 10,
      body: "Longer edit ".repeat(40),
    },
  };
  emit(edited, "message_updated");
  await expect(message(2)).toContainText("Longer edit");
  await expect
    .poll(async () => Math.abs((await top()) - baseline))
    .toBeLessThanOrEqual(1);
  await expect(control).toHaveAccessibleName("Jump to latest, 2 new messages");
  // A delayed message interleaved above the reader takes the full
  // reconciliation path. Only rows below the reader belong on the badge.
  emit({ ...row(98), timestamp: row(1).timestamp + 500 });
  await expect(message(98)).toHaveCount(1);
  await expect(message(98)).not.toBeInViewport();
  await expect
    .poll(async () => Math.abs((await top()) - baseline))
    .toBeLessThanOrEqual(1);
  await expect(control).toHaveAccessibleName("Jump to latest, 2 new messages");
  await expect(control).toBeInViewport({ ratio: 1 });
  await expect
    .poll(() => receipts.some((id) => id.startsWith("reading-")))
    .toBe(true);
  expect(receipts).not.toContain("reading-30");
  expect(receipts).not.toContain("reading-31");

  await control.focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => atLatest(page)).toBe(true);
  await expect(control).toBeHidden();
  await expect(list).toBeFocused();
  await expect(message(31)).toBeInViewport();
  await expect.poll(() => receipts.includes("reading-31")).toBe(true);
  emit(row(32));
  await expect(message(32)).toBeInViewport();
  await expect.poll(() => atLatest(page)).toBe(true);
  await expect(control).toBeHidden();
  await list.evaluate((el) => (el.scrollTop = 350));
  await expect(control).toHaveAccessibleName("Jump to latest");
  await control.click();
  await expect.poll(() => atLatest(page)).toBe(true);

  // Keep the confirmation orderings in this same conversation. Each profile
  // uses a real signed-in server with its normal login budget.
  await test.step("sending from history follows the message even if its live echo arrives first", async () => {
    await list.evaluate((el) => (el.scrollTop = 390));
    await expect(control).toBeVisible();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const echo = { ...row(33), isFromMe: true };
    await page.route("**/api/send", async (route) => {
      await held;
      await route.fulfill({
        json: { messageId: echo.id, timestamp: echo.timestamp },
      });
    });
    const input = page.locator("#message-input");
    await input.fill(echo.content.body);
    try {
      const posted = page.waitForRequest("**/api/send");
      await page.locator("#send-button").click();
      await posted;
      emit(echo);
      await expect(message(33)).toHaveCount(1);
      await expect(control).toHaveAccessibleName("Jump to latest");
    } finally {
      release();
    }
    await expect(input).toHaveValue("");
    await expect.poll(() => atLatest(page)).toBe(true);
    await expect(control).toBeHidden();
    await expect(message(33)).toHaveCount(1);

    await page.unroute("**/api/send");
  });

  await test.step("a send confirmed before its echo preserves previous rows", async () => {
    await list.evaluate((el) => (el.scrollTop = 410));
    await expect(control).toBeVisible();
    const outgoing = { ...row(34), isFromMe: true };
    await message(12).evaluate((el) => el.setAttribute("data-retained", "yes"));
    await page.route("**/api/send", (route) =>
      route.fulfill({
        json: { messageId: outgoing.id, timestamp: outgoing.timestamp },
      }),
    );
    await page.locator("#message-input").fill(outgoing.content.body);
    await page.locator("#send-button").click();
    await expect(message(34)).toBeInViewport();
    await expect(control).toBeHidden();
    await expect(message(12)).toHaveAttribute("data-retained", "yes");
    emit(outgoing);
    emit(row(35));
    await expect(message(35)).toBeInViewport();
    await expect(message(34)).toHaveCount(1);
    await expect(message(12)).toHaveAttribute("data-retained", "yes");

    await page.unroute("**/api/send");
  });

  await test.step("pending sends keep newer edits and quotes, with a scoped retry notice", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let sends = 0;
    await page.route("**/api/send", async (route) => {
      sends++;
      if (sends === 1) {
        await held;
        await route.fulfill({
          json: { messageId: "pending-one", timestamp: row(35).timestamp + 1 },
        });
      } else {
        await route.fulfill({
          status: 409,
          headers: { "X-Delivery-State": "uncertain" },
          json: { error: "Synthetic uncertain delivery" },
        });
      }
    });
    const input = page.locator("#message-input");
    const send = page.locator("#send-button");
    const quote = page.locator("#reply-preview");
    const notice = page.locator("#text-send-notice");
    await input.fill("Same text");
    try {
      const posted = page.waitForRequest("**/api/send");
      await send.click();
      await posted;
      await input.fill("A change");
      await input.fill("Same text");
      await message(35).hover();
      await message(35).locator('[data-message-action="reply"]').click();
      await expect(quote).toContainText("Reading message 35");
      await expect(send).toBeDisabled();
      await input.press("Control+Enter");
    } finally {
      release();
    }
    await expect(send).toBeEnabled();
    expect(sends).toBe(1);
    await expect(input).toHaveValue("Same text");
    await expect(quote).toContainText("Reading message 35");
    await expect(
      list.locator('.message[data-message-id="pending-one"]'),
    ).toHaveCount(1);
    guard.allow(
      /^HTTP 409 POST \/api\/send$/,
      /^console\.error: Failed to load resource: .*409/i,
    );
    await send.click();
    await expect(notice).toContainText("Couldn’t confirm delivery");
    await guard.waitForApiIdle();
    guard.allow();
    await expect(input).toHaveValue("Same text");
    await expect(quote).toContainText("Reading message 35");
    await page.locator("#dismiss-send-notice").click();
    await expect(notice).toBeHidden();
    await expect(input).toBeFocused();
    await page.locator("#reply-preview-close").click();
    await page.unroute("**/api/send");
  });

  await test.step("a late send acknowledgement leaves a later search in place", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const echo = {
      ...row(36),
      isFromMe: true,
      content: { type: "text", body: "Outgoing" },
    };
    await page.route("**/api/send", async (route) => {
      await held;
      await route.fulfill({
        json: { messageId: echo.id, timestamp: echo.timestamp },
      });
    });
    const input = page.locator("#message-input");
    await input.fill(echo.content.body);
    try {
      const posted = page.waitForRequest("**/api/send");
      await page.locator("#send-button").click();
      await posted;
      emit(echo);
      await expect(message(36)).toHaveCount(1);
      await page.locator("#chat-menu-button").click();
      await page.locator("#chat-search-toggle").click();
      await page.locator("#chat-search-input").fill("Reading message");
      await expect(message(36)).toHaveCount(0);
      await list.evaluate((el) => (el.scrollTop = 420));
      await expect(control).toBeVisible();
      emit(row(37));
      await expect(control).toHaveAccessibleName(
        "Jump to latest, 1 new message",
      );
    } finally {
      release();
    }
    await expect(input).toHaveValue("");
    await expect(control).toBeVisible();
    await expect(control).toHaveAccessibleName("Jump to latest, 1 new message");
    expect(await atLatest(page)).toBe(false);

    await page.unroute("**/api/send");
  });
});

test("history and filters keep arrivals with the right view", async ({
  page,
  guard,
}) => {
  let release!: () => void;
  const earlier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { message, emit, row, list, control } = await setupReading(
    page,
    earlier,
  );
  await guard.waitForApiIdle();
  const top = () => message(2).evaluate((el) => el.getBoundingClientRect().top);
  const baseline = await list.evaluate((el) => {
    // Explicit restoration must also work without browser scroll anchoring.
    el.style.setProperty("overflow-anchor", "none");
    el.scrollTop = 100;
    return el
      .querySelector('.message[data-message-id="reading-2"]')!
      .getBoundingClientRect().top;
  });
  try {
    await expect(list.locator(".loading-more-indicator")).toBeVisible();
    emit(row(30));
    await expect(control).toHaveAccessibleName("Jump to latest, 1 new message");
    expect(Math.abs((await top()) - baseline)).toBeLessThanOrEqual(1);
  } finally {
    release();
  }
  await expect(message(-10)).toHaveCount(1);
  await expect(list.locator(".loading-more-indicator")).toHaveCount(0);
  await expect
    .poll(async () => Math.abs((await top()) - baseline))
    .toBeLessThanOrEqual(1);
  await expect(control).toHaveAccessibleName("Jump to latest, 1 new message");
  await page.locator("#chat-menu-button").click();
  await page.locator("#chat-search-toggle").click();
  await page.locator("#chat-search-input").fill("Reading message");
  await expect(control).toBeHidden();
  await expect.poll(() => atLatest(page)).toBe(true);
  await list.evaluate((el) => (el.scrollTop = 410));
  await expect(control).toBeVisible();
  emit({ ...row(31), content: { type: "text", body: "Unrelated" } });
  emit(row(32));
  await expect(message(32)).toHaveCount(1);
  await expect(message(31)).toHaveCount(0);
  await expect(control).toHaveAccessibleName("Jump to latest, 1 new message");
  const back = page.locator("#back-button");
  if (await back.isVisible()) await back.click();
  await openChat(page, "120363000000000001@g.us");
  await expect(control).toBeHidden();
  if (await back.isVisible()) await back.click();
  await openChat(page, readingChat);
  await expect.poll(() => atLatest(page)).toBe(true);
  await expect(control).toBeHidden();
});

test("a delayed link card and image above the reader preserve the visible line", async ({
  page,
}) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let releaseImage!: () => void;
  const image = new Promise<void>((resolve) => {
    releaseImage = resolve;
  });
  const requested = page.waitForRequest("**/api/link-preview?*");
  await page.route("**/api/link-preview?*", async (route) => {
    await held;
    await route.fulfill({
      json: {
        title: "Synthetic story",
        description: "An example preview",
        imageUrl: "/story-picture.svg",
      },
    });
  });
  await page.route("**/story-picture.svg", async (route) => {
    await image;
    await route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="300"><rect width="200" height="300" fill="green"/></svg>',
    });
  });
  const { message, list } = await setupReading(page, undefined, true);
  const offset = () =>
    message(11).evaluate((el) => el.getBoundingClientRect().top);
  let baseline = 0;
  try {
    await list.evaluate((el) => {
      el.style.setProperty("overflow-anchor", "none");
      const row = el.querySelector('.message[data-message-id="reading-8"]')!;
      el.scrollTop +=
        row.getBoundingClientRect().bottom -
        el.getBoundingClientRect().top +
        70;
    });
    await requested;
    baseline = await offset();
    release();
    await expect(message(8).locator(".link-preview-title")).toHaveText(
      "Synthetic story",
    );
    expect(Math.abs((await offset()) - baseline)).toBeLessThanOrEqual(1);
  } finally {
    release();
    releaseImage();
  }
  const img = message(8).locator(".link-preview-image img");
  await expect
    .poll(() => img.evaluate((el) => (el as HTMLImageElement).naturalWidth))
    .toBe(200);
  expect(Math.abs((await offset()) - baseline)).toBeLessThanOrEqual(1);
});
