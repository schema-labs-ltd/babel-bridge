import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { verifyTranslationBatch } from "./translation-batch.ts";
import { expiredSession, restartErrors } from "./error-guard.ts";
import {
  atLatest,
  expect,
  FAKE,
  openApp,
  openChat,
  signIn,
  storedStatus,
  test,
} from "./support.ts";

// The user journeys of issue #138, section 4, in the order a person uses the
// app. The restart and sign-out journeys come last because they change the
// shared container.

const health = (container: string) =>
  execFileSync(
    "docker",
    ["inspect", "--format", "{{.State.Health.Status}}", container],
    { encoding: "utf8" },
  ).trim();

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

test("a wrong password is refused and the right one opens the inbox", async ({
  page,
  guard,
}) => {
  await page.goto("/");
  guard.allow(/^HTTP 401 POST \/api\/auth$/, /status of 401/);
  const rejected = process.env.VERIFY_WEB_REJECTED_PASSWORD;
  if (!rejected) throw new Error("missing rejected password fixture");
  await signIn(page, rejected);
  await expect(page.locator("#password-error")).toBeVisible();
  await expect(page.locator("#main-container")).toBeHidden();
  guard.allow();
  await signIn(page);
  await expect(page.locator("#main-container")).toBeVisible();
  const names = page.locator("#contacts-list .contact-name");
  for (const name of FAKE.chatNames) {
    await expect(names.filter({ hasText: name })).toHaveCount(1);
  }

  const filters = page.getByRole("group", { name: "Filter chats" });
  const choose = async (name: string) => {
    const chip = filters.getByRole("button", { name, exact: true });
    if (test.info().project.use.hasTouch) await chip.tap();
    else await chip.click();
    await expect(chip).toHaveAttribute("aria-pressed", "true");
  };
  const unread = await page
    .locator(".contact-item.has-unread .contact-name")
    .allTextContents();
  await choose("Unread");
  await expect(names).toHaveText(unread);
  await choose("Groups");
  await expect(names).toHaveText(["Family"]);
  const search = page.locator("#inbox-search-input");
  await search.fill("luCÍA");
  await expect(names).toHaveText(["Lucía"]);
  await search.clear();
  await expect(names).toHaveText(["Family"]);
  await choose("All");
  await expect(names).toHaveCount(FAKE.chatNames.length);
  await openChat(page, FAKE.lucia);
  await expect(page.locator("#chat-name")).toHaveText("Lucía");
});

test("global settings links to What’s new without sharing the inbox address", async ({
  page,
}) => {
  await openApp(page);
  await page
    .getByRole("button", { name: "Global settings", exact: true })
    .click();
  const settings = page.locator("#appearance-modal");
  const link = settings.getByRole("link", {
    name: "What’s new (opens in a new tab)",
  });
  await expect(link).toBeInViewport({ ratio: 0.95 });
  await expect(link).toHaveAttribute(
    "href",
    "https://schema-labs-ltd.github.io/babel-bridge/whats-new.html",
  );
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(link).toHaveAttribute("rel", /\bnoopener\b/);
  await expect(link).toHaveAttribute("rel", /\bnoreferrer\b/);
  await link.focus();
  await expect(link).toBeFocused();
  // The footer contains only the public link and the two dialog actions.
  await settings.locator(".modal-footer").screenshot({
    path: test.info().outputPath("whats-new.png"),
    animations: "disabled",
  });
  await settings.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(settings).toBeHidden();
});

test("a chat opens at its latest message, and a sent message is read", async ({
  page,
}) => {
  await openApp(page);
  await openChat(page, FAKE.lucia);
  await expect.poll(() => atLatest(page)).toBe(true);

  const text = `verify ${randomUUID().slice(0, 8)}: hola`;
  await page.locator("#message-input").fill(text);
  // Keep the real request in flight long enough to observe the pending UI.
  let release!: () => void;
  const sending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/send", async (route) => {
    await sending;
    await route.fallback();
  });
  try {
    await page.locator("#send-button").click();
    await expect(page.locator("#send-button")).toBeDisabled();
  } finally {
    release();
  }
  const sent = page
    .locator("#messages-list .message.outgoing")
    .filter({ hasText: text });
  await expect(sent).toHaveCount(1);
  await expect(page.locator("#message-input")).toHaveValue("");
  // The web app shows "Sending…" until the server confirms the send, and no
  // tick marks after that, so delivery is checked on the stored message.
  await expect(sent.locator(".delivery-pending")).toHaveCount(0);
  await expect(sent.locator(".delivery-uncertain")).toHaveCount(0);
  const id = await sent.getAttribute("data-message-id");
  expect(id).toMatch(/^FAKE-OUT-/);
  await expect
    .poll(() => storedStatus(page, FAKE.lucia, id!), { timeout: 20_000 })
    .toBe("read");
  await expect.poll(() => atLatest(page)).toBe(true);
});

