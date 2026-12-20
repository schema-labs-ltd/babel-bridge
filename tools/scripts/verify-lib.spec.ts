import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkLogs,
  redactEvidence,
  redactText,
  tokensIn,
  withPlaywrightEvidence,
} from "../verify/lib/evidence.mjs";
import { eventProblems, OPTIONAL_KEYS } from "../verify/lib/bridge-events.mjs";
import { Client, redactor } from "../verify/lib/client.mjs";
import {
  FAKE,
  checkAsset,
  persistedJourney,
  publicSurface,
  referencedAssets,
  shapesJourney,
} from "../verify/lib/journeys.mjs";
import { shapeProblems } from "../verify/lib/shape.mjs";

// Unit tests for the helpers tools/verify uses to judge a live server.

test("a broken health endpoint names the failing step and hides the body", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ error: "private-details" }, { status: 500 }),
  );
  const log = [];
  await assert.rejects(
    publicSurface(new Client("http://localhost"), (line) => log.push(line)),
    /health is ok: GET \/api\/health returned 500/,
  );
  assert.match(log.join("\n"), /✗ health is ok/);
  assert.doesNotMatch(log.join("\n"), /private-details/);
});

test("status keeps every field across connected and linking states", async () => {
  const client = new Client("http://localhost");
  const connected = {
    connected: true,
    connection_state: "connected",
    name: "Test",
    phone: "fake",
    qr: null,
  };
  const linking = {
    connected: false,
    connection_state: "linking_required",
    name: null,
    phone: null,
    qr: "sample",
  };
  client.seen.set("status", [connected, linking]);
  await shapesJourney(client, () => {});
  for (const status of [connected, linking]) {
    for (const [field, value] of Object.entries(status)) {
      const renamed: Record<string, unknown> = { ...status, other: value };
      delete renamed[field];
      client.seen.set("status", [renamed]);
      await assert.rejects(
        shapesJourney(client, () => {}),
        new RegExp(`status.json .*\\.${field}: missing`),
      );
    }
  }
  for (const field of Object.keys(connected)) {
    const value = ["connected", "connection_state"].includes(field) ? null : 1;
    client.seen.set("status", [{ ...connected, [field]: value }]);
    await assert.rejects(
      shapesJourney(client, () => {}),
      new RegExp(`status.json .*\\.${field}: expected`),
    );
  }
});

test("an upgrade that loses the earlier sent message fails verification", async () => {
  const client = {
    json: async () => ({ json: { messages: [{ id: "other" }] } }),
  };
  await assert.rejects(
    persistedJourney(client, () => {}, { messageId: "before" }),
    /message before is gone/,
  );
});

test("accepts live JSON with the fixture's keys and types", () => {
  const fixture = { ok: true, service: "x", nested: { n: 1 }, maybe: null };
  assert.deepEqual(
    shapeProblems(fixture, {
      ok: false,
      service: "y",
      nested: { n: 2 },
      extra: 1,
    }),
    [],
  );
  assert.deepEqual(shapeProblems({ a: "x" }, { a: null }), []);
});

test("reports a renamed or retyped field", () => {
  assert.deepEqual(shapeProblems({ connected: true }, { isConnected: true }), [
    "$.connected: missing",
  ]);
  assert.deepEqual(shapeProblems({ n: 1 }, { n: "1" }), [
    "$.n: expected number, got string",
  ]);
  assert.deepEqual(shapeProblems({ messages: [] }, { messages: null }), [
    "$.messages: expected array, got null",
  ]);
  assert.deepEqual(shapeProblems([{ a: 1 }], {}), [
    "$: expected array, got object",
  ]);
});

test("lets a message's content leave out fields", () => {
  const fixture = { content: { type: "text", receipt_sender_jid: "a" } };
  assert.deepEqual(shapeProblems(fixture, { content: { type: "text" } }), []);
  assert.deepEqual(shapeProblems(fixture, { content: { type: 1 } }), [
    "$.content.type: expected string, got number",
  ]);
});

