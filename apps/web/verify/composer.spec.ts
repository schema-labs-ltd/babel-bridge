import type { Locator } from "@playwright/test";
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
  await input.evaluate((el) => (el.scrollTop = 100));
  await expect
    .poll(() => input.evaluate((el) => el.scrollTop))
    .toBeCloseTo(100, 0);
  await page.setViewportSize({ width: 320, height: 640 });
  await expect
    .poll(() => input.evaluate((el) => el.clientHeight))
    .toBeGreaterThan(100);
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
  await input.evaluate((el) => (el.scrollTop = 100));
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
