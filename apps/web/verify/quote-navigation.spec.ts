import type { Locator, WebSocketRoute } from "@playwright/test";
import { expect, FAKE, openApp, openChat, test } from "./support.ts";

const chat = "447700900003@s.whatsapp.net";
const odd = 'a"] & #. /[b';
const row = (n: number) => ({
  id: n === 7 ? odd : "quote-" + n,
  timestamp: 1797638400000 + n * 1000,
  contactId: chat,
  isFromMe: false,
  content: { type: "text", body: "Reading message " + n },
});
const pageRows = (start: number, count: number) =>
  Array.from({ length: count }, (_, i) => row(start + i));

test("Follow a quote and return to the reply", async ({
  page,
  guard,
}, info) => {
  const initial = pageRows(0, 80);
  initial[6].content.body = initial[7].content.body;
  initial[6].timestamp = initial[7].timestamp;
  initial[11].content.type = "revoked";
  for (const [n, id] of [
    [79, "quote--6"],
    [78, odd],
    [77, "quote--67"],
    [76, " "],
    [75, "quote-11"],
    [74, "gone"],
  ] as const) {
    Object.assign(initial[n].content, {
      reply_context: {
        ...(n === 79 ? { message_id: id } : { messageId: id }),
        senderName: "A <name> & friend",
        text: "An excerpt, no lookup by text",
      },
    });
  }
  let stream!: WebSocketRoute;
  await page.routeWebSocket(
    (url) => url.pathname === "/ws",
    (route) => {
      stream = route;
      route.connectToServer();
    },
  );
  const receipts: string[] = [];
  const ids = new Set(pageRows(-70, 151).map((message) => message.id));
  await page.route(
    "/api/contacts/" + encodeURIComponent(chat) + "/read",
    (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      const receipt = route.request().postDataJSON();
      expect(Object.keys(receipt)).toEqual(["messageIds"]);
      expect(receipt.messageIds.length).toBeGreaterThan(0);
      for (const id of receipt.messageIds) {
        expect(ids.has(id)).toBeTruthy();
        receipts.push(id);
      }
      return route.fulfill({ json: { success: true, unreadCount: 0 } });
    },
  );
  let release!: () => void;
  const delay = new Promise<void>((resolve) => {
    release = resolve;
  });
  let finishRetry!: () => void;
  const retryPage = new Promise<void>((resolve) => {
    finishRetry = resolve;
  });
  const requests: URLSearchParams[] = [];
  let broken = true;
  await page.route(
    (url) => url.pathname === "/api/messages/" + encodeURIComponent(chat),
    async (route) => {
      const query = new URL(route.request().url()).searchParams;
      requests.push(query);
      const cursor = query.get("beforeId");
      if (!cursor)
        return route.fulfill({ json: { messages: initial, hasMore: true } });
      if (requests.length === 2) await delay;
      if (cursor === "quote-0")
        return route.fulfill({
          json: { messages: pageRows(-10, 10), hasMore: true },
        });
      if (cursor === "quote--10")
        return route.fulfill({
          json: {
            messages: pageRows(-60, 50).map((m) => ({
              ...m,
              content: { type: "protocol" },
            })),
            hasMore: true,
          },
        });
      if (broken) {
        broken = false;
        return route.fulfill({ json: { messages: [], hasMore: true } });
      }
      await retryPage;
      return route.fulfill({
        json: { messages: pageRows(-70, 10), hasMore: false },
      });
    },
  );
  await page.route("**/api/topics", (route) =>
    route.fulfill({
      json: {
        topics: [
          { id: "one", title: "Plans", contactId: chat, messageCount: 3 },
        ],
        settings: [],
        available: true,
      },
    }),
  );
  const topicCursors: string[] = [];
  await page.route("**/api/topics/one/messages?*", (route) => {
    const query = new URL(route.request().url()).searchParams;
    topicCursors.push(query.toString());
    return route.fulfill({
      json: query.has("before_id")
        ? { messages: [row(-6)], hasMore: false }
        : {
            messages: [initial[78], initial[79]],
            hasMore: true,
          },
    });
  });
  await openApp(page);
  await openChat(page, chat);
  const list = page.locator("#messages-list");
  const message = (n: number) =>
    list.locator('.message[data-message-id="quote-' + n + '"]');
  const quoted = (n: number) => message(n).locator(".quoted-message");
  const activate = async (control: Locator, key = "Enter") => {
    if (info.project.use.hasTouch) await control.tap();
    else await control.press(key);
  };
  const bar = page.locator("#quote-context");
  const action = bar.locator("#quote-action");
  const back = bar.getByRole("button", { name: "Back to reply" });
  const stop = bar.locator("#quote-stop");
  const original = list.locator(".quote-match");
  const position = () =>
    message(78).evaluate(
      (el) =>
        el.getBoundingClientRect().top -
        el.parentElement!.getBoundingClientRect().top,
    );
  const fits = () =>
    expect
      .poll(() =>
        list.evaluate((el) => [
          el.scrollWidth - el.clientWidth,
          document.documentElement.scrollWidth - window.innerWidth,
        ]),
      )
      .toEqual([0, 0]);
  const input = page.locator("#message-input");
  const menu = async (id: string) => {
    await page.locator("#chat-menu-button").click();
    await page.locator(id).click();
  };
  await input.fill("Draft stays here");
  await message(79).locator('[data-message-action="reply"]').press("Enter");
  await expect(page.locator("#reply-preview")).toContainText(
    "Reading message 79",
  );
  await quoted(78).scrollIntoViewIfNeeded();
  await expect(quoted(78)).toHaveAccessibleName(
    /Show original message from A <name> & friend/,
  );
  await fits();
  await page.screenshot({ path: info.outputPath("reply.png") });
  const offset = await position();
  await activate(quoted(78));
  await expect(original).toHaveAttribute("data-message-id", odd);
  await expect(original).toBeInViewport();
  for (const n of [6, 8]) await expect(message(n)).toBeInViewport();
  await expect(back).toBeFocused();
  await fits();
  await page.screenshot({ path: info.outputPath("quoted-original.png") });
  stream.send(JSON.stringify({ type: "message", message: row(80) }));
  await expect(page.locator("#jump-latest")).toHaveAccessibleName(
    "Jump to latest, 1 new message",
  );
  await expect.poll(() => receipts.includes(odd)).toBe(true);
  expect(receipts).not.toContain("quote-80");
  await activate(back, "Space");
  await expect(quoted(78)).toBeFocused();
  await expect
    .poll(async () => Math.abs((await position()) - offset))
    .toBeLessThanOrEqual(1);
  await expect(input).toHaveValue("Draft stays here");
  await expect(page.locator("#reply-preview")).toContainText(
    "Reading message 79",
  );
  await fits();
  await guard.waitForApiIdle();
  expect(requests).toHaveLength(1);
  await activate(quoted(75));
  await expect(bar).toContainText("unavailable");
  await activate(stop);
  expect(requests).toHaveLength(1);
  await test.step("Stop and retry one older page", async () => {
    try {
      await activate(quoted(79));
      await expect(stop).toHaveText("Stop");
      await expect.poll(() => requests.length).toBe(2);
      await activate(quoted(79));
      await activate(stop);
      await expect(quoted(79)).toBeFocused();
    } finally {
      release();
    }
    await guard.waitForApiIdle();
    expect(requests).toHaveLength(2);
    await expect(bar).toBeHidden();
    await expect(message(-6)).toHaveCount(0);
    await activate(quoted(79), "Space");
    await expect(original).toHaveAttribute("data-message-id", "quote--6");
    await expect(original).toBeInViewport();
    await guard.waitForApiIdle();
    expect(requests).toHaveLength(3);
    await activate(back);
    await expect(quoted(79)).toBeFocused();
  });
  await test.step("Advance past a hidden page and retry the same cursor", async () => {
    await activate(quoted(77));
    await expect(action).toHaveText("Continue looking");
    await expect(action).toBeFocused();
    expect(requests).toHaveLength(4);
    await fits();
    await activate(action);
    await expect(action).toHaveText("Try again");
    await expect(action).toBeFocused();
    // WebKit can blur a button between pointerup and click. Exercise that
    // sequence on every engine, including those that normally focus on tap.
    await action.evaluate((button: HTMLButtonElement) => {
      button.addEventListener("click", () => button.blur(), {
        once: true,
        capture: true,
      });
    });
    try {
      await activate(action);
      await expect(stop).toBeFocused();
      await expect.poll(() => requests.length).toBe(6);
      await input.focus();
    } finally {
      finishRetry();
    }
    await expect(original).toHaveAttribute("data-message-id", "quote--67");
    await expect(original).toBeInViewport();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("Draft stays here");
    await activate(back);
    expect(
      requests
        .slice(1)
        .map((q) => [q.get("limit"), q.get("before"), q.get("beforeId")]),
    ).toEqual(
      [0, 0, -10, -60, -60].map((n) => [
        "50",
        String(row(n).timestamp),
        row(n).id,
      ]),
    );
    for (const n of [74, 75, 76]) {
      await activate(quoted(n));
      await expect(bar).toContainText(/unavailable|no valid/);
      await expect(original).toHaveCount(0);
      await activate(stop);
      await expect(quoted(n)).toBeFocused();
    }
  });
  await test.step("Keep filters, return controls and topic boundaries", async () => {
    await message(78).locator('[data-message-action="star"]').press("Enter");
    await menu("#chat-starred-toggle");
    await menu("#chat-search-toggle");
    const box = page.locator("#chat-search-input");
    const query = "  Reading message 78  ";
    await box.fill(query);
    await activate(quoted(78));
    await expect(original).toBeInViewport();
    await activate(back);
    await expect(box).toHaveValue(query);
    await expect(quoted(78)).toBeFocused();
    await message(78).getByRole("button", { name: "Show in chat" }).click();
    await activate(quoted(78));
    await expect(original).toBeInViewport();
    await fits();
    await activate(back);
    const viewport = page.viewportSize();
    if (viewport && viewport.width === 412) {
      await page.setViewportSize({ width: 393, height: 659 });
      await expect(quoted(78)).toBeInViewport();
      await fits();
      await page.setViewportSize(viewport);
    }
    await activate(page.locator("#back-to-results"));
    await expect(box).toHaveValue(query);
    await box.fill("");
    await expect(list.locator(".message")).toHaveCount(1);
    await menu("#chat-starred-toggle");
    await menu("#chat-search-toggle");
    const topic = page.getByLabel("Filter messages by topic");
    await topic.selectOption("one");
    await expect(list.locator(".message")).toHaveCount(2);
    await activate(quoted(79));
    await expect(original).toHaveAttribute("data-message-id", "quote--6");
    expect(topicCursors).toEqual([
      "limit=50",
      "limit=50&before=" + row(78).timestamp + "&before_id=quote-78",
    ]);
    await activate(back);
    await expect(quoted(79)).toBeFocused();
    await activate(quoted(78));
    await expect(bar).toContainText("unavailable in this topic");
    await expect(topic).toHaveValue("one");
    await expect(original).toHaveCount(0);
    await topic.selectOption("");
    await expect(bar).toBeHidden();
    expect(requests).toHaveLength(6);
  });

  await test.step("A removed reply cannot redirect to a neighbour", async () => {
    await activate(quoted(78));
    await expect(original).toBeInViewport();
    stream.send(
      JSON.stringify({
        type: "message_updated",
        message: { ...row(78), content: { type: "revoked" } },
      }),
    );
    await expect(message(78)).toContainText("deleted");
    await activate(back);
    await expect(bar).toContainText("reply is no longer available");
    await expect(list).toBeFocused();
    await expect(original).toHaveCount(0);
    await activate(stop);
    await page.locator("#jump-latest").click();
    await expect(message(80)).toBeInViewport();
  });

  await test.step("Switching chats wins over a delayed lookup", async () => {
    const leave = page.locator("#back-button");
    if (await leave.isVisible()) await leave.click();
    const family = "120363000000000001@g.us";
    let resolve!: () => void;
    const delayed = new Promise<void>((done) => {
      resolve = done;
    });
    let pending = false;
    const source = { ...initial[79], contactId: family, isFromMe: true };
    await page.route(
      (url) => url.pathname === "/api/messages/" + encodeURIComponent(family),
      async (route) => {
        if (new URL(route.request().url()).searchParams.has("beforeId")) {
          pending = true;
          await delayed;
          return route.fulfill({
            json: {
              messages: [{ ...row(-6), contactId: family }],
              hasMore: false,
            },
          });
        }
        return route.fulfill({ json: { messages: [source], hasMore: true } });
      },
    );
    try {
      await openChat(page, family);
      await activate(quoted(79));
      await expect.poll(() => pending).toBe(true);
      if (await leave.isVisible()) await leave.click();
      await openChat(page, FAKE.lucia);
    } finally {
      resolve();
    }
    await guard.waitForApiIdle();
    await expect(bar).toBeHidden();
    await expect(original).toHaveCount(0);
    await expect(message(-6)).toHaveCount(0);
  });
});