test("matches each array item against any fixture item", () => {
  const fixture = [
    { type: "a", a: 1 },
    { type: "b", b: "x" },
  ];
  assert.deepEqual(shapeProblems(fixture, [{ type: "b", b: "y" }]), []);
  assert.deepEqual(shapeProblems(fixture, [{ type: "c" }]), [
    "$[0].type: missing or unknown",
  ]);
});

test("a live receipt cannot satisfy the heartbeat fixture", () => {
  const events = [{ type: "heartbeat" }, { type: "receipt", status: "read" }];
  assert.deepEqual(shapeProblems(events, [{ type: "receipt" }]), [
    "$[0].status: missing",
  ]);
  assert.deepEqual(shapeProblems(events, [{ type: "heartbeat" }]), []);
  assert.deepEqual(
    shapeProblems(events, [{ type: "receipt", status: "sent" }]),
    [],
  );
});

test("lists the local assets index.html references", () => {
  const html = `<link rel="manifest" href="manifest.json">
    <link href="https://fonts.example/x.css" rel="stylesheet">
    <script src="./app.js?v=2"></script><a href="#top"></a>
    <img src="data:image/png;base64,AA"><script src="/app/feed.js"></script>`;
  assert.deepEqual(referencedAssets(html), [
    "/app.js",
    "/app/feed.js",
    "/manifest.json",
  ]);
});

test("rejects empty scripts and HTML fallbacks even on HTTP 200", () => {
  const response = (text, type) => ({
    status: 200,
    headers: new Headers({ "content-type": type }),
    text,
  });
  checkAsset("/a.js", response("run()", "text/javascript; charset=utf-8"));
  assert.throws(
    () => checkAsset("/a.js", response("", "text/javascript")),
    /empty/,
  );
  assert.throws(
    () => checkAsset("/a.css", response("<html>", "text/html")),
    /content type/,
  );
});

test("redacts rejected sign-in credentials and unexpected tokens", async (t) => {
  const secrets = new Set();
  const client = new Client("http://localhost", secrets);
  t.mock.method(globalThis, "fetch", async () =>
    Response.json(
      { success: false, token: "unexpected-token" },
      { status: 401 },
    ),
  );
  await assert.rejects(client.signIn("rejected-password"), /401/);
  assert.equal(client.token, null);
  assert.equal(
    redactor(() => secrets)("rejected-password unexpected-token"),
    "[verify-secret] [verify-secret]",
  );
});

test("redacts every secret from logged text", () => {
  const secrets = ["s3cret-password", "token-123456"];
  const redact = redactor(() => [...secrets, "", "short"]);
  assert.equal(
    redact("pw=s3cret-password t=token-123456 short"),
    "pw=[verify-secret] t=[verify-secret] [verify-secret]",
  );
});

test("checks a bridge event against every fixture of its type", () => {
  const fixtures = [
    { type: "send_result", request_id: 1, success: true, message_id: "a" },
    { type: "send_result", request_id: 2, success: false, error: "x" },
  ];
  const ok = {
    type: "send_result",
    request_id: 3,
    success: true,
    message_id: "b",
  };
  assert.deepEqual(eventProblems(fixtures, ok), []);
  assert.deepEqual(
    eventProblems(fixtures, { type: "send_result", success: true }),
    ["send_result.request_id: missing"],
  );
  // A wrong type fails even though another fixture lacks the key.
  assert.deepEqual(eventProblems(fixtures, { ...ok, message_id: 42 }), [
    "send_result.message_id: expected string, got number",
  ]);
  assert.deepEqual(eventProblems(fixtures, { ...ok, surprise: 1 }), [
    "send_result: unexpected field",
  ]);
  assert.deepEqual(eventProblems(fixtures, { type: "nope" }), [
    "unknown event type",
  ]);
});

test("each optional bridge key is omitempty in the Go source", () => {
  const source = readdirSync("apps/wa-bridge")
    .filter((name) => name.endsWith(".go") && !name.endsWith("_test.go"))
    .map((name) => readFileSync(`apps/wa-bridge/${name}`, "utf8"))
    .join("\n");
  for (const [type, keys] of Object.entries(OPTIONAL_KEYS)) {
    for (const key of keys) {
      assert.match(
        source,
        new RegExp(`json:"${key},omitempty"`),
        `${type}.${key}`,
      );
    }
  }
});

