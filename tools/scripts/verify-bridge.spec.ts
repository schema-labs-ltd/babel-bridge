import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFixture } from "../verify/lib/shape.mjs";
import {
  eventProblems,
  eventSummary,
  hasProgress,
  hasReceipts,
} from "../verify/lib/bridge-events.mjs";

const album = {
  type: "send_images",
  request_id: 1,
  progress_id: "album",
  images: [{}, {}],
};
const result = {
  type: "send_result",
  request_id: 1,
  success: true,
  message_id: "a",
  message_ids: ["a", "b"],
};
const receipts = ["delivered", "read"].map((status) => ({
  type: "receipt",
  message_ids: ["a", "b"],
  status,
}));

test("each sent message has its own ID and both receipts in order", () => {
  const sends = [album, { type: "send_reaction", request_id: 2 }];
  assert.ok(hasReceipts(sends, [result, ...receipts]));
  assert.ok(!hasReceipts(sends, [result, ...receipts.toReversed()]));
  assert.ok(!hasReceipts(sends, [result, receipts[0]]));
  assert.ok(!hasReceipts(sends, [result, result, ...receipts]));
  assert.ok(
    !hasReceipts(sends, [
      result,
      receipts[0],
      { ...receipts[1], message_ids: ["a"] },
    ]),
  );
  for (const patch of [
    { message_id: "" },
    { message_ids: [] },
    { message_ids: ["a"] },
    { message_ids: ["a", "a"] },
    { message_ids: ["b", "a"] },
    { request_id: 3 },
    { success: false },
  ]) {
    assert.ok(!hasReceipts(sends, [{ ...result, ...patch }, ...receipts]));
  }
  const single = [{ type: "send", request_id: 2 }];
  assert.ok(
    !hasReceipts(single, [
      { type: "send_result", request_id: 2, success: true },
      ...receipts,
    ]),
  );
  assert.ok(
    hasReceipts(single, [
      { type: "send_result", request_id: 2, success: true, message_id: "a" },
      ...receipts,
    ]),
  );
  assert.ok(!hasReceipts([], []));
});

test("album progress must describe this upload and reach the final item", () => {
  const updates = [1, 2].map((completed) => ({
    type: "send_progress",
    stage: "uploading",
    request_id: album.request_id,
    progress_id: album.progress_id,
    completed,
    total: 2,
  }));
  assert.ok(hasProgress([album], updates));
  assert.ok(!hasProgress([album], [updates[0]]));
  assert.ok(!hasProgress([album], updates.toReversed()));
  for (const patch of [
    { request_id: 2 },
    { progress_id: "another" },
    { total: 3 },
  ]) {
    assert.ok(!hasProgress([album], [updates[0], { ...updates[1], ...patch }]));
  }
});

test("bridge evidence and diagnostics omit values and unknown field names", () => {
  const fixtures = [{ type: "qr", data: "fixture" }];
  const event = { type: "qr", data: "sensitive", sensitive: "sensitive" };
  assert.deepEqual(eventSummary(event, fixtures), { type: "qr" });
  for (const invalid of [null, { type: "sensitive" }, event]) {
    const problems = eventProblems(fixtures, invalid);
    assert.ok(problems.length);
    assert.doesNotMatch(
      JSON.stringify([problems, eventSummary(invalid, fixtures)]),
      /sensitive/,
    );
  }
});

test("malformed fixtures never expose their content in diagnostics", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bridge fixtures "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "invalid.json");
  writeFileSync(file, '{"data":sensitive}');
  assert.throws(() => readFixture(file), { message: "invalid JSON fixture" });
});
