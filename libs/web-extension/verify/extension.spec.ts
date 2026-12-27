import {
  test as base,
  expect,
  type FrameLocator,
  type Page,
} from "@playwright/test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { McpSession } from "../../../tools/verify/lib/mcp.mjs";

// The chats and feed journeys of tests/chats.spec.ts and tests/feed.spec.ts,
// against the resource and tools of a real server instead of mocks.

const LUCIA = "34600000001@s.whatsapp.net";
const HOST = "http://127.0.0.1:4180";
// The policy MCP Apps hosts apply to the resource, as tests/chats.spec.ts.
const CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'";

const mcp = new McpSession(
  process.env.VERIFY_MCP_URL ?? "",
  process.env.VERIFY_MCP_TOKEN ?? "",
);

type Fixtures = { ui: FrameLocator; readOnly: boolean };

// Every test fails on a page error or console.error in the host or the app.
const test = base.extend<Fixtures>({
  readOnly: [false, { option: true }],
  ui: async ({ page, readOnly }, use) => {
    const problems: string[] = [];
    page.on("pageerror", (error) => problems.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") problems.push(message.text());
    });
    page.on("response", (response) => {
      if (response.status() >= 400) problems.push(`HTTP ${response.status()}`);
    });
    const session = readOnly
      ? new McpSession(
          process.env.VERIFY_MCP_URL,
          process.env.VERIFY_MCP_READ_TOKEN,
        )
      : mcp;
    await session.initialize();
    await use(await open(page, session));
    expect(problems, "page errors or console errors").toEqual([]);
  },
});

async function open(page: Page, session: McpSession) {
  const app = await session.chatApp();
  const host = await readFile(path.join(import.meta.dirname, "host.html"));
  await page.route("**/*", async (route) => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin !== HOST) {
      await route.abort();
      throw new Error("unexpected external request from extension");
    }
    if (pathname === "/app.html") {
      await route.fulfill({
        contentType: "text/html",
        headers: { "Content-Security-Policy": CSP },
        body: app,
      });
    } else if (pathname === "/proxy") {
      const { name, arguments: args } = route.request().postDataJSON();
      try {
        await route.fulfill({ json: await session.callRaw(name, args) });
      } catch (error) {
        await route.fulfill({
          status: 502,
          json: { error: (error as Error).message },
        });
      }
    } else {
      if (pathname === "/")
        await route.fulfill({ contentType: "text/html", body: host });
      else await route.fulfill({ status: 404 });
    }
  });
  await page.goto(`${HOST}/`);
  return page.frameLocator("#app");
}

async function writes(page: Page) {
  const names: string[] = await page.evaluate(
    () => (window as Window & { calls: string[] }).calls,
  );
  return names.filter((name) =>
    [
      "send_message",
      "reply_to_message",
      "mark_conversation_read",
      "react_to_message",
      "translate_message",
    ].includes(name),
  );
}

test("the served app lists the fake chats and opens one", async ({ ui }) => {
  for (const name of ["Lucía", "Family"]) {
    await expect(
      ui.getByRole("button", { name: `Open chat with ${name}` }),
    ).toBeVisible();
  }
  await ui.getByRole("button", { name: "Open chat with Lucía" }).click();
  await expect(
    ui.getByText("¿Quedamos el sábado para cenar?", { exact: false }),
  ).toBeVisible();
});

