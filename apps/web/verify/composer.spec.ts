import type { Locator, Page } from "@playwright/test";
import { expect, FAKE, openApp, openChat, test } from "./support.ts";

const draft = "Can we meet outside the station at half past two?";

async function fits(input: Locator, empty: boolean) {
  await expect
    .poll(() =>
      input.evaluate((field: HTMLTextAreaElement, empty) => {
        const style = getComputedStyle(field);
        const measure = document.createElement("canvas").getContext("2d")!;
        measure.font = style.font;
        const width =
          field.clientWidth -
          parseFloat(style.paddingLeft) -
          parseFloat(style.paddingRight);
        const height =
          field.clientHeight -
          parseFloat(style.paddingTop) -
          parseFloat(style.paddingBottom);
        return {
          placeholder: measure.measureText(field.placeholder).width <= width,
          lines: !empty || height < parseFloat(style.lineHeight) * 2,
          font: parseFloat(style.fontSize) >= 16,
          vertical: field.scrollHeight <= field.clientHeight + 1,
          horizontal: field.scrollWidth <= field.clientWidth + 1,
          page: document.documentElement.scrollWidth <= innerWidth,
        };
      }, empty),
    )
    .toEqual({
      placeholder: true,
      lines: true,
      font: true,
      vertical: true,
      horizontal: true,
      page: true,
    });
}

// The composer can adjust height in a frame after ResizeObserver runs.
async function layoutFrames(input: Locator) {
  await input.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
}

async function scrollDraft(input: Locator, top: number) {
  // WebKit exposes the assigned offset before the app receives the scroll.
  // Rotate only after the old layout has actually displayed that position.
  await layoutFrames(input);
  const moved = await input.evaluate(
    (field, top) =>
      new Promise<boolean>((resolve) => {
        const before = field.scrollTop;
        const scrolled = () => resolve(true);
        field.addEventListener("scroll", scrolled, { once: true });
        field.scrollTop = top;
        if (field.scrollTop === before) {
          // An unchanged offset does not dispatch another scroll event.
          field.removeEventListener("scroll", scrolled);
          resolve(false);
        }
      }),
    top,
  );
  await layoutFrames(input);
  expect(await input.evaluate((field) => field.scrollTop)).toBeCloseTo(top, 0);
  return moved;
}

