import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  checkProduction,
  productionOrigin,
  publicFiles,
} from "./production-smoke.mjs";

const origin = "https://app.example.org";
const config = 'domain_name = "app.example.org"\ndomain_dns_ready = true\n';
const authorization = "/.well-known/oauth-authorization-server";
const resource = "/.well-known/oauth-protected-resource";
const documents = {
  "/api/health": { ok: true, service: "whatsapp-translator" },
  [authorization]: {
    issuer: origin,
    authorization_endpoint: origin + "/oauth/authorize",
    registration_endpoint: origin + "/oauth/register",
    revocation_endpoint: origin + "/oauth/revoke",
    token_endpoint: origin + "/oauth/token",
    service_documentation: origin + "/docs",
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ["whatsapp.read", "whatsapp.send"],
  },
  [resource]: {
    resource: origin + "/mcp",
    authorization_servers: [origin],
    bearer_methods_supported: ["header"],
    scopes_supported: ["whatsapp.read", "whatsapp.send"],
  },
};
const files = new Map([
  ["/", Buffer.from("index")],
  ["/index.html", Buffer.from("index")],
  ["/app.js", Buffer.from("app")],
  ["/app/events.js", Buffer.from("events")],
  ["/lib/helper.mjs", Buffer.from("helper")],
  ["/styles.css", Buffer.from("sheet")],
  ["/sounds/alert.wav", Buffer.from([0, 255, 42])],
]);

const types: Record<string, string> = {
  "/": "text/html; charset=utf-8",
  "/index.html": "text/html",
  "/app.js": 'text/javascript; example="one,two"',
  "/app/events.js": "Application/JavaScript; charset=UTF-8",
  "/lib/helper.mjs": "application/x-javascript",
  "/styles.css": "Text/Css ; charset=utf-8",
};

function simulate(overrides: Record<string, () => Response> = {}, elapsed = 1) {
  const calls: string[] = [];
  const now = () => (calls.length ? elapsed : 0);
  async function request(address: string, options: RequestInit) {
    const { pathname } = new URL(address);
    assert.equal(address, origin + pathname);
    assert.deepEqual(options, {
      method: "GET",
      credentials: "omit",
      redirect: "error",
      signal: options.signal,
    });
    assert.ok(options.signal instanceof AbortSignal);
    calls.push(pathname);
    if (overrides[pathname]) return overrides[pathname]();
    if (pathname === "/api/status") return new Response(null, { status: 401 });
    if (files.has(pathname)) {
      const type = types[pathname];
      return new Response(files.get(pathname), {
        headers: type ? { "Content-Type": type } : {},
      });
    }
    return Response.json(documents[pathname as keyof typeof documents]);
  }
  return { result: checkProduction({ origin, files, request, now }), calls };
}

test("uses the configured HTTPS origin, deployment output or ready Terraform domain", () => {
  assert.equal(productionOrigin(origin + "/", origin), origin);
  assert.equal(productionOrigin("", origin), origin);
  assert.equal(productionOrigin("", "", config), origin);
  for (const url of [
    "http://host",
    origin + "/login",
    "https://user@host",
    origin + "?secret",
    origin + "#anchor",
    "",
  ]) {
    assert.throws(() => productionOrigin(url, ""), /HTTPS/);
  }
  assert.throws(
    () => productionOrigin("", "", config.replace("true", "false")),
    /HTTPS/,
  );
  assert.throws(
    () => productionOrigin(origin, "https://other.example.org"),
    /differs/,
  );
});

test("reads nested assets from the checkout and rejects links and private routes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "public-assets-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "index.html"), "index");
  assert.throws(() => publicFiles(dir), /Missing/);
  writeFileSync(join(dir, "app.js"), "app");
  mkdirSync(join(dir, "vendor-1.0"));
  writeFileSync(join(dir, "vendor-1.0", "lib.js"), "library");
  const assets = publicFiles(dir);
  assert.equal(assets.size, 4);
  assert.equal(assets.get("/"), assets.get("/index.html"));
  assert.equal(assets.get("/vendor-1.0/lib.js").toString(), "library");
  symlinkSync(join(dir, "app.js"), join(dir, "link.js"));
  assert.throws(() => publicFiles(dir), /Unexpected/);
  rmSync(join(dir, "link.js"));
  mkdirSync(join(dir, "api"));
  writeFileSync(join(dir, "api", "private.json"), "{}");
  assert.throws(() => publicFiles(dir), /Unexpected/);
});