test("a reviewed message is sent through the real tools and is read", async ({
  ui,
  page,
}) => {
  await ui.getByRole("button", { name: "Open chat with Lucía" }).click();
  const text = `verify ${randomUUID().slice(0, 8)}: desde la extensión`;
  await ui.getByRole("textbox", { name: "Write a message" }).fill(text);
  await ui.getByRole("button", { name: "Prepare message for review" }).click();
  await expect(ui.getByRole("dialog")).toBeVisible();
  await expect(ui.locator("#confirm-text")).toHaveText(text);
  expect(await writes(page)).toEqual([]);
  await ui.getByRole("button", { name: "Send message", exact: true }).click();
  await expect(ui.getByRole("dialog")).not.toBeVisible();
  await expect(
    ui.getByRole("textbox", { name: "Write a message" }),
  ).toHaveValue("");
  await expect
    .poll(
      async () => {
        const chat = await mcp.call("read_messages", {
          contact_id: LUCIA,
          limit: 20,
        });
        return chat.messages.find(
          (message: { text: string }) => message.text === text,
        )?.deliveryStatus;
      },
      { timeout: 20_000 },
    )
    .toBe("read");
  expect(await writes(page)).toEqual(["send_message"]);
});

test("the Messages feed shows stored messages and opens their chat", async ({
  ui,
  page,
}) => {
  await ui.getByRole("button", { name: "Messages", exact: true }).click();
  await expect(
    ui.getByRole("heading", { name: "Messages", exact: true }),
  ).toBeVisible();
  await expect(ui.locator(".feed-item").first()).toBeVisible();
  await ui
    .getByRole("button", { name: "Open source chat with Lucía" })
    .first()
    .click();
  await expect(ui.getByRole("heading", { name: "Lucía" })).toBeVisible();
  await expect(
    ui.getByText("¿Quedamos el sábado para cenar?", { exact: false }),
  ).toBeVisible();
  expect(await writes(page)).toEqual([]);
});

test("narrow chat navigation preserves drafts and cancelling review sends nothing", async ({
  page,
  ui,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const input = ui.getByRole("textbox", { name: "Write a message" });
  const back = ui.getByRole("button", { name: "Back to chats" });
  const lucia = ui.getByRole("button", { name: "Open chat with Lucía" });
  await lucia.click();
  await input.fill("Unsent draft");
  await back.click();
  await ui.getByRole("button", { name: "Open chat with Family" }).click();
  await expect(input).toHaveValue("");
  await back.click();
  await lucia.click();
  await expect(input).toHaveValue("Unsent draft");
  expect(
    await ui
      .locator("body")
      .evaluate((el) => el.scrollWidth > window.innerWidth),
  ).toBe(false);
  await ui.getByRole("button", { name: "Prepare message for review" }).click();
  await expect(ui.locator("#confirm-text")).toHaveText("Unsent draft");
  await ui.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(ui.getByRole("dialog")).toHaveCount(0);
  await expect(input).toHaveValue("Unsent draft");
  expect(await writes(page)).toEqual([]);
});

test.describe("read-only connection", () => {
  test.use({ readOnly: true });
  test("returning to Chats completes a search without writing to a conversation", async ({
    ui,
    page,
  }) => {
    await expect(
      ui.getByRole("button", { name: "Open chat with Lucía" }),
    ).toBeVisible();
    await ui.getByRole("searchbox").evaluate((input: HTMLInputElement) => {
      input.value = "Family";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      document
        .querySelector<HTMLButtonElement>('[data-view="messages"]')!
        .click();
    });
    await expect(ui.locator(".feed-item").first()).toBeVisible();
    await ui.getByRole("button", { name: "Chats", exact: true }).click();
    await expect(ui.getByRole("searchbox")).toHaveValue("Family");
    await expect(ui.locator(".row-name")).toHaveText(["Family"]);
    await expect(ui.locator("#count")).toHaveText("1");
    expect(await writes(page)).toEqual([]);
  });

  test("a chat can be read without offering send or reaction actions", async ({
    ui,
    page,
  }) => {
    await ui.getByRole("button", { name: "Open chat with Lucía" }).click();
    await expect(
      ui.getByText("Read-only connection", { exact: false }),
    ).toBeVisible();
    await expect(
      ui.getByRole("textbox", { name: "Write a message" }),
    ).toHaveCount(0);
    await expect(
      ui.getByRole("button", { name: "React with heart" }),
    ).toHaveCount(0);
    expect(await writes(page)).toEqual([]);
  });
});