async function reflowReply(page: Page, input: Locator) {
  const line = draft + " See you then.";
  const text = Array(24).fill(line).join("\n");
  await page.setViewportSize({ width: 667, height: 320 });
  await input.fill(text);
  await expect
    .poll(() => input.evaluate((el) => el.clientHeight))
    .toBeLessThan(80);

  // Equal paragraphs give us an independent measure of the selected
  // line's position before and after the textarea changes width.
  function selectionProbe(text: string, index: number, length: number) {
    const paragraphs = text.split("\n");
    const start = index * (paragraphs[0].length + 1);
    const selectedLine = (place: boolean) =>
      input.evaluate(
        async (
          field: HTMLTextAreaElement,
          { place, start, index, length, count },
        ) => {
          const style = getComputedStyle(field);
          const padding = parseFloat(style.paddingTop);
          const paragraph =
            (field.scrollHeight - padding - parseFloat(style.paddingBottom)) /
            count;
          const top = index * paragraph + padding;
          if (place) {
            field.setSelectionRange(start, start + length);
            field.scrollTop = top - padding;
            // Check a displayed selection before rotating. The native
            // scroll event arrives on the next frame.
            await new Promise(requestAnimationFrame);
          }
          return {
            selection: [field.selectionStart, field.selectionEnd],
            visible:
              top >= field.scrollTop - 1 &&
              top + parseFloat(style.lineHeight) <=
                field.scrollTop + field.clientHeight + 1,
          };
        },
        { place, start, index, length, count: paragraphs.length },
      );
    const expected = { selection: [start, start + length], visible: true };
    return { selectedLine, expected };
  }

  // Paragraph 21's portrait position exceeds landscape's scroll limit.
  for (const index of [15, 20]) {
    const { selectedLine, expected } = selectionProbe(text, index, 6);
    expect(await selectedLine(true)).toEqual(expected);
    await page.setViewportSize({ width: 320, height: 568 });
    await expect
      .poll(() => input.evaluate((el) => el.clientHeight))
      .toBeGreaterThan(100);
    await expect.poll(() => selectedLine(false)).toEqual(expected);
    await expect(input).toBeFocused();
    await page.setViewportSize({ width: 667, height: 320 });
    await expect
      .poll(() => input.evaluate((el) => el.clientHeight))
      .toBeLessThan(80);
    await expect.poll(() => selectedLine(false)).toEqual(expected);
  }

  // At the desktop breakpoint a smaller font and padding can shorten
  // the draft even though the sidebar leaves less room for the field.
  const ticket =
    "See you at the gate on Wednesday for the match. Please bring in all the tickets.";
  const tickets = Array(30).fill(ticket).join("\n");
  await page.setViewportSize({ width: 375, height: 720 });
  await input.fill(tickets);
  await expect.poll(() => input.evaluate((el) => el.clientHeight)).toBe(150);
  const caret = selectionProbe(tickets, 24, 0);
  expect(await caret.selectedLine(true)).toEqual(caret.expected);
  await page.setViewportSize({ width: 844, height: 390 });
  await expect
    .poll(() => input.evaluate((el) => el.clientHeight))
    .toBeLessThan(100);
  await expect.poll(() => caret.selectedLine(false)).toEqual(caret.expected);
  await expect(input).toBeFocused();

  // Scroll away from the caret. A rewrap must not pull it back on screen.
  await scrollDraft(input, 68);
  const hidden = { ...caret.expected, visible: false };
  expect(await caret.selectedLine(false)).toEqual(hidden);
  for (const [width, height] of [
    [375, 720],
    [844, 390],
  ]) {
    await page.setViewportSize({ width, height });
    await expect
      .poll(() => input.evaluate((el) => el.clientHeight > 100))
      .toBe(width === 375);
    await expect
      .poll(() => input.evaluate((el) => el.scrollTop))
      .toBeCloseTo(68, 0);
    await expect.poll(() => caret.selectedLine(false)).toEqual(hidden);
    await expect(input).toBeFocused();
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await input.fill(text);
  await expect.poll(() => input.evaluate((el) => el.clientHeight)).toBe(150);
  await input.evaluate((field: HTMLTextAreaElement) => {
    field.setSelectionRange(field.value.length, field.value.length);
    // Native scrolling to a caret can leave the padding below it clipped.
    field.scrollTop =
      field.scrollHeight -
      field.clientHeight -
      parseFloat(getComputedStyle(field).paddingBottom);
  });
  // Simulate the visual viewport value supplied when the keyboard opens.
  const keyboard = (height: number) =>
    page.addStyleTag({
      content: `:root { --viewport-height: ${height}px !important; }`,
    });
  const reduced = await keyboard(480);
  await expect
    .poll(() => input.evaluate((el) => el.clientHeight))
    .toBeLessThan(120);
  await expect
    .poll(() =>
      input.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight),
    )
    .toBeLessThanOrEqual(1);
  await scrollDraft(input, 68);
  await reduced.evaluate((el) => {
    el.parentNode?.removeChild(el);
  });
  await expect.poll(() => input.evaluate((el) => el.clientHeight)).toBe(150);
  await page.setViewportSize({ width: 390, height: 390 });
  await expect
    .poll(() => input.evaluate((el) => el.clientHeight))
    .toBeLessThan(100);
  await expect
    .poll(() => input.evaluate((el) => el.scrollTop))
    .toBeCloseTo(68, 0);

  for (const [width, height, available] of [
    [320, 568, 300],
    [320, 320, 320],
    [769, 320, 320],
  ]) {
    await page.setViewportSize({ width, height });
    const override = available < height ? await keyboard(available) : null;
    for (const value of [draft, text]) {
      await input.fill(value);
      await expect
        .poll(() =>
          page.evaluate(() => {
            const box = (id: string) =>
              document.getElementById(id)!.getBoundingClientRect();
            return Math.max(
              box("message-input").bottom,
              box("send-button").bottom,
            );
          }),
        )
        .toBeLessThanOrEqual(available);
      await expect(page.locator("#reply-preview")).toBeInViewport();
      await expect(page.locator("#send-button")).toBeInViewport({
        ratio: 0.98,
      });
      expect(
        (await page.locator("#messages-list").boundingBox())!.height,
      ).toBeGreaterThan(24);
    }
    await override?.evaluate((el) => {
      el.parentNode?.removeChild(el);
    });
  }
  await page.setViewportSize({ width: 320, height: 640 });
}

