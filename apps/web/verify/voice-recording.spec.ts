import type { Page, WebSocketRoute } from "@playwright/test";
import { expect, openApp, openChat, test } from "./support.ts";

const contactId = "447700900003@s.whatsapp.net";
// A short, silent MP3 generated from ffmpeg's anullsrc.
const silence =
  "//MYxAAAAANIAAAAAExBTUUzLjEwMFVVVVVVVVVVVVVVVVVV//MYxBcAAANIAAAAAFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV//MYxC4AAANIAAAAAFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV//MYxEUAAANIAAAAAFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV//MYxFwAAANIAAAAAFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV";

// Playwright's macOS WebKit logs these internal control icon failures even for
// a bare <audio controls> with a valid MP3. Keep app and media errors fatal.
const nativeIcons =
  /^console\.error: Button failed to load, iconName = (?:invalid|pip|airplay)-placard, layoutTraits = \[MacOSLayoutTraits Inline\], src = blob:https?:\/\/(?:127\.0\.0\.1|localhost):\d+\/[\da-f-]+$/i;

test.beforeEach(({ browserName, guard }) => {
  if (browserName === "webkit") guard.allow(nativeIcons);
});

type Microphone = {
  grants: (() => void)[];
  starts: number[];
  stops: number[];
};

declare global {
  interface Window {
    syntheticMicrophone: Microphone;
  }
}

// Manual permission grants let an older request resolve at any point in a
// later recording. Neither getUserMedia nor MediaRecorder uses a real device.
async function microphone(page: Page) {
  await page.addInitScript(() => {
    const mic: Microphone = { grants: [], starts: [], stops: [] };
    window.syntheticMicrophone = mic;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia() {
          const id = mic.grants.length;
          return new Promise((resolve) => {
            mic.grants.push(() =>
              resolve({
                id,
                getTracks: () => [{ stop: () => mic.stops.push(id) }],
              }),
            );
          });
        },
      },
    });
    class Recorder {
      static isTypeSupported() {
        return true;
      }
      state = "inactive";
      mimeType = "audio/webm";
      ondataavailable?: (event: { data: Blob }) => void;
      onstop?: () => void;
      stream: { id: number };
      constructor(stream: { id: number }) {
        this.stream = stream;
      }
      start() {
        this.state = "recording";
        mic.starts.push(this.stream.id);
      }
      stop() {
        this.state = "inactive";
        queueMicrotask(() => {
          this.ondataavailable?.({
            data: new Blob(["test-" + this.stream.id]),
          });
          this.onstop?.();
        });
      }
    }
    Object.defineProperty(window, "MediaRecorder", {
      value: Recorder,
      configurable: true,
    });
  });

  const preparations: unknown[] = [];
  const sends: unknown[] = [];
  await page.route("**/api/contacts/*/settings", (route) =>
    route.fulfill({ json: { translationEnabled: false, replyOnly: false } }),
  );
  await page.route("**/api/voice/prepare", (route) => {
    preparations.push(route.request().postDataJSON());
    return route.fulfill({
      json: {
        id: "prepared-" + preparations.length,
        audioData: silence,
        isTranslated: false,
      },
    });
  });
  await page.route("**/api/voice/send", (route) => {
    sends.push(route.request().postDataJSON());
    return route.fulfill({ json: { success: true } });
  });
  await openApp(page);
  await openChat(page, contactId);
  const dialog = page.locator("dialog.voice-dialog");
  const action = (name: string) =>
    dialog.getByRole("button", { name, exact: true });
  const open = async () => {
    await page.locator("#voice-record-button").click();
    await expect(action("Start recording")).toBeVisible();
  };
  const grant = (id: number) =>
    page.evaluate((i) => window.syntheticMicrophone.grants[i](), id);
  const tracks = () =>
    page.evaluate(() => {
      const { grants, starts, stops } = window.syntheticMicrophone;
      return { requests: grants.length, starts, stops };
    });
  const take = async (id: number) => {
    await action("Start recording").click();
    await grant(id);
    await action("Stop and review").click();
  };
  return { dialog, action, open, grant, tracks, take, preparations, sends };
}

test("a late microphone grant cannot record behind a newer dialog", async ({
  page,
}) => {
  const mic = await microphone(page);
  await mic.open();
  await mic.action("Start recording").click();
  await expect(mic.action("Start recording")).toBeDisabled();
  await expect(mic.dialog.getByRole("status")).toContainText(
    "Waiting for microphone",
  );
  await mic.dialog.screenshot({
    path: test.info().outputPath("microphone-permission.png"),
  });
  await mic.action("Close").click();
  await mic.open();
  await mic.action("Start recording").click();
  await mic.grant(1);
  await expect(mic.action("Stop and review")).toBeVisible();
  await mic.grant(0);
  await expect
    .poll(mic.tracks)
    .toEqual({ requests: 2, starts: [1], stops: [0] });
  await expect(mic.action("Stop and review")).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(mic.dialog).toBeHidden();
  await expect
    .poll(mic.tracks)
    .toEqual({ requests: 2, starts: [1], stops: [0, 1] });
  expect(mic.preparations).toEqual([]);
  expect(mic.sends).toEqual([]);
});

