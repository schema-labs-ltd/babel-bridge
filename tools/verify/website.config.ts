import { defineConfig } from "@playwright/test";

const port = Number(process.env.VERIFY_WEBSITE_PORT);
if (!Number.isInteger(port) || port < 1 || port > 65535)
  throw new Error("run through website:verify");
const baseURL = `http://127.0.0.1:${port}`;
export default defineConfig({
  testDir: "../../docs/_tests",
  outputDir: process.env.VERIFY_WEBSITE_OUTPUT,
  // The copy checks use the browser clipboard.
  workers: 1,
  retries: 0,
  timeout: 45_000,
  reporter: "list",
  use: {
    baseURL,
    browserName: "chromium",
    launchOptions: { executablePath: process.env.CHROMIUM_PATH },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    serviceWorkers: "block",
  },
  projects: [
    { name: "desktop", use: { viewport: { width: 1440, height: 960 } } },
    {
      name: "phone",
      use: {
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
      },
    },
  ],
  webServer: {
    command: `python3 -m http.server ${port} --bind 127.0.0.1 --directory docs`,
    cwd: process.cwd(),
    url: baseURL + "/index.html",
    reuseExistingServer: false,
    stderr: "ignore",
    timeout: 15_000,
  },
});
