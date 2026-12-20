import { test as base, expect } from "@playwright/test";

export { expect, type Page } from "@playwright/test";

// Also guard assets that are requested only when a hidden tab opens.
export const test = base.extend({
  page: async ({ page, baseURL }, use) => {
    const origin = new URL(baseURL!).origin;
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    page.on("requestfailed", (request) =>
      errors.push("failed resource: " + new URL(request.url()).pathname),
    );
    page.on("response", (response) => {
      if (response.status() >= 400)
        errors.push(
          `HTTP ${response.status()} ${new URL(response.url()).pathname}`,
        );
    });
    await page.route("**/*", async (route) => {
      const target = new URL(route.request().url());
      if (target.origin !== origin) {
        errors.push("external asset: " + target.origin);
        await route.abort();
      } else await route.continue();
    });
    await use(page);
    expect(errors).toEqual([]);
  },
});