test("a received message translates once translation is on", async ({
  page,
}) => {
  await openApp(page);
  await openChat(page, FAKE.lucia);
  await page.locator("#chat-menu-button").click();
  await page.locator("#chat-settings-button").click();
  await page.locator("#translation-enabled").check();
  await page.locator("#settings-save").click();
  await expect(page.locator("#settings-modal")).toBeHidden();

  const message = page.locator(
    `.message[data-message-id="${FAKE.translatable}"]`,
  );
  const original = await message.locator(".message-text").innerText();
  await message.hover();
  await message.locator(".translate-button.can-translate").click();
  await expect(message.locator(".translation-indicator")).toBeVisible();
  await expect(message.locator(".message-text")).not.toHaveText(original);
  await test.step("stop, continue and retry just the failed incoming message", () =>
    verifyTranslationBatch(page));
});

test("the attachment button sends a picture", async ({ page }) => {
  await openApp(page);
  await openChat(page, FAKE.lucia);
  const before = await page.locator("#messages-list .message-image").count();
  const chooser = page.waitForEvent("filechooser");
  await page.locator("#attach-button").click();
  await (
    await chooser
  ).setFiles({ name: "verify.png", mimeType: "image/png", buffer: PNG });
  await expect(
    page.locator("#messages-list .message.outgoing .message-image"),
  ).toHaveCount(before + 1);
});

test("a photo selection cannot move to a different conversation", async ({
  page,
  guard,
}) => {
  await openApp(page);
  await openChat(page, FAKE.lucia);
  const uploads: string[] = [];
  await page.route("**/api/send-image", async (route) => {
    uploads.push(route.request().postDataJSON().contactId);
    await route.fulfill({ json: { messageId: "intercepted-photo" } });
  });
  const picker = page.waitForEvent("filechooser");
  const camera = page.locator("#camera-button");
  await (
    (await camera.isVisible()) ? camera : page.locator("#attach-button")
  ).click();
  const chooser = await picker;
  const back = page.locator("#back-button");
  if (await back.isVisible()) await back.click();
  await openChat(page, "120363000000000001@g.us");
  const warning = page.waitForEvent("dialog").then(async (dialog) => {
    const message = dialog.message();
    await dialog.dismiss();
    return message;
  });
  await chooser.setFiles({
    name: "test.png",
    mimeType: "image/png",
    buffer: PNG,
  });
  expect(await warning).toContain("Photo not sent");
  await guard.waitForApiIdle();
  expect(uploads).toEqual([]);
  await expect(page.locator("#messages-list .message-image")).toHaveCount(0);
  await expect(page.locator("#attach-button")).toBeEnabled();
});

test("a slow chat cannot keep the last draft or change a later visit", async ({
  page,
  guard,
}) => {
  await openApp(page);
  await openChat(page, FAKE.lucia);
  const input = page.locator("#message-input");
  const back = page.locator("#back-button");
  const family = "120363000000000001@g.us";
  await input.fill("Draft for Lucía");
  if (await back.isVisible()) await back.click();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const path = "/api/messages/" + encodeURIComponent(family);
  await page.route(
    (url) => url.pathname === path,
    async (route) => {
      await held;
      await route.fulfill({
        json: {
          messages: [
            {
              id: "held",
              contactId: family,
              timestamp: 1,
              content: { type: "text", body: "Delayed family message" },
            },
          ],
          hasMore: false,
        },
      });
    },
  );
  try {
    const requested = page.waitForRequest(
      (request) => new URL(request.url()).pathname === path,
    );
    await page.locator(`.contact-item[data-contact-id="${family}"]`).click();
    await requested;
    await expect(input).toHaveValue("");
    await input.fill("Draft for family");
    if (await back.isVisible()) await back.click();
    await openChat(page, FAKE.lucia);
    await expect(input).toHaveValue("Draft for Lucía");
    await input.fill("Updated draft");
    await page.locator("#chat-menu-button").click();
    await page.locator("#chat-search-toggle").click();
    await page.locator("#chat-search-input").fill("hola");
  } finally {
    release();
  }
  await guard.waitForApiIdle();
  await expect(page.locator("#chat-search-input")).toHaveValue("hola");
  await expect(page.locator("#chat-search-bar")).toBeVisible();
  await expect(input).toHaveValue("Updated draft");
  await expect(
    page.locator('#messages-list [data-message-id="held"]'),
  ).toHaveCount(0);
});