test("only makes the expected GETs with no credentials or redirects", async () => {
  const { result, calls } = simulate({}, 1999);
  assert.match(await result, /Health 1999 ms.*6 files/);
  assert.deepEqual(calls, [
    "/api/health",
    "/api/status",
    authorization,
    resource,
    ...files.keys(),
  ]);
});

test("rejects slow, redirected, broken or unhealthy responses without logging private data", async () => {
  await assert.rejects(simulate({}, 2000).result, /2 seconds/);
  for (const body of [{ ok: false }, { ok: true, service: "other" }, null]) {
    await assert.rejects(
      simulate({ "/api/health": () => Response.json(body) }).result,
      /healthy/,
    );
  }
  await assert.rejects(
    simulate({
      "/api/health": () => {
        throw new Error("private");
      },
    }).result,
    { message: "/api/health failed, redirected or timed out (2000 ms)" },
  );
  await assert.rejects(
    simulate({
      [resource]: () =>
        new Response("private", {
          headers: { "content-type": "application/json" },
        }),
    }).result,
    { message: resource + " returned invalid JSON" },
  );
  await assert.rejects(
    simulate({ [authorization]: () => new Response("private") }).result,
    /expected a JSON/,
  );
  await assert.rejects(
    simulate({ "/": () => Response.redirect("https://other.example.org") })
      .result,
    /302/,
  );
});

test("never consumes the status body even if access is mistakenly granted", async () => {
  for (const status of [200, 401, 500]) {
    let cancelled = false;
    const response = new Response(
      new ReadableStream(
        {
          cancel() {
            cancelled = true;
          },
          pull() {
            assert.fail("Read protected body");
          },
        },
        { highWaterMark: 0 },
      ),
      { status },
    );
    const { result } = simulate({ "/api/status": () => response });
    if (status === 401) await result;
    else await assert.rejects(result, /expected HTTP 401/);
    assert.ok(cancelled);
  }
});

test("rejects a foreign issuer or endpoint and incomplete discovery documents", async () => {
  const other = "https://other.example.org";
  for (const key of Object.keys(documents[authorization])) {
    const wrong = { ...documents[authorization], [key]: other };
    await assert.rejects(
      simulate({ [authorization]: () => Response.json(wrong) }).result,
      /authorization server/,
    );
  }
  for (const bad of [
    { resource: other },
    { authorization_servers: [origin, other] },
    { scopes_supported: [] },
    { scopes_supported: ["whatsapp.read", "whatsapp.send", null] },
    { bearer_methods_supported: ["header", " "] },
    { bearer_methods_supported: null },
  ]) {
    await assert.rejects(
      simulate({
        [resource]: () => Response.json({ ...documents[resource], ...bad }),
      }).result,
      /protected resource/,
    );
  }
});

test("detects stale, missing, truncated and oversized static responses including binary data", async () => {
  for (const [name, bytes] of files) {
    const stale = Buffer.from(bytes);
    stale[0] ^= 1;
    await assert.rejects(
      simulate({ [name]: () => new Response(stale) }).result,
      /differs/,
    );
    await assert.rejects(
      simulate({ [name]: () => new Response(null, { status: 404 }) }).result,
      /404/,
    );
    await assert.rejects(
      simulate({ [name]: () => new Response(bytes.subarray(1)) }).result,
      /differs/,
    );
    await assert.rejects(
      simulate({ [name]: () => new Response(Buffer.alloc(20000)) }).result,
      /size/,
    );
  }
});

test("matching bytes cannot hide an unusable page, module or stylesheet type", async () => {
  for (const [path, expected, wrong] of [
    ["/", "text/html", "text/plain"],
    ["/index.html", "text/html", "text/html-extra"],
    ["/app.js", "JavaScript", "text/javascript-broken"],
    ["/app/events.js", "JavaScript", "text/html; private=secret"],
    [
      "/app/events.js",
      "JavaScript",
      "text/javascript; charset=utf-8, text/plain",
    ],
    ["/lib/helper.mjs", "JavaScript", "application/octet-stream"],
    ["/styles.css", "text/css", "text/html"],
  ]) {
    for (const type of [wrong, null]) {
      const { result } = simulate({
        [path]: () =>
          new Response(files.get(path), {
            headers: type ? { "Content-Type": type } : {},
          }),
      });
      // Never repeat arbitrary response header values in a report.
      await assert.rejects(result, {
        message: path + " expected a " + expected + " Content-Type",
      });
    }
  }
});
