import assert from "node:assert/strict";
import { test } from "node:test";
import { localFetch, McpSession, rpc } from "../verify/lib/mcp.mjs";
import { redactText, tokensIn } from "../verify/lib/evidence.mjs";

const base = "http://127.0.0.1:12345";

test("OAuth verification keeps requests and redirects on loopback", async (t) => {
  const redirects = [];
  t.mock.method(globalThis, "fetch", async (_, options) => {
    redirects.push(options.redirect);
    return new Response();
  });
  for (const url of [
    "https://example.test",
    "http://127.0.0.1.example.test",
    "http://user@127.0.0.1",
  ]) {
    assert.throws(() => localFetch(url), /local verification endpoint/);
  }
  await localFetch(base);
  await localFetch(base, { redirect: "follow" });
  await localFetch(base, { redirect: "manual" });
  assert.deepEqual(redirects, ["error", "error", "manual"]);
});

test("the host reads JSON and event streams and correlates each response", async (t) => {
  const session = new McpSession(base, "test-token");
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url.href, base + "/mcp");
    assert.equal(options.headers.authorization, "Bearer test-token");
    const { id, method } = JSON.parse(options.body);
    assert.equal(method, "tools/list");
    const json = JSON.stringify({ jsonrpc: "2.0", id, result: { id } });
    return id === 1
      ? new Response("event: message\r\ndata: " + json + "\r\n\r\n", {
          headers: { "Content-Type": "text/event-stream; charset=utf-8" },
        })
      : new Response(json, { headers: { "Content-Type": "application/json" } });
  });
  assert.deepEqual(await session.request("tools/list"), { id: 1 });
  assert.deepEqual(await session.request("tools/list"), { id: 2 });
});

test("invalid JSON-RPC envelopes never count as successful responses", async (t) => {
  const envelope = { jsonrpc: "2.0", id: 1, result: {} };
  let payload;
  t.mock.method(globalThis, "fetch", async () => Response.json(payload));
  for (payload of [
    null,
    { ...envelope, id: 2 },
    { ...envelope, jsonrpc: "1.0" },
    { ...envelope, error: { code: -32601 } },
    { jsonrpc: "2.0", id: 1 },
    { jsonrpc: "2.0", id: 1, error: null },
  ]) {
    await assert.rejects(
      rpc(base, null, "tools/list"),
      /unexpected JSON-RPC response/,
    );
  }
});

test("transport, parse and tool failures never include server-supplied messages", async (t) => {
  const responses = [
    new Response("private-details", { status: 500 }),
    new Response("private-details", {
      headers: { "Content-Type": "application/json" },
    }),
    Response.json({
      jsonrpc: "2.0",
      id: 3,
      error: { code: -32600, message: "private-details" },
    }),
    Response.json({
      jsonrpc: "2.0",
      id: 4,
      result: { isError: true, content: ["private-details"] },
    }),
  ];
  const session = new McpSession(base, "test-token");
  t.mock.method(globalThis, "fetch", async () => responses.shift());
  for (const reason of [/500/, /invalid JSON/, /-32600/, /tool error/]) {
    await assert.rejects(session.call("open_chats"), (error) => {
      assert.match(error.message, reason);
      assert.doesNotMatch(error.message, /private-details/);
      return true;
    });
  }
});

test("preparation tokens are scrubbed from both sides of a traced send", () => {
  const token = "test-preparation-token";
  const trace =
    JSON.stringify({ body: JSON.stringify({ preparationToken: token }) }) +
    JSON.stringify({ preparation_token: token });
  assert.deepEqual(tokensIn(trace), [token, token]);
  assert.equal(redactText(trace, []).includes(token), false);
});

test("a valid payload served as plain text cannot pass as MCP", async (t) => {
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} })),
  );
  await assert.rejects(rpc(base, null, "tools/list"), /media type/);
});

test("the host follows the chat tools' advertised resource and checks its MIME type", async (t) => {
  const session = new McpSession(base, "test-token");
  const uri = "ui://whatsapp-translator/chats";
  const contents = [
    { uri, mimeType: "text/html;profile=mcp-app", text: "<p>app</p>" },
  ];
  const tools = ["open_chat", "open_chats"].map((name) => ({
    name,
    _meta: { ui: { resourceUri: uri } },
  }));
  t.mock.method(session, "request", async (method, params) => {
    if (method === "tools/list") return { tools };
    assert.equal(method, "resources/read");
    assert.deepEqual(params, { uri });
    return { contents };
  });
  assert.equal(await session.chatApp(), "<p>app</p>");
  contents[0].mimeType = "text/html";
  await assert.rejects(session.chatApp(), /resource contents/);
  tools[1]._meta.ui.resourceUri = "ui://other/chats";
  await assert.rejects(session.chatApp(), /advertised/);
});
