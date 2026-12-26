import { expect, openApp, openChat, test } from "./support.ts";

test("only continuous reading of an uncovered chat sends a receipt", async ({
  page,
  guard,
}) => {
  // Use Sam so the fake bridge’s timed live arrival for Lucía cannot interfere.
  const chat = "447700900003@s.whatsapp.net";
  const requests: string[][] = [];
  const id = "covered-message";
  await page.route("**/api/contacts/*/read", (route) => {
    requests.push(route.request().postDataJSON().messageIds);
    return route.fulfill({ json: { success: true, unreadCount: 0 } });
  });
  await page.route(
    (url) => url.pathname === "/api/messages/" + encodeURIComponent(chat),
    (route) =>
      route.fulfill({
        json: {
          messages: [
            {
              id,
              contactId: chat,
              timestamp: Date.now(),
              isFromMe: false,
              content: { type: "text", body: "Sample" },
            },
          ],
          hasMore: false,
        },
      }),
  );
  await page.clock.install();
  await openApp(page);
  // Stop time before opening the conversation, even on a slow test host.
  await page.clock.pauseAt(
    new Date((await page.evaluate(() => Date.now())) + 5000),
  );
  await openChat(page, chat);
  await expect(
    page.locator(`[data-message-id="${id}"].message`),
  ).toBeInViewport();

  const draft = page.locator("#message-input");
  await page.clock.runFor(450);
  await draft.press("Control+k");
  const palette = page.locator("#command-palette-input");
  await expect(palette).toBeVisible();
  await page.clock.runFor(2400);
  await guard.waitForApiIdle();
  expect(requests).toEqual([]);
  await palette.press("Escape");

  // No access to audio or external services. Exercise an actual app dialog.
  const dialog = page.locator("dialog.voice-dialog");
  await page.clock.runFor(500);
  await dialog.evaluate((el: HTMLDialogElement) => el.showModal());
  await page.clock.runFor(2400);
  await guard.waitForApiIdle();
  expect(requests).toEqual([]);
  await dialog.evaluate((el: HTMLDialogElement) => el.close());

  // Interruptions between two samples must still break the viewing period.
  for (const type of ["blur", "pagehide"]) {
    await page.clock.runFor(600);
    await page.evaluate((name) => window.dispatchEvent(new Event(name)), type);
  }
  await page.clock.runFor(600);
  await page.evaluate(() =>
    document.dispatchEvent(new Event("visibilitychange")),
  );
  await page.clock.runFor(600);
  await draft.press("Control+k");
  await palette.press("Escape");
  await page.clock.runFor(600);
  // An overlay mounted after sign-in can come and go within one tick.
  await page.evaluate(() => {
    const later = document.createElement("dialog");
    document.body.append(later);
    later.showModal();
    later.close();
    later.remove();
  });
  await page.clock.runFor(600);
  // A mounted overlay can change visibility without changing its class.
  const cover = page.locator("#short-cover");
  await page.evaluate(() => {
    const el = document.createElement("div");
    el.className = "overlay";
    el.id = "short-cover";
    el.style.display = "none";
    document.body.append(el);
  });
  await page.clock.runFor(600);
  await cover.evaluate((el) => {
    el.style.display = "flex";
    el.style.display = "none";
  });
  await page.clock.runFor(600);
  await cover.evaluate((el) => el.remove());
  // Keep the chat covered through another flush so a prematurely earned
  // receipt cannot masquerade as a successful read after the final return.
  const overlay = page.locator("#connecting-overlay");
  await overlay.evaluate((el) => el.classList.remove("hidden"));
  await expect(overlay).toBeVisible();
  await page.clock.runFor(2200);
  await guard.waitForApiIdle();
  expect(requests).toEqual([]);
  await overlay.evaluate((el) => el.classList.add("hidden"));

  await page.clock.runFor(2200);
  await guard.waitForApiIdle();
  expect(requests).toEqual([[id]]);
});
