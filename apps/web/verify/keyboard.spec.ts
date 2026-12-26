import { expect, FAKE, openApp, openChat, test } from "./support.ts";

test("composition, keyboard focus and dismissal stay with the active control", async ({
  page,
  guard,
}) => {
  await openApp(page);
  await openChat(page, FAKE.lucia);
  const draft = page.locator("#message-input");
  const input = page.locator("#command-palette-input");
  const buttons = page.locator("#command-palette-results button");
  const search = page.locator("#chat-search-input");
  const sent: string[] = [];
  await page.route("**/api/send", async (route) => {
    sent.push(route.request().postDataJSON().text);
    await route.fulfill({
      json: { messageId: "keyboard-confirmed", timestamp: Date.now() },
    });
  });

  await draft.fill("未確定");
  await expect(page.locator("#send-button")).toBeEnabled();
  // OS input methods can report either signal on the confirming key.
  await draft.dispatchEvent("keydown", {
    key: "Enter",
    ctrlKey: true,
    isComposing: true,
  });
  await draft.dispatchEvent("keydown", {
    key: "Enter",
    metaKey: true,
    keyCode: 229,
  });
  await draft.dispatchEvent("keydown", {
    key: "Enter",
    ctrlKey: true,
    repeat: true,
  });
  await draft.dispatchEvent("keydown", {
    key: "k",
    ctrlKey: true,
    isComposing: true,
  });
  await guard.waitForApiIdle();
  await expect(input).toBeHidden();
  await expect(draft).toHaveValue("未確定");
  expect(sent).toEqual([]);

  await draft.press("Control+k");
  await input.fill("saved messages");
  await expect(buttons.first()).toContainText("Search saved messages");
  for (const key of ["ArrowDown", "Enter", "Escape"]) {
    await input.dispatchEvent("keydown", { key, isComposing: true });
    await expect(input).toBeFocused();
  }
  await input.dispatchEvent("keydown", { key: "Enter", keyCode: 229 });
  await expect(input).toBeFocused();
  await input.fill("no result 41738");
  await expect(buttons).toHaveCount(0);
  await input.press("Tab");
  await expect(input).toBeFocused();
  await input.press("Escape");
  await expect(draft).toBeFocused();
  await expect(draft).toHaveValue("未確定");

  await draft.press("Control+k");
  await input.press("Shift+Tab");
  await expect(buttons.last()).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(input).toBeFocused();
  await input.press("ArrowDown");
  await expect(buttons.first()).toHaveClass(/active/);
  await input.press("ArrowDown");
  await expect(input).toBeFocused();
  await expect(buttons.nth(1)).toHaveClass(/active/);
  await input.press("Tab");
  await expect(buttons.first()).toBeFocused();
  await page.keyboard.press("Tab");
  const find = buttons.nth(1);
  await expect(find).toContainText("Search current conversation");
  await expect(find).toBeFocused();
  await expect(find).toHaveClass(/active/);
  // Synthetic events do not generate native clicks. Check cancellation
  // directly, then use a real key press for the ordinary activation below.
  expect(
    await find.evaluate((button) =>
      [
        { key: "Enter", isComposing: true },
        { key: "Enter", keyCode: 229 },
        { key: " ", isComposing: true },
      ].every(
        (init) =>
          !button.dispatchEvent(
            new KeyboardEvent("keydown", {
              ...init,
              bubbles: true,
              cancelable: true,
            }),
          ),
      ),
    ),
  ).toBe(true);
  await expect(find).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(buttons.first()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(find).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(search).toBeFocused();

  await search.fill("photos");
  await search.press("Control+k");
  await input.press("Escape");
  await expect(input).toBeHidden();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("photos");
  await search.press("Escape");
  await expect(search).toBeHidden();
  await draft.fill("確定");
  await draft.press("Control+Enter");
  await expect(draft).toHaveValue("");
  expect(sent).toEqual(["確定"]);
});
