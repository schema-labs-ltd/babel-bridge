import { test, expect, type FrameLocator, type Page } from "@playwright/test";
import { calls, open, release } from "./feed-helpers";

async function inbox(page: Page, query = "") {
  const ui = await open(page, query);
  await expect(ui.locator(".row-name")).toHaveText([
    "Alice Laurent",
    "Weekend in Lisbon",
  ]);
  return ui;
}

// Keep input and navigation in one event loop turn so the debounce cannot
// expire between them, even on a slow browser runner.
async function interrupt(ui: FrameLocator, query: string, next: string) {
  return ui.getByRole("searchbox").evaluate(
    (input: HTMLInputElement, { query, next }) => {
      input.value = query;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      const displayed = {
        rows: document.querySelectorAll(".chat-row").length,
        count: document.querySelector("#count")!.textContent,
        more: !document.querySelector<HTMLButtonElement>("#more-chats")!.hidden,
      };
      document.querySelector<HTMLButtonElement>(next)!.click();
      return displayed;
    },
    { query, next },
  );
}

async function barrier(page: Page, ui: FrameLocator) {
  await page.evaluate(() => {
    const host = window as unknown as {
      notify: (method: string, params: object) => void;
    };
    host.notify("ui/notifications/host-context-changed", { theme: "dark" });
  });
  await expect(ui.locator("html")).toHaveAttribute("data-theme", "dark");
}

for (const via of ["Chats", "source chat"]) {
  test(`interrupted search resumes through ${via} with the old page retired`, async ({
    page,
  }) => {
    const ui = await inbox(page);
    const displayed = await interrupt(ui, "Daniel", '[data-view="messages"]');
    if (via === "Chats")
      await ui.getByRole("button", { name: "Chats", exact: true }).click();
    else
      await ui
        .getByRole("button", {
          name: "Open source chat with Weekend in Lisbon",
        })
        .first()
        .click();
    await expect(ui.getByRole("searchbox")).toHaveValue("Daniel");
    await expect(ui.locator(".row-name")).toHaveText(["Daniel Chen"]);
    expect(displayed).toEqual({ rows: 0, count: "—", more: false });
    await expect(ui.locator("#count")).toHaveText("1");
    const requests = await calls(page, "list_contacts");
    expect(requests.map((c) => c.args.query)).toEqual(["Daniel"]);
    expect(requests[0].args).not.toHaveProperty("cursor");
  });
}

test("late pagination and an unfiltered host list cannot overwrite a search", async ({
  page,
}) => {
  const ui = await inbox(page, "?holdList=1");
  await ui.locator("#more-chats").click();
  await expect
    .poll(async () => (await calls(page, "list_contacts")).length)
    .toBe(1);
  await ui.getByRole("searchbox").fill("Alice");
  await expect(ui.locator(".row-name")).toHaveText(["Alice Laurent"]);
  await release(page, "list_contacts");
  await page.evaluate(() => {
    const host = window as unknown as {
      notify: (method: string, params: object) => void;
    };
    host.notify("ui/notifications/tool-result", {
      content: [],
      structuredContent: { contacts: [], nextCursor: 2, totalMatched: 77 },
    });
  });
  await barrier(page, ui);
  await expect(ui.locator(".row-name")).toHaveText(["Alice Laurent"]);
  await expect(ui.locator("#count")).toHaveText("1");
  await expect(ui.locator("#more-chats")).toBeHidden();
});

test("a filter takes over a pending search without fetching twice", async ({
  page,
}) => {
  const ui = await inbox(page);
  await page.clock.install();
  await interrupt(ui, "Lisbon", '[data-filter="group"]');
  await expect(ui.locator(".row-name")).toHaveText(["Weekend in Lisbon"]);
  await page.clock.fastForward(500);
  await barrier(page, ui);
  const requests = await calls(page, "list_contacts");
  expect(requests.map((c) => [c.args.query, c.args.contact_type])).toEqual([
    ["Lisbon", "group"],
  ]);
});

test("a failed lookup does not masquerade as no matches or leave a retry on the next query", async ({
  page,
}) => {
  const ui = await inbox(page, "?error=1");
  const search = ui.getByRole("searchbox");
  await search.fill("Daniel");
  await expect(ui.getByRole("alert")).toContainText(
    "Synthetic connection failure",
  );
  await expect(ui.locator("#chat-list")).not.toContainText(
    "No conversations match",
  );
  await search.fill("Nobody");
  await expect(ui.locator("#chat-list")).toContainText(
    "No conversations match",
  );
  await expect(ui.getByRole("alert")).toBeHidden();
  await ui.getByRole("button", { name: "Messages", exact: true }).click();
  await ui.getByRole("button", { name: "Chats", exact: true }).click();
  await expect(ui.locator("#count")).toHaveText("0");
  await barrier(page, ui);
  expect((await calls(page, "list_contacts")).map((c) => c.args.query)).toEqual(
    ["Daniel", "Nobody"],
  );
});

test("a request interrupted in flight resumes on the same filter and ignores a late error", async ({
  page,
}) => {
  const ui = await inbox(page, "?holdList=1");
  await interrupt(ui, "Weekend", '[data-filter="unread"]');
  await expect
    .poll(async () => (await calls(page, "list_contacts")).length)
    .toBe(1);
  await ui.getByRole("button", { name: "Messages", exact: true }).click();
  await ui.getByRole("button", { name: "Chats", exact: true }).click();
  await expect(ui.locator(".row-name")).toHaveText(["Weekend in Lisbon"]);
  await release(page, "list_contacts", true);
  await barrier(page, ui);
  await expect(ui.getByRole("alert")).toBeHidden();
  await expect(ui.locator("#chat-list")).toHaveAttribute("aria-busy", "false");
  expect(
    (await calls(page, "list_contacts")).map((c) => [
      c.args.query,
      c.args.unread_only,
    ]),
  ).toEqual([
    ["Weekend", true],
    ["Weekend", true],
  ]);
});
