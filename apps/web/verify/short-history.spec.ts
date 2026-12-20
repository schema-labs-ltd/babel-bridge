import type { WebSocketRoute } from "@playwright/test";
import { expect, openApp, openChat, test } from "./support.ts";

const chat = "447700900003@s.whatsapp.net";
const row = (n: number, hidden = false) => ({
  id: "entry-" + n,
  contactId: chat,
  timestamp: 1797638400000 + n * 1000,
  isFromMe: false,
  content: hidden
    ? { type: "protocol" }
    : { type: "text", body: "Message " + n },
});

test("Earlier messages on a short page advances hidden rows and retries the right cursor", async ({
  page,
  guard,
}, info) => {
  let stream!: WebSocketRoute;
  await page.routeWebSocket(
    (url) => url.pathname === "/ws",
    (route) => {
      stream = route;
      route.connectToServer();
    },
  );
  await openApp(page);
  const initial = Array.from({ length: 30 }, (_, i) => row(i, i < 29));
  const hidden = Array.from({ length: 50 }, (_, i) => row(i - 50, true));
  const visible = [29, -60, -70].map((n) => row(n).id);
  const acknowledged = new Set<string>();
  const read = new URL(
    "/api/contacts/" + encodeURIComponent(chat) + "/read",
    page.url(),
  );
  await page.route(
    (url) => url.href === read.href,
    async (route) => {
      const req = route.request();
      if (
        req.method() !== "POST" ||
        !/^application\/json(?:;|$)/i.test(req.headers()["content-type"] ?? "")
      )
        return route.fallback();
      const receipt = req.postDataJSON();
      expect(Object.keys(receipt)).toEqual(["messageIds"]);
      expect(receipt.messageIds.length).toBeGreaterThan(0);
      for (const id of receipt.messageIds) {
        expect(visible).toContain(id);
        acknowledged.add(id);
      }
      await route.fulfill({ json: { success: true, unreadCount: 0 } });
    },
  );

  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const queries: string[] = [];
  await page.route(
    (url) => url.pathname === "/api/messages/" + encodeURIComponent(chat),
    async (route) => {
      const query = new URL(route.request().url()).searchParams;
      queries.push(query.toString());
      const cursor = query.get("beforeId");
      if (!cursor)
        return route.fulfill({ json: { messages: initial, hasMore: true } });
      if (cursor === row(0).id) {
        await held;
        return route.fulfill({ json: { messages: hidden, hasMore: true } });
      }
      // A stalled cursor must leave a retry at the first hidden page's boundary.
      if (queries.length === 3)
        return route.fulfill({ json: { messages: [], hasMore: true } });
      if (cursor === row(-50).id)
        return route.fulfill({ json: { messages: [row(-60)], hasMore: true } });
      return route.fulfill({ json: { messages: [row(-70)], hasMore: false } });
    },
  );

  await openChat(page, chat);
  const list = page.locator("#messages-list");
  const earlier = list.getByRole("button", {
    name: "Earlier messages",
    exact: true,
  });
  const loading = list.locator(".loading-more-indicator");
  const retry = list.getByRole("button", {
    name: "Couldn’t load messages. Try again",
  });
  await expect(earlier).toBeInViewport({ ratio: 0.98 });
  await expect(list.locator(".message")).toHaveCount(1);
  expect(await list.evaluate((el) => el.scrollHeight <= el.clientHeight)).toBe(
    true,
  );
  await expect.poll(() => acknowledged.has(row(29).id)).toBe(true);
  const draft = page.locator("#message-input");
  await draft.fill("Keep this draft");
  const size = page.viewportSize()!;
  await page.setViewportSize({ ...size, height: size.height + 20 });
  await page.setViewportSize(size);
  await list.dispatchEvent("scroll");
  await guard.waitForApiIdle();
  expect(queries).toEqual(["limit=30"]);
  try {
    await earlier.focus();
    const edited = {
      ...row(29),
      content: {
        type: "text",
        body: "Changed while reading",
        edited_at_ms: 10,
      },
    };
    stream.send(JSON.stringify({ type: "message_updated", message: edited }));
    await expect(list).toContainText("Changed while reading");
    await expect(earlier).toBeFocused();
    const rowTop = () =>
      list.locator(".message").evaluate((el) => el.getBoundingClientRect().top);
    const top = await rowTop();
    await earlier.press("Enter");
    await expect(earlier).toBeDisabled();
    await earlier.dispatchEvent("click");
    await list.dispatchEvent("scroll");
    await expect(loading).toBeVisible();
    await expect(earlier).toHaveCSS("opacity", "0");
    stream.send(
      JSON.stringify({
        type: "message_updated",
        message: {
          ...edited,
          content: {
            ...edited.content,
            body: "Changed while loading",
            edited_at_ms: 11,
          },
        },
      }),
    );
    await expect(list).toContainText("Changed while loading");
    await expect(loading).toHaveCount(1);
    await expect(loading).toBeVisible();
    await expect(earlier).toBeDisabled();
    await expect(earlier).toHaveCSS("opacity", "0");
    await expect(list).toBeFocused();
    expect(await rowTop()).toBe(top);
  } finally {
    release();
  }
  await expect(retry).toBeFocused();
  await expect(loading).toHaveCount(0);
  await expect(earlier).toHaveCount(0);
  await list.dispatchEvent("scroll");
  await guard.waitForApiIdle();
  const older = (n: number) =>
    `limit=50&before=${row(n).timestamp}&beforeId=${row(n).id}`;
  expect(queries).toEqual(["limit=30", older(0), older(-50)]);
  await retry.press("Space");
  await expect(list.getByText("Message -60", { exact: true })).toBeInViewport();
  await expect(list).toBeFocused();
  await expect(retry).toHaveCount(0);
  await expect(earlier).toBeEnabled();
  await expect(earlier).toHaveCSS("opacity", "1");
  await expect(loading).toHaveCount(0);
  await expect(earlier).toBeInViewport();
  if (info.project.use.hasTouch) await earlier.tap();
  else await earlier.click();
  await expect(list.getByText("Message -70", { exact: true })).toBeInViewport();
  await expect(earlier).toHaveCount(0);
  await expect
    .poll(() => [...acknowledged].sort())
    .toEqual([...visible].sort());
  await expect(draft).toHaveValue("Keep this draft");
  expect(queries).toEqual([
    "limit=30",
    older(0),
    older(-50),
    older(-50),
    older(-60),
  ]);
});
