import type { WebSocketRoute } from "@playwright/test";
import { expect, openApp, openChat, test } from "./support.ts";

test("shared locations stay local until Open in Google Maps", async ({
  page,
  context,
  guard,
}, info) => {
  const contactId = "447700900003@s.whatsapp.net";
  let stream!: WebSocketRoute;
  await page.routeWebSocket(
    (url) => url.pathname === "/ws",
    (route) => {
      stream = route;
      route.connectToServer();
    },
  );
  await openApp(page);
  await openChat(page, contactId);
  const list = page.locator("#messages-list");
  const card = list.locator(
    '.message[data-message-id="FAKE-S3"] .message-location',
  );
  await expect(card).toContainText("Big Ben");
  await expect(card).toContainText("London SW1A 0AA");
  await expect(card).toContainText("51.500700, -0.124600");
  await expect(card.locator("img, iframe, object, embed")).toHaveCount(0);
  const destination = "https://www.google.com/maps?q=51.5007,-0.1246";
  const link = card.getByRole("link", { name: "Open in Google Maps" });
  await expect(link).toHaveAttribute("href", destination);
  await expect(link).toHaveAttribute("rel", /\bnoopener\b/);
  await expect(link).toHaveAttribute("rel", /\bnoreferrer\b/);
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(link).toHaveAttribute("referrerpolicy", "no-referrer");
  await card.screenshot({ path: info.outputPath("location.png") });

  // Append and then redraw with a long place name. This is an outgoing
  // fixture so the server won't receive a read receipt for a synthetic ID.
  const name = "Riverside".repeat(60);
  const message = {
    contactId,
    id: "new-location",
    timestamp: Date.now(),
    isFromMe: true,
    content: { type: "location", latitude: 0, longitude: -180, name },
  };
  stream.send(JSON.stringify({ type: "message", message }));
  const added = list.locator('.message[data-message-id="new-location"]');
  await expect(added).toContainText(name);
  await expect(added.getByRole("link")).toHaveAttribute(
    "href",
    "https://www.google.com/maps?q=0,-180",
  );
  await list.evaluate((el) => (el.scrollTop = el.scrollHeight));
  stream.send(
    JSON.stringify({
      type: "message_updated",
      message: {
        ...message,
        content: {
          ...message.content,
          longitude: 181,
          address: "Greenway",
          edited_at_ms: 1,
        },
      },
    }),
  );
  await expect(added).toContainText("Greenway");
  await expect(added).toContainText(name);
  await expect(added.getByRole("link")).toHaveCount(0);
  await expect(
    list.locator(".message-location img, .message-location iframe"),
  ).toHaveCount(0);
  await link.scrollIntoViewIfNeeded();
  await expect(link).toBeInViewport({ ratio: 0.98 });
  expect(
    await list.evaluate(
      (el) =>
        el.scrollWidth <= el.clientWidth &&
        document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await guard.waitForApiIdle();

  // The original page keeps the strict external request guard. Intercept
  // the new tab's initial navigation before any network request is sent.
  const origin = new URL(page.url()).origin;
  const requests: string[] = [];
  await context.route(
    (url) => url.origin !== origin,
    async (route) => {
      const request = route.request();
      requests.push(request.url());
      if (!request.isNavigationRequest() || request.url() !== destination)
        return route.abort();
      await route.fulfill({
        contentType: "text/html",
        body: "<title>Local map fixture</title>",
      });
    },
  );
  const touch = info.project.use.hasTouch;
  if (!touch) {
    await link.focus();
    await expect(link).toBeFocused();
  }
  const [popup] = await Promise.all([
    context.waitForEvent("page"),
    touch ? link.tap() : link.press("Enter"),
  ]);
  await expect(popup).toHaveTitle("Local map fixture");
  expect(
    await popup.evaluate(
      () => window.opener === null && document.referrer === "",
    ),
  ).toBe(true);
  expect(requests).toEqual([destination]);
  await popup.close();
});
