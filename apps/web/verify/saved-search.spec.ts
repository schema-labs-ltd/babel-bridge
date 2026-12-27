import { expect, openApp, test } from "./support.ts";

test("Search messages opens a saved match without reading or leaving the inbox", async ({
  page,
  guard,
}, info) => {
  await openApp(page);
  const contacts = page.locator("#contacts-list .contact-item");
  await expect(contacts.filter({ hasText: "Family" })).toBeVisible();
  const filter = page.locator("#inbox-search-input");
  await filter.fill("Lucía");
  await expect(contacts.filter({ hasText: "Family" })).toHaveCount(0);
  await guard.waitForApiIdle();

  const launch = page.getByRole("button", {
    name: "Search messages",
    exact: true,
  });
  const dialog = page.getByRole("dialog", { name: "Search messages" });
  const field = dialog.getByLabel("Message text");
  const action = (name: string) =>
    dialog.getByRole("button", { name, exact: true });
  const hit = dialog.locator(".saved-hit");
  const fits = async () =>
    expect
      .poll(() =>
        page.evaluate(() => {
          const elements = [
            document.documentElement,
            ...document.querySelectorAll<HTMLElement>(
              "#saved-search[open], #saved-search[open] div:not([hidden])",
            ),
          ];
          return elements
            .filter((el) => el.scrollWidth > el.clientWidth)
            .map((el) => [el.id, el.scrollWidth, el.clientWidth]);
        }),
      )
      .toEqual([]);
  const requests: string[] = [];
  const query = "PHOTOS from yesterday";
  const before = page.url();
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (
      request.method() === "POST" ||
      /^\/api\/(messages\/|media\/|link-preview)/.test(url.pathname)
    )
      requests.push(url.pathname + url.search);
  });
  await launch.click();
  await expect(field).toBeFocused();
  await dialog.screenshot({ path: info.outputPath("saved-search.png") });
  await field.fill("  " + query + "  ");
  await field.press("Control+k");
  await expect(page.locator("#command-palette")).toBeHidden();
  expect(requests).toEqual([]);
  const searching = page.waitForRequest(
    (r) => new URL(r.url()).pathname === "/api/message-search",
  );
  await field.press("Enter");
  expect((await searching).postDataJSON()).toEqual({ query });
  await expect(hit).toHaveCount(1);
  await expect(hit).toContainText("Family");
  await expect(hit).toContainText("Photos from yesterday");
  await expect(hit.locator("mark")).toHaveText("Photos from yesterday");
  await fits();
  const opening = page.waitForRequest(
    (r) => new URL(r.url()).pathname === "/api/message-context",
  );
  await hit.click();
  const payload = (await opening).postDataJSON();
  expect(payload.messageId).toBe("FAKE-F2");
  expect(payload.query).toBe(query);
  const lines = dialog.locator("article");
  await expect(lines.filter({ hasText: "Bom dia a todos!" })).toBeVisible();
  await expect(dialog.locator("article[aria-current=true]")).toContainText(
    "Photos from yesterday",
  );
  await expect(lines.filter({ hasText: "Alguém sabe" })).toBeVisible();
  await expect(action("Open chat")).toBeVisible();
  await fits();
  await action("Back to results").click();
  await expect(hit).toBeFocused();
  await expect(field).toHaveValue("  " + query + "  ");
  expect(page.url()).toBe(before);
  expect(
    await page.evaluate(
      (q) =>
        [localStorage, sessionStorage, history.state].some((v) =>
          JSON.stringify(v).includes(q),
        ),
      query,
    ),
  ).toBe(false);
  expect(requests).toEqual(["/api/message-search", "/api/message-context"]);
  await action("Clear").click();
  await expect(hit).toHaveCount(0);
  await expect(field).toHaveValue("");
  await field.fill("nonexistent saved phrase 8729");
  await action("Search").click();
  await expect(dialog.getByRole("status")).toContainText("No messages matched");
  await field.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(launch).toBeFocused();
  await expect(filter).toHaveValue("Lucía");
  await expect(page.locator("#chat-view")).toBeHidden();

  // A sparse page can legitimately have no matches and an empty boundary.
  // Simulate a malformed response first to exercise explicit retry.
  const cursor = { timestamp: 2000, boundary: "" };
  const phrase = "literal [x] 🌲";
  const generated = Array.from({ length: 20 }, (_, i) => ({
    contactId: payload.contactId,
    messageId: "odd '[] " + i,
    timestamp: 1800 - i,
    editedAtMs: 1900 + i,
    excerpt:
      phrase + " <img> " + i + " — " + "a saved message ".repeat(6).trim(),
    source: "translatedCaption",
  }));
  const searchUrl = new URL("/api/message-search", page.url()).href;
  const contextUrl = new URL("/api/message-context", page.url()).href;
  const searched: unknown[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(searchUrl, async (route) => {
    const body = route.request().postDataJSON();
    if (body.query !== phrase) return route.fallback();
    searched.push(body);
    if (searched.length === 2) await held;
    return route.fulfill({
      json:
        searched.length === 1
          ? {}
          : searched.length === 2
            ? { matches: [], nextCursor: cursor }
            : { matches: generated, nextCursor: null },
    });
  });
  const sample = generated[15];
  await page.route(contextUrl, (route) => {
    const body = route.request().postDataJSON();
    if (body.query !== phrase) return route.fallback();
    const { contactId, messageId, timestamp, editedAtMs } = sample;
    expect(body).toEqual({
      contactId,
      messageId,
      timestamp,
      editedAtMs,
      query: phrase,
    });
    return route.fulfill({
      json: {
        contactId,
        messageId,
        earlierIncomplete: true,
        laterIncomplete: true,
        messages: [
          ...Array.from({ length: 5 }, (_, index) => ({
            messageId: "before-" + index,
            timestamp: timestamp - 5 + index,
            kind: "text",
            isFromMe: false,
            originalText: "A nearby message. ".repeat(6),
          })),
          {
            messageId,
            timestamp,
            editedAtMs,
            kind: "image",
            isFromMe: true,
            originalText: "Sample photo",
            translatedText: sample.excerpt,
          },
        ],
      },
    });
  });
  await launch.click();
  await field.fill(phrase);
  await action("Search").click();
  await action("Try again").press("Enter");
  try {
    await expect(dialog.getByRole("status")).toBeFocused();
    await page.keyboard.press("Control+k");
    await expect(page.locator("#command-palette")).toBeHidden();
  } finally {
    release();
  }
  await expect(dialog.getByRole("status")).toContainText("No matches yet");
  await action("Search older").click();
  await expect(hit).toHaveCount(20);
  expect(searched).toEqual([
    { query: phrase },
    { query: phrase },
    { query: phrase, cursor },
  ]);
  const selected = hit.nth(15);
  await selected.focus();
  await expect(selected).toBeInViewport();
  const results = page.locator("#saved-search-results");
  const savedTop = await results.evaluate((el) => el.scrollTop);
  expect(savedTop).toBeGreaterThan(0);
  await selected.press("Enter");
  const match = lines.filter({ has: page.locator(".saved-match") });
  await expect(match).toContainText(sample.excerpt);
  await expect(match.locator("mark")).toHaveText(phrase);
  await expect(dialog.locator("img")).toHaveCount(0);
  await expect(dialog).toContainText("Some earlier messages");
  await expect(dialog).toContainText("Some later messages");
  await fits();
  const mobile = (page.viewportSize()?.width ?? 0) <= 768;
  if (mobile) await page.goBack();
  else await page.keyboard.press("Escape");
  await expect(selected).toBeFocused();
  await expect
    .poll(() => results.evaluate((el) => el.scrollTop))
    .toBeCloseTo(savedTop, 0);
  if (mobile) {
    const portrait = page.viewportSize()!;
    const landscape = { width: 844, height: 390 };
    await selected.press("Enter");
    await expect(match).toBeFocused();
    await page.setViewportSize(landscape);
    await expect(match).toBeInViewport({ ratio: 0.25 });
    await page.goBack();
    await expect(selected).toBeFocused();
    await expect(selected).toBeInViewport({ ratio: 0.25 });
    await page.setViewportSize(portrait);
    await expect(selected).toBeInViewport({ ratio: 0.25 });
    await page.goBack();
    await expect(dialog).toBeHidden();
    await page.setViewportSize(landscape);
    await launch.click();
    await expect(field).toHaveValue("");
    await page.goBack();
    await expect(dialog).toBeHidden();
    await page.setViewportSize(portrait);
  } else await action("Close").click();
  await expect(dialog).toBeHidden();
  await expect(filter).toHaveValue("Lucía");

  // Explicitly opening a chat is the only step that uses normal chat reads.
  const initialSize = page.viewportSize()!;
  async function openFamily(rotateBack = false) {
    await launch.click();
    await field.fill(query);
    await field.press("Enter");
    await hit.click();
    if (rotateBack) await page.setViewportSize(initialSize);
    await action("Open chat").click();
    await expect(dialog).toBeHidden();
    await expect(page.locator("#chat-name")).toContainText("Family");
  }
  await openFamily();
  if (mobile) await page.setViewportSize({ width: 1100, height: 760 });
  const composer = page.locator("#message-input");
  await page
    .locator(
      '.message[data-message-id="FAKE-F2"] [data-message-action="reply"]',
    )
    .press("Enter");
  await expect(page.locator("#reply-preview")).toContainText(
    "Photos from yesterday",
  );
  await composer.fill("My reply in progress");
  await openFamily(mobile);
  await expect(composer).toHaveValue("My reply in progress");
  await expect(page.locator("#reply-preview")).toContainText(
    "Photos from yesterday",
  );
  await expect(filter).toHaveValue("Lucía");
  if (mobile) {
    // Dismissing the picker should pop its entry and leave exactly one chat.
    await expect
      .poll(() => page.evaluate(() => history.state?.chat))
      .toBe("120363000000000001@g.us");
    await page.goBack();
    await expect(page.locator("#chat-view")).toBeHidden();
    await expect(filter).toBeVisible();
  }
});

