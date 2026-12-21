import { expect, FAKE, openApp, openChat, test } from "./support.ts";

const photo = (id: string) =>
  "data:image/svg+xml," +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><title>${id}</title><rect width="8" height="8" fill="#169"/></svg>`,
  );

test("contact photos follow the visible inbox and the selected chat", async ({
  page,
  baseURL,
  guard,
}) => {
  const origin = new URL(baseURL!).origin;
  const contacts = Array.from({ length: 100 }, (_, i) => ({
    id:
      i === 99
        ? FAKE.lucia
        : "sample-" + i + (i % 4 ? "@s.whatsapp.net" : "@g.us"),
    name: "Sample " + i,
    type: i % 4 ? "individual" : "group",
    lastMessageTime: 1797710400000 - i * 60000,
    unreadCount: 0,
    pinnedAt: i === 0 ? 0 : null,
  }));
  const calls: string[] = [];
  const selected = FAKE.lucia;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(
    (url) => url.origin === origin && url.pathname === "/api/contacts",
    (route) => route.fulfill({ json: contacts }),
  );
  await page.route(
    (url) => url.origin === origin && url.pathname.startsWith("/api/avatar/"),
    async (route) => {
      const id = decodeURIComponent(
        new URL(route.request().url()).pathname.slice("/api/avatar/".length),
      );
      calls.push(id);
      if (id === selected) await held;
      await route.fulfill({ json: { url: photo(id) } });
    },
  );
  await page.addInitScript((id) => {
    localStorage.setItem(
      "wa_contact_metadata",
      JSON.stringify({ [id]: { alias: "Workshop" } }),
    );
  }, contacts[0].id);
  await openApp(page);
  const rows = page.locator("#contacts-list .contact-item");
  const search = page.locator("#inbox-search-input");
  const verifyPhotos = async () => {
    await expect
      .poll(async () => {
        const visible = await rows.evaluateAll((all) => {
          const list = document
            .getElementById("contacts-list")!
            .getBoundingClientRect();
          return all
            .filter((row) => {
              const box = row.getBoundingClientRect();
              return box.bottom > list.top && box.top < list.bottom;
            })
            .map((row) => {
              const image = row.querySelector(
                ".avatar img",
              ) as HTMLImageElement | null;
              return {
                id: row.getAttribute("data-contact-id")!,
                src: image?.naturalWidth ? image.getAttribute("src") : null,
                group: !!row.querySelector(".group-indicator"),
              };
            });
        });
        return (
          visible.length > 0 &&
          visible.every(
            ({ id, src, group }) =>
              src === photo(id) && group === id.endsWith("@g.us"),
          )
        );
      })
      .toBe(true);
  };

  await expect(rows).toHaveCount(100);
  await verifyPhotos();
  await expect(rows.first().locator(".pin-button")).toHaveClass(/pinned/);
  await rows.nth(74).scrollIntoViewIfNeeded();
  await expect(rows.nth(74)).toBeInViewport();
  await verifyPhotos();
  const viewport = page.viewportSize()!;
  await page.setViewportSize({ ...viewport, height: viewport.height + 150 });
  await verifyPhotos();
  expect(calls.length).toBeLessThan(40);

  await search.fill("Sample 88");
  await expect(rows).toHaveCount(1);
  await verifyPhotos();
  await search.fill("absent");
  await expect(rows).toHaveCount(0);
  await search.clear();
  await page.locator('[data-inbox-filter="groupsOnly"]').click();
  await expect(rows).toHaveCount(25);
  await verifyPhotos();
  await page.locator("[data-inbox-all]").click();
  await expect(rows).toHaveCount(100);

  const group = rows.first();
  await expect(group.locator(".contact-name")).toHaveText("Workshop");
  await group.locator(".avatar img").dispatchEvent("error");
  await expect(group.locator(".avatar")).toHaveText("W");
  await expect(group.locator(".group-indicator")).toHaveCount(1);
  await expect(group.locator(".pin-button")).toHaveClass(/pinned/);
  await page.locator("[data-inbox-all]").click();
  await expect(group.locator(".avatar")).toHaveText("W");

  try {
    await search.fill("Sample 99");
    await expect.poll(() => calls.includes(selected)).toBe(true);
    await search.fill("Sample 80");
    await expect(rows).toHaveCount(1);
    await verifyPhotos();
    await search.fill("Sample 99");
    await openChat(page, selected);
    await expect(page.locator(".chat-header .avatar")).toHaveText("S");
  } finally {
    release();
  }
  await expect(page.locator(".chat-header .avatar img")).toHaveAttribute(
    "src",
    photo(selected),
  );
  await guard.waitForApiIdle();
  expect(new Set(calls).size).toBe(calls.length);
  expect(calls.length).toBeLessThan(60);
});