test("composer keeps room for a draft and its tools across phone widths", async ({
  page,
  guard,
}, info) => {
  const touch = info.project.use.hasTouch;
  const activate = async (button: Locator) =>
    touch ? button.tap() : button.press("Enter");
  const input = page.locator("#message-input");
  const send = page.locator("#send-button");
  const camera = page.locator("#camera-button");
  const attach = page.locator("#attach-button");
  const emoji = page.locator("#emoji-button");
  const picker = page.locator("#emoji-picker");
  const voice = page.locator("#voice-record-button");
  const list = page.locator("#messages-list");
  await openApp(page);
  await openChat(page, FAKE.lucia);
  await guard.waitForApiIdle();
  if (!touch) {
    await expect(camera).toBeHidden();
    await expect(page.locator(".input-container")).toHaveCSS("display", "flex");
  }
  if (touch) {
    // A landscape phone can have a two-pane inbox, but still needs large type.
    await page.setViewportSize({ width: 844, height: 390 });
    await expect(input).toHaveAttribute("placeholder", "Type a message");
    await fits(input, true);
  }
  for (const width of [430, 390, 375, 360, 320]) {
    await page.setViewportSize({ width, height: 640 });
    await input.fill("");
    await expect(input).toHaveAttribute("placeholder", "Type a message");
    await fits(input, true);
    await input.fill(draft);
    await fits(input, false);
    await expect(input).toHaveValue(draft);
  }
  await page
    .locator(".message-input-area")
    .screenshot({ path: info.outputPath("draft.png") });
  const tools = [emoji, attach, ...(touch ? [camera] : []), voice];
  for (const tool of [...tools, send]) {
    await expect(tool).toHaveAccessibleName(/.+/);
    await expect(tool).toBeInViewport({ ratio: 0.98 });
    const box = (await tool.boundingBox())!;
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(40);
  }
  if (!touch) await expect(camera).toBeHidden();
  for (const tool of touch ? [attach, camera] : [attach]) {
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      activate(tool),
    ]);
    expect(await chooser.element().getAttribute("id")).toBe(
      tool === camera ? "camera-input" : "image-input",
    );
    await chooser.setFiles([]);
  }
  await activate(voice);
  const dialog = page.locator(".voice-dialog");
  await expect(
    dialog.getByRole("button", { name: "Start recording" }),
  ).toBeVisible();
  await activate(dialog.getByRole("button", { name: "Close", exact: true }));
  await expect(dialog).toBeHidden();
  await expect(input).toHaveValue(draft);

  await input.fill("a b");
  await input.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(1, 2));
  await activate(emoji);
  await expect(picker).toBeInViewport({ ratio: 0.98 });
  await expect(emoji).toHaveAttribute("aria-expanded", "true");
  const option = picker.locator(".emoji-item").first();
  await expect(option).toHaveRole("button");
  const chosen = await option.innerText();
  await activate(option);
  await expect(input).toHaveValue("a" + chosen + "b");
  await expect(input).toBeFocused();
  await expect(picker).toBeHidden();
  await expect(emoji).toHaveAttribute("aria-expanded", "false");

  await page
    .locator(
      '.message[data-message-id="FAKE-L3"] [data-message-action="reply"]',
    )
    .press("Enter");
  const reply = page.locator("#reply-preview");
  await expect(reply).toBeVisible();
  await reflowReply(page, input);
  const wrapped = draft + " I have our tickets and a table booked.";
  await input.fill(wrapped);
  await fits(input, false);
  const narrow = await input.evaluate((el) => el.clientHeight);
  await input.evaluate((el: HTMLTextAreaElement) =>
    el.setSelectionRange(4, 11),
  );
  for (const [width, height] of [
    [667, 320],
    [320, 640],
  ]) {
    await page.setViewportSize({ width, height });
    await fits(input, false);
    await expect(input).toHaveValue(wrapped);
    if (width === 667) {
      await expect
        .poll(() => input.evaluate((el) => el.clientHeight))
        .toBeLessThan(narrow);
    } else {
      await expect
        .poll(() => input.evaluate((el) => el.clientHeight))
        .toBe(narrow);
    }
    await expect(input).toBeFocused();
    await expect(reply).toBeInViewport({ ratio: 0.98 });
    await expect(send).toBeInViewport({ ratio: 0.98 });
    expect(
      await input.evaluate((el: HTMLTextAreaElement) => [
        el.selectionStart,
        el.selectionEnd,
      ]),
    ).toEqual([4, 11]);
  }
  // A focused end caret follows the last line. Reading farther up the
  // draft must not trigger the same jump when the field narrows.
  const long = Array(14).fill(draft).join(" ");
  const gap = () =>
    input.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
  await page.setViewportSize({ width: 667, height: 320 });
  await input.fill(long);
  await input.evaluate((el: HTMLTextAreaElement) => {
    el.setSelectionRange(el.value.length, el.value.length);
    el.scrollTop = el.scrollHeight;
  });
  await expect.poll(gap).toBeLessThanOrEqual(1);
  await page.setViewportSize({ width: 320, height: 640 });
  await expect
    .poll(() => input.evaluate((el) => el.clientHeight))
    .toBeGreaterThan(100);
  await expect.poll(gap).toBeLessThanOrEqual(1);
  await expect(input).toBeFocused();
  await page.setViewportSize({ width: 667, height: 320 });
  await expect
    .poll(() => input.evaluate((el) => el.scrollHeight - el.clientHeight))
    .toBeGreaterThan(150);
  expect(await scrollDraft(input, 100)).toBe(true);
  await expect
    .poll(() => input.evaluate((el) => el.scrollTop))
    .toBeCloseTo(100, 0);
  await page.setViewportSize({ width: 320, height: 640 });
  await expect
    .poll(() => input.evaluate((el) => el.clientHeight))
    .toBeGreaterThan(100);
  expect(await gap()).toBeGreaterThan(20);
  await layoutFrames(input);
  expect(await gap()).toBeGreaterThan(20);
  await page.setViewportSize({ width: 667, height: 320 });
  await expect(send).toBeInViewport({ ratio: 0.98 });
  expect((await list.boundingBox())!.height).toBeGreaterThan(24);
  await activate(emoji);
  await expect(picker).toBeInViewport({ ratio: 0.98 });
  await expect(emoji).toHaveAttribute("aria-expanded", "true");
  await option.focus();
  await page.keyboard.press("Escape");
  await expect(picker).toBeHidden();
  await expect(emoji).toHaveAttribute("aria-expanded", "false");
  await expect(emoji).toBeFocused();
  await scrollDraft(input, 100);
  await page.setViewportSize({ width: 320, height: 640 });
  await expect
    .poll(() => input.evaluate((el) => el.clientHeight))
    .toBeGreaterThan(100);
  expect(await input.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await expect(input).toHaveValue(long);
  await expect(reply).toBeVisible();

  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const sent: { text: string; replyTo?: string }[] = [];
  await page.route("**/api/send", async (route) => {
    sent.push(route.request().postDataJSON());
    await held;
    await route.fulfill({ json: { messageId: "composer-" + sent.length } });
  });
  await input.fill("first");
  await input.press("Enter");
  await input.press("b");
  await expect(input).toHaveValue("first\nb");
  expect(sent).toHaveLength(0);
  try {
    await input.press(touch ? "Meta+Enter" : "Control+Enter");
    await expect.poll(() => sent.length).toBe(1);
    await expect(send).toBeDisabled();
    await input.press("Control+Enter");
    await page.setViewportSize({ width: 360, height: 660 });
  } finally {
    release();
  }
  await expect(input).toHaveValue("");
  await expect(reply).toBeHidden();
  expect(sent).toEqual([
    expect.objectContaining({ text: "first\nb", replyTo: "FAKE-L3" }),
  ]);

  // Restore the wrapped draft after visiting a reply-only conversation.
  const family = "120363000000000001@g.us";
  await page.route(
    "**/api/contacts/" + encodeURIComponent(family) + "/settings",
    (route) => route.fulfill({ json: { replyOnly: true } }),
  );
  await input.fill(draft);
  await page.locator("#back-button").click();
  await openChat(page, family);
  await expect(input).toBeDisabled();
  for (const control of [...tools, send]) await expect(control).toBeDisabled();
  await page.locator("#back-button").click();
  await openChat(page, FAKE.lucia);
  await expect(input).toHaveValue(draft);
  await fits(input, false);
  await expect(send).toBeEnabled();
  await guard.waitForApiIdle();
  expect(sent).toHaveLength(1);
});