test("a long caption opens at the literal translated match and respects manual scrolling", async ({
  page,
}, info) => {
  await openApp(page);
  const contact = page.locator("#contacts-list .contact-item").first();
  await expect(contact).toBeVisible();
  const contactId = await contact.getAttribute("data-contact-id");
  const messageId = "long-caption";
  const timestamp = 1800;
  const phrase = "Sample [X] 🌲";
  const excerpt = "… " + phrase + " …";
  const originalText = "──────────\n".repeat(78);
  const translatedText = "──────────\n".repeat(35) + excerpt + " <img>";
  await page.route("**/api/message-search", (route) =>
    route.fulfill({
      json: {
        matches: [
          {
            contactId,
            messageId,
            timestamp,
            excerpt,
            source: "translatedCaption",
          },
        ],
        nextCursor: null,
      },
    }),
  );
  await page.route("**/api/message-context", (route) =>
    route.fulfill({
      json: {
        contactId,
        messageId,
        earlierIncomplete: false,
        laterIncomplete: false,
        messages: [
          {
            messageId,
            timestamp,
            kind: "image",
            isFromMe: true,
            originalText,
            translatedText,
          },
          {
            messageId: "later",
            timestamp: timestamp + 1,
            kind: "text",
            isFromMe: false,
            originalText,
          },
        ],
      },
    }),
  );
  await page.locator("#saved-search-open").click();
  const field = page.locator("#saved-search-query");
  await field.fill(phrase.toLowerCase());
  await field.press("Enter");
  const hit = page.locator(".saved-hit");
  await expect(hit.locator("mark")).toHaveText(phrase);
  await expect(hit.locator(".saved-excerpt")).toHaveText(excerpt);
  await hit.press("Enter");
  const pane = page.locator("#saved-search-context");
  const selected = pane.locator("article[aria-current]");
  const mark = selected.locator("mark");
  await expect(selected).toBeFocused();
  await expect(mark).toHaveText(phrase);
  await expect(mark).toBeInViewport({ ratio: 0.99 });
  await expect(pane.locator("img")).toHaveCount(0);
  await expect(selected.locator("p").last()).toHaveText(translatedText);
  // Capture only the synthetic highlight. No message history or contact data.
  await mark.screenshot({ path: info.outputPath("saved-match.png") });
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(mark).toBeInViewport({ ratio: 0.99 });
  await expect(selected).toBeFocused();

  // A reader who scrolled back to the original should stay there.
  await pane.evaluate(
    (list) =>
      new Promise<void>((resolve) => {
        list.addEventListener("scroll", () => resolve(), { once: true });
        list.scrollTop = 0;
      }),
  );
  await expect(mark).not.toBeInViewport();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(selected.locator("strong")).toBeInViewport();
  await expect(mark).not.toBeInViewport();
  await page.locator("#saved-search-back").click();
  await expect(hit).toBeFocused();
  await expect(field).toHaveValue(phrase.toLowerCase());
});
