import {
  test as base,
  expect,
  type Page,
  type Request,
} from "@playwright/test";

import { setTimeout as delay } from "node:timers/promises";
import { isSignIn, signInSchedule } from "./sign-in-schedule.ts";
import { errorGuard } from "./error-guard.ts";

export { expect };

const signIns = signInSchedule();

// The canned chats apps/wa-bridge/fake.go serves.
export const FAKE = {
  lucia: "34600000001@s.whatsapp.net",
  chatNames: ["Lucía", "Family", "Sam"],
  translatable: "FAKE-L3",
};

export const PASSWORD = process.env.VERIFY_WEB_PASSWORD ?? "";

type Guard = {
  // Set the expected errors for the current action. Calling without patterns resets them.
  allow: (...patterns: RegExp[]) => void;
  waitForApiIdle: () => Promise<void>;
};

// Every test fails on an uncaught page error, a console.error, or a 4xx or 5xx
// response from the app's own server, unless the test expects it.
export const test = base.extend<{ guard: Guard }>({
  guard: [
    async ({ page, baseURL }, use) => {
      const { problems, report, allow } = errorGuard();
      const origin = new URL(baseURL ?? "").origin;
      // The app defers usage and avatar requests until after it paints.
      // Drain them before intentionally taking the server down so a slow
      // response cannot be confused with a failure to recover the session.
      const pending = new Set<Request>();
      let lastApiRequest = Date.now();
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.origin === origin && url.pathname.startsWith("/api/")) {
          pending.add(request);
          lastApiRequest = Date.now();
        }
      });
      const complete = (request: Request) => {
        if (pending.delete(request)) lastApiRequest = Date.now();
      };
      page.on("requestfinished", complete);
      page.on("requestfailed", complete);
      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (/^https?:$/.test(url.protocol) && url.origin !== origin) {
          problems.push("unexpected external browser request");
          await route.abort();
        } else await route.continue();
      });
      // Uncaught application errors are never expected, even during a restart.
      page.on("pageerror", (error) =>
        problems.push(`page error: ${error.message}`),
      );
      page.on("console", (message) => {
        if (message.type() === "error") {
          report(`console.error: ${message.text()}`);
        }
      });
      page.on("response", (response) => {
        if (isSignIn(response, origin)) signIns.record();
        const url = new URL(response.url());
        if (url.origin === origin && response.status() >= 400) {
          const method = response.request().method();
          report(`HTTP ${response.status()} ${method} ${url.pathname}`);
        }
      });
      await use({
        waitForApiIdle: async () => {
          await expect
            .poll(
              () => pending.size === 0 && Date.now() - lastApiRequest >= 500,
              {
                message: "API requests should settle before a restart",
              },
            )
            .toBe(true);
        },
        allow,
      });
      expect(problems, "unexpected page, console or HTTP errors").toEqual([]);
    },
    { auto: true },
  ],
});

export async function signIn(page: Page, password = PASSWORD) {
  await expect(page.locator("#password-overlay")).toBeVisible();
  await page.locator("#password-input").fill(password);
  await signIns.waitForTurn(async (ms) => {
    test.setTimeout(test.info().timeout + ms);
    await delay(ms);
  });
  const origin = new URL(page.url()).origin;
  await Promise.all([
    page.waitForResponse((response) => isSignIn(response, origin)),
    page.locator("#password-submit").click(),
  ]);
}

export async function openApp(page: Page) {
  await page.goto("/");
  await signIn(page);
  await expect(page.locator("#main-container")).toBeVisible();
}

export async function openChat(page: Page, contactId: string) {
  await page.locator(`.contact-item[data-contact-id="${contactId}"]`).click();
  await expect(page.locator("#chat-view")).toBeVisible();
  await expect(page.locator("#messages-list .message").first()).toBeVisible();
}

// Whether the message list is scrolled to its newest message.
export async function atLatest(page: Page) {
  return page.locator("#messages-list").evaluate((list) => {
    return list.scrollTop + list.clientHeight >= list.scrollHeight - 4;
  });
}

// A stored message's delivery status, read with the browser's own session so
// the test never handles the token.
export async function storedStatus(page: Page, contactId: string, id: string) {
  return page.evaluate(
    async ({ contactId, id }) => {
      const token = localStorage.getItem("wa_auth_token");
      const response = await fetch(
        `/api/messages/${encodeURIComponent(contactId)}`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      const body = await response.json();
      return body.messages.find((message: { id: string }) => message.id === id)
        ?.deliveryStatus;
    },
    { contactId, id },
  );
}
