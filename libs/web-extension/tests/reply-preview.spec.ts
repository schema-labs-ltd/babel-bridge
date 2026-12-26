import { test, expect, type Page, type FrameLocator } from "@playwright/test";
import { calls, open, release } from "./feed-helpers";

async function draft(page: Page, options: string) {
  const ui = await open(page, options);
  await ui
    .getByRole("button", { name: "Open chat with Alice Laurent" })
    .click();
  const reply = ui.getByRole("button", { name: "Reply", exact: true });
  await expect(reply.first()).toBeVisible();
  await ui.locator("#draft").fill("A draft for review");
  return {
    ui,
    reply,
    prepare: ui.locator("#prepare"),
    dialog: ui.getByRole("dialog"),
  };
}

async function noSends(page: Page) {
  expect(await calls(page, "send_message")).toEqual([]);
  expect(await calls(page, "reply_to_message")).toEqual([]);
}

// Use the next host notification as a barrier so a late result is
// observed without another user action masking an overwritten preview.
async function releasePreview(page: Page, ui: FrameLocator, fail = false) {
  await release(page, "prepare_message", fail);
  await page.evaluate(() => {
    const host = window as unknown as {
      notify: (method: string, params: object) => void;
    };
    host.notify("ui/notifications/host-context-changed", { theme: "dark" });
  });
  await expect(ui.locator("html")).toHaveAttribute("data-theme", "dark");
}

for (const fail of [false, true]) {
  test(`a changed quote ignores late preparation ${fail ? "failure" : "success"} and keeps the new preview`, async ({
    page,
  }) => {
    const { ui, reply, prepare, dialog } = await draft(page, "?holdPrepare=1");
    await reply.nth(0).click();
    await prepare.click();
    await expect
      .poll(async () => (await calls(page, "prepare_message")).length)
      .toBe(1);
    await reply.nth(1).click();
    await expect(ui.locator("#reply-text")).toContainText(
      "Yes, it looks lovely",
    );
    await expect(prepare).toBeEnabled();
    await prepare.click();
    await expect(dialog).toBeVisible();
    await expect(ui.locator("#confirm-quote")).toContainText(
      "Yes, it looks lovely",
    );
    await releasePreview(page, ui, fail);
    await expect(dialog).toBeVisible();
    await expect(ui.locator("#confirm-quote")).toContainText(
      "Yes, it looks lovely",
    );
    await expect(ui.locator("#error")).toBeHidden();
    const prepared = await calls(page, "prepare_message");
    expect(prepared.map((c) => c.args.reply_to_message_id)).toEqual([
      "a1",
      "a2",
    ]);
    await noSends(page);
    await ui.locator("#confirm-send").click();
    await expect(dialog).toBeHidden();
    const sent = await calls(page, "reply_to_message");
    expect(sent.map((c) => c.args.preparation_token)).toEqual([
      "synthetic-preview-a2",
    ]);
    expect(await calls(page, "send_message")).toEqual([]);
  });
}

for (const action of ["choose", "cancel", "reselect"]) {
  test(`changing the quote invalidates a pending confirmation (${action})`, async ({
    page,
  }) => {
    const { ui, reply, prepare, dialog } = await draft(page, "?holdPrepare=1");
    if (action !== "choose") await reply.first().click();
    await prepare.click();
    await expect
      .poll(async () => (await calls(page, "prepare_message")).length)
      .toBe(1);
    if (action === "cancel") await ui.locator("#cancel-reply").click();
    else await reply.first().click();
    await releasePreview(page, ui);
    await expect(prepare).toBeEnabled();
    await expect(dialog).not.toBeVisible();
    await expect(ui.locator("#draft")).toHaveValue("A draft for review");
    await noSends(page);
  });
}

for (const [mode, quoted] of [
  ["wrongQuote", true],
  ["missingQuote", true],
  ["wrongQuote", false],
] as const) {
  test(`reject ${mode} for ${quoted ? "a reply" : "an ordinary message"}`, async ({
    page,
  }) => {
    const { ui, reply, prepare, dialog } = await draft(page, `?${mode}=1`);
    if (quoted) await reply.first().click();
    await prepare.click();
    await expect(ui.locator("#error-text")).toContainText("reply");
    await expect(dialog).not.toBeVisible();
    await expect(prepare).toBeEnabled();
    await expect(ui.locator("#draft")).toHaveValue("A draft for review");
    await noSends(page);
  });
}

test("quote is inert, fits a narrow preview and clears on ordinary messages", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 350, height: 650 });
  const { ui, reply, prepare, dialog } = await draft(page, "?longQuote=1");
  await reply.first().click();
  await prepare.click();
  const quote = ui.locator("#confirm-quote");
  await expect(quote).toContainText("<em>Sample</em>");
  await expect(quote.locator("em")).toHaveCount(0);
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
  await quote.screenshot({ path: info.outputPath("synthetic-quote.png") });
  await ui.locator("#cancel-send").click();
  await ui.locator("#cancel-reply").click();
  await prepare.click();
  await expect(dialog).toBeVisible();
  await expect(quote).toBeHidden();
  await expect(quote).toBeEmpty();
  await noSends(page);
});