test("finds and redacts session tokens in recorded requests", () => {
  const token = "AbCdEfGhIjKlMnOpQrStUv_-12";
  const text = `Authorization: Bearer ${token} /ws?token=${token} {"token":"${token}"}`;
  assert.deepEqual(tokensIn(text), [token, token, token]);
  assert.equal(
    redactText(text, []),
    'Authorization: Bearer [verify-secret] /ws?token=[verify-secret] {"token":"[verify-secret]"}',
  );
  assert.equal(redactText("pw hunter22", ["hunter22"]), "pw [verify-secret]");
});

test("container log check accepts only the known lines it is given", () => {
  const known = "ERROR Failed to write command to bridge: Broken pipe";
  assert.throws(() => checkLogs(`INFO ok\n${known}`), /an ERROR line/);
  checkLogs(`INFO ok\n${known}`, { allow: [/Broken pipe/] });
  assert.throws(
    () => checkLogs(`${known}\nERROR other`, { allow: [/Broken pipe/] }),
    /an ERROR line/,
  );
});

test("evidence redaction reaches inside trace zips", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "verify-spec-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const token = "ZyXwVuTsRqPoNmLkJiHg_9876";
  const inside = join(dir, "unpacked");
  mkdirSync(inside);
  writeFileSync(join(inside, "0-trace.network"), `{"token":"${token}"}`);
  writeFileSync(join(inside, "test.trace"), `fill hunter22 then ${token}`);
  execFileSync("zip", ["-q", "-r", join(dir, "trace.zip"), "."], {
    cwd: inside,
  });
  rmSync(inside, { recursive: true });
  writeFileSync(join(dir, "steps.log"), `typed hunter22, then ${token}`);
  assert.deepEqual(await redactEvidence(dir, ["hunter22"]), []);
  const zipped = execFileSync("unzip", ["-p", join(dir, "trace.zip")], {
    encoding: "utf8",
  });
  assert.ok(!zipped.includes(token) && !zipped.includes("hunter22"));
  assert.match(zipped, /\[verify-secret\]/);
  assert.equal(
    readFileSync(join(dir, "steps.log"), "utf8"),
    "typed [verify-secret], then [verify-secret]",
  );
});

test("expected shutdown lines cannot hide sensitive output", () => {
  const token = "session-token-123456789";
  const escaped = JSON.stringify(JSON.stringify({ refresh_token: token }));
  assert.deepEqual(tokensIn(escaped), [token]);
  for (const secret of [...FAKE.phones, FAKE.family.split("@")[0], token]) {
    const text = `Broken pipe ${secret === token ? escaped : secret}`;
    assert.throws(
      () => checkLogs(text, { allow: [/Broken pipe/] }),
      (error: Error) => {
        assert.match(error.message, /password, token or chat identifier/);
        return !error.message.includes(secret);
      },
    );
    assert.ok(!redactText(text, []).includes(secret));
  }
});

test("a failed browser journey publishes only cleaned artefacts", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "verify-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dest = join(root, "upload");
  await assert.rejects(
    withPlaywrightEvidence(dest, ["private-password"], async (scratch) => {
      writeFileSync(join(scratch, "report.txt"), "private-password");
      assert.equal(existsSync(dest), false);
      throw new Error("synthetic failure");
    }),
    /synthetic failure/,
  );
  assert.equal(
    readFileSync(join(dest, "report.txt"), "utf8"),
    "[verify-secret]",
  );
});

test("binary data containing a secret cannot be published", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "verify-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dest = join(root, "upload");
  await assert.rejects(
    withPlaywrightEvidence(dest, ["private-password"], async (scratch) => {
      writeFileSync(
        join(scratch, "attachment.bin"),
        Buffer.from("\0private-password"),
      );
    }),
    /could not safely redact/,
  );
  assert.equal(existsSync(dest), false);
});
