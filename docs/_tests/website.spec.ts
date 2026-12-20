import { test, expect } from "./fixture";

// Crawl what the public pages link to. Keep URLs local, test each HTML page
// once per viewport and let lychee check static fragments, Markdown and URLs.
test("all linked pages load locally without broken resources or horizontal overflow", async ({
  page,
  baseURL,
  viewport,
}, testInfo) => {
  const origin = new URL(baseURL!).origin;
  const pages = new Set(["/index.html", "/setup.html"]);
  for (const path of pages) {
    await test.step(path, async () => {
      const response = await page.goto(path);
      expect(response?.status()).toBe(200);
      expect(response?.headers()["content-type"]).toMatch(/^text\/html/);
      await expect(
        page.getByRole("heading", { level: 1 }).first(),
      ).toBeVisible();
      const details = await page.evaluate(async () => {
        const fonts = await Promise.all(
          [
            '400 16px "IBM Plex Sans"',
            '700 16px "Space Grotesk"',
            '400 16px "IBM Plex Mono"',
            '500 16px "IBM Plex Mono"',
          ].map(async (spec) => (await document.fonts.load(spec)).length),
        );
        await Promise.all(
          Array.from(document.images, async (img) => {
            img.loading = "eager";
            await img.decode();
          }),
        );
        await document.fonts.ready;
        return {
          fonts,
          links: Array.from(document.links, (link) => link.href),
          width: document.documentElement.scrollWidth,
        };
      });
      expect(details.width).toBeLessThanOrEqual(viewport!.width);
      if (path === "/index.html" || path === "/setup.html")
        expect(details.fonts).toEqual([1, 1, 1, 1]);
      for (const href of details.links) {
        const target = new URL(href);
        if (
          target.origin === origin &&
          /(?:\/|\.html?)$/i.test(target.pathname)
        ) {
          pages.add(
            target.pathname.endsWith("/")
              ? target.pathname + "index.html"
              : target.pathname,
          );
        }
      }
      const capture = testInfo.outputPath(
        path.slice(1).replaceAll("/", "-") + ".png",
      );
      await page.screenshot({ path: capture, animations: "disabled" });
      await testInfo.attach(path.slice(1), {
        path: capture,
        contentType: "image/png",
      });
    });
  }
});