test("chat history offers a safe retry for an unrelated page", async ({
  page,
}) => {
  await openApp(page);
  const path = "/api/messages/" + encodeURIComponent(FAKE.lucia);
  await page.route(
    (url) => url.pathname === path,
    (route) =>
      route.fulfill({
        json: {
          messages: [
            {
              id: "wrong-chat",
              contactId: "other",
              timestamp: 1,
              content: { type: "text", body: "Unrelated" },
            },
          ],
          hasMore: false,
        },
      }),
    { times: 1 },
  );
  await page.locator(`.contact-item[data-contact-id="${FAKE.lucia}"]`).click();
  const retry = page.getByRole("button", {
    name: "Couldn’t load messages. Try again",
  });
  await expect(retry).toBeInViewport({ ratio: 0.95 });
  await expect(page.locator("#messages-list .message")).toHaveCount(0);
  // Only the generic retry control is included in the evidence.
  await retry.screenshot({
    path: test.info().outputPath("history-retry.png"),
    animations: "disabled",
  });
  await retry.click();
  await expect(page.locator("#messages-list .message").first()).toBeVisible();
  await expect(retry).toHaveCount(0);
  await expect(
    page.locator('#messages-list [data-message-id="wrong-chat"]'),
  ).toHaveCount(0);
});

test("a late AI reply cannot replace a different chat's draft or quote", async ({
  page,
  guard,
}) => {
  await openApp(page);
  await openChat(page, FAKE.lucia);
  const input = page.locator("#message-input");
  const back = page.locator("#back-button");
  const preview = page.locator("#reply-preview");
  const source = page.locator(
    `#messages-list .message[data-message-id="${FAKE.translatable}"]`,
  );
  const button = source.locator(".ai-reply-btn");
  const requests: string[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/ai-reply", async (route) => {
    const first = requests.length === 0;
    requests.push(route.request().postDataJSON().contactId);
    if (first) await held;
    await route.fulfill({
      json: {
        success: true,
        replyText: first ? "Earlier reply" : "Draft for review",
      },
    });
  });
  const sends: string[] = [];
  await page.route("**/api/send", async (route) => {
    sends.push("send");
    await route.fulfill({ json: { messageId: "unexpected" } });
  });
  await input.fill("Original draft");
  try {
    await source.hover();
    const requested = page.waitForRequest("**/api/ai-reply");
    await button.click();
    await requested;
    if (await back.isVisible()) await back.click();
    await openChat(page, "120363000000000001@g.us");
    await input.fill("Family draft");
  } finally {
    release();
  }
  await guard.waitForApiIdle();
  await expect(input).toHaveValue("Family draft");
  await expect(preview).toBeHidden();
  if (await back.isVisible()) await back.click();
  await openChat(page, FAKE.lucia);
  await expect(input).toHaveValue("Original draft");
  await expect(preview).toBeHidden();
  await source.hover();
  await button.click();
  await expect(input).toHaveValue("Draft for review");
  await expect(input).toBeEditable();
  await expect(preview).toBeVisible();
  await guard.waitForApiIdle();
  expect(requests).toEqual([FAKE.lucia, FAKE.lucia]);
  expect(sends).toEqual([]);
});

