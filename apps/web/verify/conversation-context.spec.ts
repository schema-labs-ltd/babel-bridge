import type { Locator, WebSocketRoute } from "@playwright/test";
import { expect, openApp, openChat, test } from "./support.ts";

const chat = "447700900003@s.whatsapp.net";
function row(index: number) {
  return {
    id: "context-" + index,
    timestamp: 1797638400000 + index * 1000,
    contactId: chat,
    isFromMe: false,
    content: { type: "text", body: "Reading message " + index },
  };
}

test("Show in chat and return to the same filtered message", async ({
  page,
  guard,
}, info) => {
  const initial = Array.from({ length: 80 }, (_, i) => row(i));
  const oddId = 'a"] & #. /[b';
  initial[41].id = oddId;
  initial[41].timestamp = initial[40].timestamp;
  initial[41].content.body = initial[40].content.body = "Repeated phrase";
  let stream!: WebSocketRoute;
  await page.routeWebSocket(
    (url) => url.pathname === "/ws",
    (route) => {
      stream = route;
      route.connectToServer();
    },
  );
  const receipts: string[] = [];
  await page.route("**/api/contacts/*/read", (route) => {
    receipts.push(...route.request().postDataJSON().messageIds);
    return route.fulfill({ json: { success: true, unreadCount: 0 } });
  });
  let release!: () => void;
  const full = new Promise<void>((resolve) => {
    release = resolve;
  });
  let requests = 0;
  await page.route(
    (url) => url.pathname === "/api/messages/" + encodeURIComponent(chat),
    async (route) => {
      requests++;
      const all =
        new URL(route.request().url()).searchParams.get("limit") === "0";
      if (all) await full;
      return route.fulfill({
        json: {
          messages: all ? [row(-1), ...initial] : initial,
          hasMore: !all,
        },
      });
    },
  );
  await page.route("**/api/topics", (route) =>
    route.fulfill({
      json: {
        topics: [
          { id: "one", title: "Weekend", contactId: chat, messageCount: 3 },
        ],
        settings: [],
        available: true,
      },
    }),
  );
  await page.route("**/api/topics/one/messages?*", (route) =>
    route.fulfill({
      json: {
        messages: [row(22), row(24), row(26)],
        hasMore: false,
      },
    }),
  );
  await openApp(page);
  await openChat(page, chat);
  const list = page.locator("#messages-list");
  const rows = list.locator(".message[data-message-id]");
  const message = (n: number) =>
    list.locator(`.message[data-message-id="context-${n}"]`);
  const show = (match: Locator) =>
    match.getByRole("button", { name: "Show in chat" });
  const back = page.getByRole("button", { name: "Back to results" });
  const stay = page.getByRole("button", { name: "Stay in chat" });
  const box = page.locator("#chat-search-input");
  const input = page.locator("#message-input");
  const menu = async (id: string) => {
    await page.locator("#chat-menu-button").click();
    await page.locator(id).click();
  };
  const activate = async (button: Locator, key: string) => {
    if (info.project.use.hasTouch) await button.tap();
    else {
      await button.focus();
      await expect(button).toBeFocused();
      await button.press(key);
    }
  };
  const top = (el: Locator) =>
    el.evaluate(
      (node) =>
        node.getBoundingClientRect().top -
        node.parentElement!.getBoundingClientRect().top,
    );
  const fits = (stage: string) =>
    expect
      .poll(() => list.evaluate(horizontalOverflow), {
        message: `Page and messages must fit without horizontal scrolling (${stage})`,
      })
      .toBeNull();
  await input.fill("Draft stays here");
  await menu("#chat-search-toggle");
  const query = "  Reading message 24  ";
  try {
    await box.fill(query);
    await expect(rows).toHaveCount(1);
    await expect.poll(() => requests).toBe(2);
    await message(24).hover();
    await message(24).locator('[data-message-action="reply"]').click();
    await expect(page.locator("#reply-preview")).toContainText(
      "Reading message 24",
    );
    await fits("filtered result");
    await page.screenshot({ path: info.outputPath("filtered-match.png") });
    await activate(show(message(24)), "Enter");
    await expect(back).toBeFocused();
    await expect(back).toBeInViewport();
    await expect(stay).toBeInViewport();
    await expect(message(24)).toHaveClass(/context-match/);
    for (const n of [23, 24, 25]) await expect(message(n)).toBeInViewport();
    await fits("in chat");
    await page.screenshot({
      path: info.outputPath("conversation-context.png"),
    });
  } finally {
    release();
  }
  await expect(message(-1)).toHaveCount(1);
  await fits("full history");
  await expect(message(24)).toBeInViewport();
  const position = await top(message(24));
  stream.send(JSON.stringify({ type: "message", message: row(80) }));
  const jump = page.locator("#jump-latest");
  await expect(jump).toHaveAccessibleName("Jump to latest, 1 new message");
  await expect.poll(() => receipts.includes("context-23")).toBe(true);
  expect(receipts).not.toContain("context-80");
  expect(Math.abs((await top(message(24))) - position)).toBeLessThanOrEqual(1);
  await jump.click();
  await expect(message(80)).toBeInViewport();
  await activate(back, "Space");
  await expect(rows).toHaveCount(1);
  await expect(box).toHaveValue(query);
  await expect(show(message(24))).toBeFocused();
  await expect(input).toHaveValue("Draft stays here");
  await expect(page.locator("#reply-preview")).toContainText(
    "Reading message 24",
  );
  await expect(jump).toBeHidden();
  await page.locator("#reply-preview-close").click();

  await test.step("return from elsewhere to the same offset and exact ID", async () => {
    await box.fill("Reading message");
    await message(24).evaluate((el) => el.scrollIntoView({ block: "center" }));
    const offset = await top(message(24));
    await activate(show(message(24)), "Space");
    await jump.click();
    await expect(message(80)).toBeInViewport();
    await activate(back, "Enter");
    expect(Math.abs((await top(message(24))) - offset)).toBeLessThanOrEqual(1);
    await box.fill("Repeated phrase");
    await expect(rows).toHaveCount(2);
    await show(rows.first()).click();
    await expect(list.locator(".context-match")).toHaveAttribute(
      "data-message-id",
      oddId,
    );
    await back.click();
    await expect(show(rows.first())).toBeFocused();
    await expect(rows.first()).toHaveAttribute("data-message-id", oddId);
    expect(requests).toBe(2);
  });

  await test.step("combined search and stars, including a lost match", async () => {
    await box.fill("Reading message 2");
    for (const n of [23, 24, 25]) {
      const star = message(n).locator('[data-message-action="star"]');
      await activate(star, "Enter");
      await expect(star).toHaveAttribute("title", "Remove star");
    }
    await menu("#chat-starred-toggle");
    await expect(rows).toHaveCount(3);
    await show(message(24)).click();
    await expect(message(22)).toHaveCount(1);
    const star = message(24).locator('[data-message-action="star"]');
    await activate(star, "Enter");
    await expect(star).toHaveAttribute("title", "Star message");
    await back.click();
    await expect(box).toHaveValue("Reading message 2");
    await expect(rows).toHaveCount(2);
    await expect(show(message(25))).toBeFocused();
    await expect(page.locator("#chat-context-status")).toContainText(
      "closest match",
    );
    await page.getByRole("button", { name: "Dismiss", exact: true }).click();
    await menu("#chat-search-toggle");
    await expect(box).toBeHidden();
    await show(message(23)).click();
    await back.click();
    await expect(box).toBeHidden();
    await expect(rows).toHaveCount(2);
    await menu("#chat-starred-toggle");
    await menu("#chat-search-toggle");
    await box.fill("Reading message 30");
    await show(message(30)).click();
    const edited = {
      ...row(30),
      content: { type: "text", body: "Updated", edited_at_ms: 10 },
    };
    stream.send(JSON.stringify({ type: "message_updated", message: edited }));
    await expect(message(30)).toContainText("Updated");
    await back.click();
    await expect(rows).toHaveCount(0);
    await expect(page.locator("#chat-context-status")).toContainText(
      "no longer",
    );
  });

  await test.step("stay in the current topic or leave results behind", async () => {
    const topic = page.getByLabel("Filter messages by topic");
    await box.fill("Reading message 24");
    await topic.selectOption("one");
    await show(message(24)).click();
    await expect(rows).toHaveCount(3);
    await expect(message(23)).toHaveCount(0);
    await expect(topic).toHaveValue("one");
    await stay.click();
    await expect(back).toBeHidden();
    await expect(list.locator(".context-match")).toHaveCount(0);
    await expect(rows).toHaveCount(3);
    await menu("#chat-search-toggle");
    await box.fill("Reading message 24");
    await show(message(24)).click();
    await topic.selectOption("");
    await expect(back).toBeHidden();
    await expect(message(23)).toHaveCount(1);
    await menu("#chat-search-toggle");
    await box.fill("Reading message 24");
    await show(message(24)).click();
    await menu("#chat-search-toggle");
    await box.fill("Reading message 28");
    await expect(back).toBeHidden();
    await show(message(28)).click();
    const leave = page.locator("#back-button");
    if (await leave.isVisible()) await leave.click();
    const family = "120363000000000001@g.us";
    const limits: string[] = [];
    const familyRow = (n: number) => ({ ...row(n), contactId: family });
    await page.route(
      (url) => url.pathname === "/api/messages/" + encodeURIComponent(family),
      (route) => {
        const limit = new URL(route.request().url()).searchParams.get("limit")!;
        limits.push(limit);
        // A failed full search leaves one cached result with a normal retry.
        const failed = limits.length === 2;
        const messages = failed
          ? []
          : limit === "0"
            ? [familyRow(10), familyRow(12)]
            : [familyRow(12)];
        return route.fulfill({
          json: { messages, hasMore: failed || limit !== "0" },
        });
      },
    );
    await openChat(page, family);
    await expect(back).toBeHidden();
    await expect(input).toHaveValue("");
    await menu("#chat-search-toggle");
    await box.fill("Reading message 1");
    const retry = list.locator(".history-retry");
    await expect(retry).toBeVisible();
    await show(message(12)).click();
    await back.click();
    await expect(show(message(12))).toBeFocused();
    await expect(retry).toBeVisible();
    stream.send(JSON.stringify({ type: "message", message: familyRow(13) }));
    await expect(message(13)).toBeVisible();
    await expect(show(message(12))).toBeFocused();
    await expect(retry).toBeVisible();
    await input.focus();
    stream.send(JSON.stringify({ type: "message", message: familyRow(14) }));
    await expect(message(14)).toBeVisible();
    await expect(input).toBeFocused();
    expect(limits).toEqual(["30", "0"]);

    await show(message(12)).click();
    await retry.click();
    await expect(message(10)).toBeVisible();
    await back.click();
    await expect(box).toHaveValue("Reading message 1");
    await expect(rows).toHaveCount(4);
    await expect(show(message(10))).toBeVisible();
    await expect(show(message(12))).toBeFocused();
    await expect(retry).toHaveCount(0);
    expect(limits).toEqual(["30", "0", "0"]);
  });
});

// Only inspect descendant geometry when a width check fails. Keep dimensions
// in the failure report without recording any message content.
function horizontalOverflow(list: Element) {
  const root = document.documentElement;
  const viewport = window.innerWidth;
  if (list.scrollWidth <= list.clientWidth && root.scrollWidth <= viewport)
    return null;

  const measure = (el: Element) => {
    const { left, right, width } = el.getBoundingClientRect();
    return {
      node: el.id || el.getAttribute("class") || el.tagName,
      left,
      right,
      width,
      clientWidth: el.clientWidth,
      scrollWidth: el.scrollWidth,
    };
  };
  const left = list.getBoundingClientRect().left;
  const right = left + list.clientWidth;
  const outside = Array.from(document.querySelectorAll("#chat-view *"))
    .filter((child) => {
      const box = child.getBoundingClientRect();
      if (!box.width) return false;
      return list.contains(child) && child !== list
        ? box.left < left || box.right > right
        : box.left < 0 || box.right > viewport;
    })
    .slice(0, 8)
    .map(measure);
  return { viewport, page: measure(root), list: measure(list), outside };
}