test("closing during preparation retires its preview, including after reopening", async ({
  page,
}) => {
  const mic = await microphone(page);
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => (release = resolve));
  await page.route(
    "**/api/voice/prepare",
    async (route) => {
      await waiting;
      await route.fulfill({
        json: { id: "old", audioData: "b2xk", isTranslated: false },
      });
    },
    { times: 1 },
  );
  await mic.open();
  const preparing = page.waitForRequest("**/api/voice/prepare");
  await mic.take(0);
  await preparing;
  await mic.action("Close").click();
  await mic.open();
  release();
  await mic.take(1);
  await expect(mic.action("Send voice note")).toBeVisible();
  const player = mic.dialog.locator("audio");
  await expect(player).toHaveAttribute(
    "src",
    "data:audio/mpeg;base64," + silence,
  );
  await expect(player).toHaveJSProperty("controls", true);
  const first = await player.elementHandle();
  await mic.action("Record again").click();
  expect(await first!.getAttribute("src")).toBeNull();
  await expect(player).toHaveCount(0);
  await mic.take(2);
  await expect(player).toBeVisible();
  await mic.action("Close").click();
  await expect(player).toHaveCount(0);
  expect(await mic.tracks()).toEqual({
    requests: 3,
    starts: [0, 1, 2],
    stops: [0, 1, 2],
  });
  expect(mic.sends).toEqual([]);
});

test("the reviewed take sends once with the chosen quote and keeps the typed draft", async ({
  page,
}) => {
  const mic = await microphone(page);
  const draft = page.locator("#message-input");
  await draft.fill("Keep this draft");
  await page
    .locator(
      '.message[data-message-id="FAKE-S1"] [data-message-action="reply"]',
    )
    .press("Enter");
  const quote = page.locator("#reply-preview");
  await expect(quote).toContainText("Can you send me the address?");
  await mic.open();
  await mic.take(0);
  await expect(mic.action("Send voice note")).toBeVisible();
  expect(mic.preparations).toEqual([
    expect.objectContaining({
      contactId,
      mediaData: "dGVzdC0w",
      replyTo: "FAKE-S1",
      replyToText: "Can you send me the address?",
    }),
  ]);
  expect(mic.sends).toEqual([]);
  await mic.action("Send voice note").click();
  await expect(mic.dialog.getByRole("status")).toHaveText("Voice note sent");
  await expect(mic.action("Send voice note")).toHaveCount(0);
  await mic.action("Close").click();
  await expect(quote).toBeHidden();
  await expect(draft).toHaveValue("Keep this draft");
  expect(mic.sends).toEqual([{ preparationId: "prepared-1" }]);
});

test("reply-only changes stop an unquoted recording and leaving retires a pending grant", async ({
  page,
}) => {
  let socket!: WebSocketRoute;
  await page.routeWebSocket(
    (url) => url.pathname === "/ws",
    (ws) => {
      socket = ws;
      ws.connectToServer();
    },
  );
  const mic = await microphone(page);
  await mic.open();
  await mic.action("Start recording").click();
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await expect(mic.dialog).toBeHidden();
  await mic.grant(0);
  await expect
    .poll(mic.tracks)
    .toEqual({ requests: 1, starts: [], stops: [0] });
  await mic.open();
  await mic.action("Start recording").click();
  await mic.grant(1);
  await expect(mic.action("Stop and review")).toBeVisible();
  socket.send(
    JSON.stringify({
      type: "conversation_settings_updated",
      chat_id: contactId,
      settings: { replyOnly: true, translationEnabled: false },
    }),
  );
  await expect(mic.dialog).toBeHidden();
  await expect(page.locator("#voice-record-button")).toBeDisabled();
  expect(await mic.tracks()).toEqual({
    requests: 2,
    starts: [1],
    stops: [0, 1],
  });
  expect(mic.preparations).toEqual([]);
  expect(mic.sends).toEqual([]);
});

test("a late send receipt cannot clear a quote chosen after Back and reopening the same chat", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 760 });
  const mic = await microphone(page);
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/voice/send", async (route) => {
    await waiting;
    await route.fulfill({ json: { success: true } });
  });
  const reply = page.locator(
    '.message[data-message-id="FAKE-S1"] [data-message-action="reply"]',
  );
  await reply.press("Enter");
  await mic.open();
  await mic.take(0);
  const sending = page.waitForRequest("**/api/voice/send");
  await mic.action("Send voice note").click();
  await sending;
  await expect(mic.action("Close")).toBeDisabled();
  await page.goBack();
  await expect(mic.dialog).toBeHidden();
  await expect(page.locator("#chat-view")).toBeHidden();
  await openChat(page, contactId);
  await reply.press("Enter");
  await mic.open();
  const received = page.waitForResponse("**/api/voice/send");
  release();
  await (await received).finished();
  // The old continuation must not close the new dialog or clear this quote.
  await mic.action("Start recording").click();
  await mic.grant(1);
  await expect(mic.action("Stop and review")).toBeVisible();
  await mic.action("Close").click();
  await expect(page.locator("#reply-preview")).toBeVisible();
});

test("session expiry removes a private review before the password prompt", async ({
  page,
  guard,
  browserName,
}) => {
  const mic = await microphone(page);
  await mic.open();
  await mic.take(0);
  const player = await mic.dialog.locator("audio").elementHandle();
  guard.allow(
    ...(browserName === "webkit" ? [nativeIcons] : []),
    /^HTTP 401 POST \/api\/voice\/send$/,
    /status of 401/,
  );
  await page.route("**/api/voice/send", (route) =>
    route.fulfill({ status: 401, json: { error: "Session expired" } }),
  );
  await mic.action("Send voice note").click();
  await expect(page.locator("#password-overlay")).toBeVisible();
  await expect(mic.dialog).toBeHidden();
  await expect(mic.dialog.locator("audio")).toHaveCount(0);
  expect(await player!.getAttribute("src")).toBeNull();
});
