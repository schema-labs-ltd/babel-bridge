import { expect, test } from "./fixture";

test("visitors can reach What's new from the home and setup pages", async ({
  page,
}) => {
  for (const path of ["/index.html", "/setup.html"]) {
    await page.goto(path);
    const link = page.getByRole("link", { name: "What’s new", exact: true });
    await expect(link).toBeVisible();
    // GitHub Pages serves this site below /babel-bridge/.
    await expect(link).toHaveAttribute("href", "whats-new.html");
    await link.press("Enter");
    await expect(
      page.getByRole("heading", { name: "What’s new", level: 1 }),
    ).toBeVisible();
    await expect(page.locator('nav a[aria-current="page"]')).toHaveText(
      "What’s new",
    );
  }
});

test("filters select the right notes and heading links survive a reload", async ({
  page,
}) => {
  await page.goto("/whats-new.html");
  const filters = page.getByRole("group", { name: "Filter updates" });
  const all = filters.getByRole("button", { name: "All updates" });
  await expect(all).toHaveAttribute("aria-pressed", "true");
  const notes = page.getByRole("article");
  const total = await notes.count();
  expect(total).toBeGreaterThan(1);
  for (const filter of await filters.getByRole("button").all()) {
    const platform = await filter.getAttribute("data-filter");
    if (platform === "all") continue;
    await filter.press("Space");
    await expect(page).toHaveURL("/whats-new.html?platform=" + platform);
    await expect(filter).toBeFocused();
    await expect(filters.locator('[aria-pressed="true"]')).toHaveCount(1);
    const matches = await page
      .locator(`article[data-platform~="${platform}"]`)
      .count();
    expect(matches).toBeGreaterThan(0);
    await expect(notes).toHaveCount(matches);
    await expect(
      page.locator("article:visible:not([data-platform~='" + platform + "'])"),
    ).toHaveCount(0);
    await expect(
      page.locator(".release:visible:not(:has(article:visible))"),
    ).toHaveCount(0);
    await expect(page.getByRole("status")).toContainText(String(matches));
  }
  await all.press("Enter");
  await expect(page).toHaveURL("/whats-new.html");
  await expect(notes).toHaveCount(total);
  const older = notes.last();
  const id = await older.getAttribute("id");
  await older.getByRole("heading").getByRole("link").click();
  await expect(page).toHaveURL(new RegExp("#" + id + "$"));
  await page.reload();
  await expect(older.getByRole("heading")).toBeInViewport();
  await expect(page.locator("article:target")).toHaveAttribute("id", id!);

  // A new fragment can refer to a note hidden by the current filter.
  const elsewhere = filters.getByRole("button", { name: "Apple apps" });
  await elsewhere.click();
  const hidden = page.locator("article[hidden]").first();
  const target = await hidden.getAttribute("id");
  await page.evaluate((id) => {
    location.hash = id;
  }, target!);
  await expect(all).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("article:target")).toHaveAttribute("id", target!);
  await expect(page.locator("article:target h3")).toBeInViewport();
  const current = page.locator('article a[aria-current="location"]');
  await expect(current).toHaveAttribute("href", "#" + target);
  await all.click();
  await expect(page).toHaveURL(new RegExp("#" + target + "$"));
  await elsewhere.click();
  await expect(page).toHaveURL("/whats-new.html?platform=apple");
  await all.click();
  await expect(current).toHaveCount(0);
});

test("bookmarks and browser history restore platform filters", async ({
  page,
}) => {
  const apple = page.getByRole("button", { name: "Apple apps" });
  const server = page.getByRole("button", { name: "Server", exact: true });
  await page.goto("/whats-new.html?platform=apple");
  await expect(apple).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#apple-alerts")).toBeVisible();
  await expect(page.locator("#typing")).toBeHidden();
  await server.press("Enter");
  await expect(page).toHaveURL("/whats-new.html?platform=server");
  await page.reload();
  await expect(server).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#apple-alerts")).toBeVisible();
  await expect(page.locator("#apple-updates-in-settings")).toBeHidden();
  await server.click();
  await page.goBack();
  await expect(apple).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#apple-updates-in-settings")).toBeVisible();
  await page.goForward();
  await expect(server).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#apple-updates-in-settings")).toBeHidden();
});

test("article links take priority over a conflicting filter", async ({
  page,
}) => {
  const all = page.getByRole("button", { name: "All updates" });
  await page.goto("/whats-new.html?platform=missing");
  await expect(all).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("article[hidden]")).toHaveCount(0);
  await page.goto("/whats-new.html?platform=apple#typing");
  await expect(page).toHaveURL("/whats-new.html#typing");
  await expect(all).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#typing h3")).toBeInViewport();
  await page.goto("/whats-new.html?platform=apple#apple-alerts");
  const current = page.locator('#apple-alerts a[aria-current="location"]');
  await expect(current).toBeInViewport();
  await page.getByRole("button", { name: "Server", exact: true }).click();
  await expect(page).toHaveURL("/whats-new.html?platform=server#apple-alerts");
  await expect(current).toBeVisible();
});

test("encoded links reveal the right note and bad escapes leave filters usable", async ({
  page,
}) => {
  await page.goto("/whats-new.html?platform=apple#%74yping");
  await expect(
    page.locator('#typing a[aria-current="location"]'),
  ).toBeInViewport();
  await expect(
    page.getByRole("button", { name: "All updates" }),
  ).toHaveAttribute("aria-pressed", "true");
  await page.goto("/whats-new.html?platform=apple#bad%2");
  await expect(page.locator("#typing")).toBeHidden();
  await page.getByRole("button", { name: "Web", exact: true }).click();
  await expect(page.locator("#typing")).toBeVisible();
});

test.describe("static update history", () => {
  test.use({ javaScriptEnabled: false });
  test("dates run newest first and every note has a permanent link without scripts", async ({
    page,
  }) => {
    await page.goto("/whats-new.html");
    await expect(
      page.getByRole("group", { name: "Filter updates" }),
    ).toHaveCount(0);
    const releases = await page.locator(".release").all();
    expect(releases.length).toBeGreaterThan(1);
    const platforms = await page
      .locator("button[data-filter]")
      .evaluateAll((buttons) =>
        buttons
          .map((button) => button.getAttribute("data-filter"))
          .filter((value) => value !== "all"),
      );
    let previous = Infinity;
    const ids = new Set<string>();
    for (const release of releases) {
      const day = await release.locator("time").getAttribute("datetime");
      expect(day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      const when = Date.parse(day!);
      expect(when).toBeLessThan(previous);
      previous = when;
      const entries = await release.getByRole("article").all();
      expect(entries.length).toBeGreaterThan(0);
      for (const note of entries) {
        const id = await note.getAttribute("id");
        expect(id).toMatch(/^[a-z][a-z0-9-]+$/);
        expect(ids.has(id!)).toBe(false);
        ids.add(id!);
        const tags = await note.getAttribute("data-platform");
        for (const tag of (tags ?? "").split(" ")) {
          expect(platforms).toContain(tag);
        }
        await expect(
          note.getByRole("heading").getByRole("link"),
        ).toHaveAttribute("href", "#" + id);
        await expect(note.locator("p").first()).toBeVisible();
        await expect(note.locator(".platform")).toBeVisible();
      }
    }
  });
});
