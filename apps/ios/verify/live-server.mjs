// ios:verify-live runs the same release binaries and fake providers as the
// container check, on a macOS runner without Docker. The one-shot restart
// endpoint belongs to the test runner, never the app or the Rust server.
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client, until } from "../../../tools/verify/lib/client.mjs";
import { connectedJourney, FAKE } from "../../../tools/verify/lib/journeys.mjs";
import {
  loadFixture,
  statusShapeProblems,
} from "../../../tools/verify/lib/shape.mjs";

const host = "127.0.0.1";
const root = new URL("../../../", import.meta.url);
const lucia = encodeURIComponent(FAKE.lucia);

async function listen(server) {
  server.listen(0, host);
  await once(server, "listening");
  return server.address().port;
}

async function assertMessages(client, afterRestart) {
  // GET messages can enqueue automatic translation. The first snapshot
  // must already have the result the UI displayed, before any polling.
  const path = `/api/messages/${lucia}`;
  const first = await client.json("GET", path);
  const source = first.json.messages.find((m) => m.id === FAKE.translatable.id);
  const translated = `[Spanish → English] ${FAKE.translatable.text}`;
  if (!source?.isTranslated || source.translatedText !== translated) {
    throw new Error("expected a saved translation before checking receipts");
  }
  // Check storage as well as the visible UI. A cached bubble, an old Read
  // label or a second send on reconnect must not satisfy the journey.
  await until("read receipts", 15_000, async () => {
    const { json } = await client.json("GET", path);
    for (const text of ["Before restart", "After restart"]) {
      const matches = json.messages.filter(
        (m) => m.isFromMe && m.originalText === text,
      );
      if (text === "After restart" && !afterRestart)
        return matches.length === 0;
      if (matches.length !== 1 || matches[0].deliveryStatus !== "read")
        return false;
    }
    return true;
  });
}

export async function withLiveServer(release, runSuite, log) {
  const password = randomBytes(12).toString("hex");
  const reservation = createServer();
  const port = await listen(reservation);
  await new Promise((done) => reservation.close(done));
  const url = `http://${host}:${port}`;
  const home = await mkdtemp(join(tmpdir(), "babel-live-"));
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    WA_WEB: "true",
    WA_HOST: host,
    WA_PORT: String(port),
    WA_PASSWORD: password,
    WA_DATA_DIR: join(home, "data"),
    WA_BRIDGE_PATH: join(release, "wa-bridge"),
    WA_FAKE_BRIDGE: "true",
    WA_FAKE_AI: "true",
  };
  let child, exited, client;
  async function start() {
    child = spawn(join(release, "whatsapp-translator"), [], {
      cwd: fileURLToPath(root), // The server uses ./apps/web/public.
      env,
      stdio: "ignore",
    });
    exited = once(child, "exit").then(
      ([code]) => code,
      () => -1,
    );
    client = new Client(url);
    await Promise.race([
      until("native health endpoint", 20_000, async () => {
        if (child?.exitCode != null || !child?.pid) return true;
        const { json } = await client.json("GET", "/api/health");
        return json.ok === true && json.service === "whatsapp-translator";
      }),
      exited.then(() => {
        throw new Error("native server exited at startup");
      }),
    ]);
    if (
      child.exitCode !== null ||
      !child.pid ||
      (await client.request("GET", "/api/status")).status !== 401
    ) {
      throw new Error("expected a running, password-protected server");
    }
    await client.signIn(password);
    await connectedJourney(client, () => {});
    const { json } = await client.json("GET", "/api/status");
    if (statusShapeProblems(loadFixture(root, "status"), json).length) {
      throw new Error("/api/status does not match the API fixture");
    }
    log(
      "Authenticated native server, status fixture and three fake chats verified",
    );
  }

  async function stop(requireClean = true) {
    if (!child) return;
    const requested = child.kill("SIGTERM");
    const deadline = setTimeout(() => child.kill("SIGKILL"), 15_000);
    const code = await exited;
    clearTimeout(deadline);
    child = undefined;
    if (requireClean && (!requested || code !== 0))
      throw new Error("native server did not stop cleanly");
  }

  let restart;
  const control = createServer((req, res) => {
    if (
      req.method !== "POST" ||
      req.url !== "/restart" ||
      req.headers.authorization !== `Bearer ${password}` ||
      restart
    ) {
      res.writeHead(403).end();
      return;
    }
    restart = (async () => {
      await assertMessages(client, false);
      log("Verified the app's first send, read receipt and translation");
      await stop();
      await start();
      await assertMessages(client, false);
      log("A new server process recovered the same messages and translation");
      // An independent session sends a marker. A cached conversation or
      // reauthenticating only when the next button is tapped cannot pass.
      await client.json("POST", "/api/send", {
        body: { contactId: FAKE.lucia, text: "Server online" },
        headers: { "idempotency-key": randomUUID() },
      });
    })();
    restart.then(
      () => res.writeHead(204).end(),
      () => res.writeHead(500).end(),
    );
  });

  let complete = false;
  try {
    await start();
    const controlPort = await listen(control);
    await runSuite({
      TEST_RUNNER_LIVE_URL: url,
      TEST_RUNNER_LIVE_PASSWORD: password,
      TEST_RUNNER_LIVE_RESTART: `http://${host}:${controlPort}/restart`,
    });
    if (!restart) throw new Error("UI test did not restart the server");
    await restart;
    await assertMessages(client, true);
    log("Verified both UI sends and their read receipts, with no duplicates");
    complete = true;
  } finally {
    control.close();
    control.closeAllConnections();
    await restart?.catch(() => {});
    try {
      await stop(complete);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }
}
