import { expect, test, type Page } from "./fixture";

async function copied(page: Page, target: string) {
  const button = page.locator(`[data-copy-target="${target}-command"]`);
  await button.click();
  await expect(button).toHaveText("Copied");
  const clipboard = await page.evaluate(() => navigator.clipboard.readText());
  expect(clipboard).toBe(
    (await page.locator(`#${target}-command`).innerText()).trim(),
  );
  return clipboard;
}

async function selected(page: Page, name: string) {
  const tab = page.getByRole("tab", { name, selected: true });
  await expect(tab).toBeFocused();
  await expect(tab).toHaveAttribute("tabindex", "0");
  await expect(page.locator('[role="tab"][tabindex="-1"]')).toHaveCount(2);
  await expect(page.getByRole("tabpanel")).toHaveCount(1);
  await expect(page.getByRole("tabpanel", { name })).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
}

test("setup tabs wrap with the keyboard and select the matching panel", async ({
  page,
}) => {
  await page.goto("/setup.html");
  const first = page.getByRole("tab", { name: "Local" });
  await first.focus();
  await selected(page, "Local");
  for (const [key, name] of [
    ["ArrowLeft", "Docker"],
    ["ArrowRight", "Local"],
    ["ArrowRight", "AWS"],
    ["End", "Docker"],
    ["Home", "Local"],
  ]) {
    await page.keyboard.press(key);
    await selected(page, name);
    await expect(page.getByRole("tab", { name })).toHaveCSS(
      "outline-style",
      "solid",
    );
  }
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("button", { name: "Copy local setup command" }),
  ).toBeFocused();
});

test("copy uses the selected deployment and current workspace commands", async ({
  page,
  context,
  baseURL,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: baseURL,
  });
  await page.goto("/index.html");
  const quick = await copied(page, "quickstart");
  expect(quick).toContain(
    "git clone https://github.com/schema-labs-ltd/babel-bridge.git &&\ncd babel-bridge &&\n",
  );

  await page.goto("/setup.html");
  const local = await copied(page, "local");
  expect(quick.endsWith(local)).toBe(true);
  expect(local).toContain("WA_WEB=true WA_HOST=127.0.0.1");
  expect(local).toContain("WA_ALLOW_LOCAL_NO_AUTH=true cargo run --release");
  expect(local).not.toContain("your_key_here");

  await page.getByRole("tab", { name: "Docker" }).click();
  const docker = await copied(page, "docker");
  expect(docker).toContain("--init");
  expect(docker).toContain("-p 127.0.0.1:3000:3000");
  expect(docker).toMatch(/-e WA_PASSWORD\s/);
  expect(docker).not.toMatch(
    /WA_PASSWORD=|WA_ALLOW_LOCAL_NO_AUTH|your_key_here/,
  );

  await page.getByRole("tab", { name: "AWS" }).click();
  const aws = await copied(page, "aws");
  expect(aws).toContain("terraform -chdir=apps/aws/bootstrap init");
  expect(aws).toContain("Terraform workflow");
  expect(aws).toContain("/babel-bridge/production/env/");
  expect(aws).not.toMatch(/put-parameter|--value/);

  const stories = await copied(page, "storybook");
  expect(stories).toBe(
    "npm ci &&\nnpx nx run web:storybook --host 127.0.0.1 --port 6006",
  );
});

test("a blocked clipboard offers manual selection and restores the button", async ({
  page,
}) => {
  await page.addInitScript(() =>
    Object.defineProperty(navigator, "clipboard", { value: undefined }),
  );
  await page.goto("/setup.html");
  const button = page.locator('[data-copy-target="local-command"]');
  await button.click();
  await expect(button).toHaveText("Select manually");
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(
    await page.locator("#local-command").innerText(),
  );
  await expect(button).toHaveText("Copy");
  await expect(button).toHaveAccessibleName("Copy local setup command");
});