test("after a server restart the app reconnects and keeps the draft", async ({
  page,
  guard,
}) => {
  test.setTimeout(210_000);
  await openApp(page);
  // A returning user's session comes from the stored token, not a fresh
  // sign-in, so the password form must still work when it ends.
  await guard.waitForApiIdle();
  await page.reload();
  await expect(page.locator("#main-container")).toBeVisible();
  await openChat(page, FAKE.lucia);
  const draft = `verify ${randomUUID().slice(0, 8)}: written before the restart`;
  await page.locator("#message-input").fill(draft);

  const container = process.env.VERIFY_WEB_CONTAINER;
  if (!container) throw new Error("VERIFY_WEB_CONTAINER is not set");
  // Keep the same page and draft for both expiries. The second sign-in
  // catches listeners or reconnect timers accumulating between sessions.
  for (let cycle = 0; cycle < 2; cycle++) {
    await guard.waitForApiIdle();
    // Web sessions live in the server's memory, so a restart signs the browser
    // out: the app shows Connecting…, then asks for the password again. The
    // requests cut off by the restart fail on purpose.
    guard.allow(...restartErrors);
    execFileSync("docker", ["restart", "--time", "10", container]);
    await expect(page.locator("#chat-connection-status")).toBeVisible();
    await expect
      .poll(() => health(container), { timeout: 60_000 })
      .toBe("healthy");

    // The app asks for the password on its next reconnect attempt, which backs
    // off up to 30 s after the socket closed.
    await expect(page.locator("#password-overlay")).toBeVisible({
      timeout: 45_000,
    });
    await guard.waitForApiIdle();
    guard.allow();
    await signIn(page);
    await expect(page.locator("#main-container")).toBeVisible();
    if (!(await page.locator("#chat-view").isVisible())) {
      await openChat(page, FAKE.lucia);
    }
    await expect(page.locator("#chat-connection-status")).toBeHidden();
    await expect(page.locator("#message-input")).toHaveValue(draft);
  }

  // One tap must make one request, even after signing in again.
  const sends: boolean[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/send") {
      const body = request.postDataJSON();
      sends.push(
        request.method() === "POST" &&
          body.contactId === FAKE.lucia &&
          body.text === draft,
      );
    }
  });
  await page.locator("#send-button").click();
  const sent = page
    .locator("#messages-list .message.outgoing")
    .filter({ hasText: draft });
  await expect(sent).toHaveCount(1);
  await expect(sent).toHaveAttribute("data-message-id", /^FAKE-OUT-/);
  await expect(
    sent.locator(".delivery-pending, .delivery-uncertain"),
  ).toHaveCount(0);
  // The same session reloads the app straight into the inbox.
  await guard.waitForApiIdle();
  await page.reload();
  await expect(page.locator("#main-container")).toBeVisible();
  await openChat(page, FAKE.lucia);
  await expect(
    page.locator("#messages-list .message.outgoing").filter({ hasText: draft }),
  ).toHaveCount(1);
  expect(sends).toEqual([true]);
});

test("the PWA manifest, its icons and the apple-touch-icon load", async ({
  page,
  request,
}) => {
  await page.goto("/");
  const href = await page.locator('link[rel="manifest"]').getAttribute("href");
  const manifestUrl = new URL(href!, page.url());
  expect(manifestUrl.origin).toBe(new URL(page.url()).origin);
  const response = await request.get(manifestUrl.href, { maxRedirects: 0 });
  expect(response.status()).toBe(200);
  const manifest = await response.json();
  expect(manifest.icons?.length).toBeGreaterThan(0);
  const touchIcon = await page
    .locator('link[rel="apple-touch-icon"]')
    .getAttribute("href");
  const icons = [
    ...manifest.icons.map((icon: { src: string }) => icon.src),
    touchIcon,
  ];
  for (const src of icons) {
    const url = new URL(src, manifestUrl);
    expect(url.origin).toBe(manifestUrl.origin);
    const icon = await request.get(url.href, { maxRedirects: 0 });
    expect(icon.status(), src).toBe(200);
    expect(icon.headers()["content-type"], src).toMatch(/^image\//);
  }
});

test("signing out asks first, then unlinks WhatsApp", async ({
  page,
  guard,
}) => {
  await openApp(page);
  let dialogs = 0;
  page.on("dialog", (dialog) => {
    dialogs += 1;
    // The first prompt is declined, the second accepted.
    void (dialogs === 1 ? dialog.dismiss() : dialog.accept());
  });
  await page.locator("#logout-button").click();
  await expect.poll(() => dialogs).toBe(1);
  await expect(page.locator("#contacts-list .contact-item")).not.toHaveCount(0);
  await expect(page.locator("#password-overlay")).toBeHidden();

  // Signing out clears the server's data and sessions too, so the app's
  // next requests are refused until it asks for the password again.
  guard.allow(
    ...expiredSession,
    /^console\.error: Failed to fetch avatar: .*Unexpected end of JSON input/,
  );
  await page.locator("#logout-button").click();
  await expect.poll(() => dialogs).toBe(2);
  await expect(page.locator("#password-overlay")).toBeVisible();
  // Compared in the page, so a failure never prints the token.
  expect(
    await page.evaluate(() => localStorage.getItem("wa_auth_token") === null),
  ).toBe(true);
});
