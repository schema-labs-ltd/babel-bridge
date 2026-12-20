import { shapeProblems } from "./shape.mjs";

// Keys that the fixtures of an event type all carry, but that the bridge's Go
// struct for that event tags `omitempty`, so Go leaves them out when empty.
// The spec checks each entry against the Go source.
export const OPTIONAL_KEYS = {
  profile_picture: ["url", "id", "error"],
  read_receipt_result: ["error"],
};

const kindOf = (value) =>
  value === null ? "null" : Array.isArray(value) ? "array" : typeof value;

// Checks one event against the fixtures of its type. Every key that all
// fixtures of the type carry is required, except OPTIONAL_KEYS. Each key the
// event has must match, in JSON type and nested shape, at least one fixture
// that has that key; a key no fixture has is reported, as Rust may reject it.
export function eventProblems(fixtures, event) {
  if (typeof event?.type !== "string") return ["event has no type"];
  const samples = fixtures.filter((fixture) => fixture.type === event.type);
  if (samples.length === 0) return ["unknown event type"];
  const optional = new Set(OPTIONAL_KEYS[event.type] ?? []);
  const problems = [];
  for (const key of Object.keys(samples[0])) {
    const everywhere = samples.every(
      (sample) => Object.hasOwn(sample, key) && sample[key] !== null,
    );
    if (everywhere && !optional.has(key) && !Object.hasOwn(event, key)) {
      problems.push(`${event.type}.${key}: missing`);
    }
  }
  for (const [key, value] of Object.entries(event)) {
    const withKey = samples.filter(
      (sample) => Object.hasOwn(sample, key) && sample[key] !== null,
    );
    if (withKey.length === 0) {
      if (!samples.some((sample) => Object.hasOwn(sample, key))) {
        problems.push(`${event.type}: unexpected field`);
      }
      continue;
    }
    const options = withKey.map((sample) =>
      kindOf(value) === kindOf(sample[key])
        ? shapeProblems(sample[key], value, `${event.type}.${key}`)
        : [
            `${event.type}.${key}: expected ${kindOf(sample[key])}, got ${kindOf(value)}`,
          ],
    );
    if (options.every((option) => option.length > 0)) {
      options.sort((a, b) => a.length - b.length);
      problems.push(...options[0]);
    }
  }
  return problems;
}

// Only names from checked-in event fixtures are safe in logs and evidence.
// Message bodies, phone numbers, pairing codes and arbitrary protocol errors
// must stay in memory, even when the bridge produces malformed output.
export function eventSummary(event, fixtures) {
  return {
    type: fixtures.some((sample) => sample.type === event?.type)
      ? event.type
      : "unknown",
  };
}

export function hasReceipts(sends, events) {
  const ids = new Set();
  for (const cmd of sends) {
    // Reactions update an existing message and get no receipts.
    if (cmd.type === "send_reaction") continue;
    const results = events.filter(
      (e) => e?.type === "send_result" && e.request_id === cmd.request_id,
    );
    const [result] = results;
    if (results.length !== 1 || !result.success || !result.message_id)
      return false;
    const album = cmd.type === "send_images";
    const sent = album ? result.message_ids : [result.message_id];
    if (
      !Array.isArray(sent) ||
      sent.length !== (album ? cmd.images.length : 1) ||
      sent[0] !== result.message_id
    )
      return false;
    for (const id of sent) {
      if (typeof id !== "string" || !id.trim() || ids.has(id)) return false;
      ids.add(id);
      const statuses = events
        .filter(
          (e) =>
            e?.type === "receipt" &&
            Array.isArray(e.message_ids) &&
            e.message_ids.includes(id),
        )
        .map((e) => e.status);
      if (
        statuses.length !== 2 ||
        statuses[0] !== "delivered" ||
        statuses[1] !== "read"
      )
        return false;
    }
  }
  return ids.size > 0;
}

export function hasProgress(sends, events) {
  const albums = sends.filter(
    (cmd) => cmd.type === "send_images" && cmd.progress_id,
  );
  return (
    albums.length > 0 &&
    albums.every((cmd) => {
      const updates = events.filter(
        (e) =>
          e?.type === "send_progress" &&
          e.request_id === cmd.request_id &&
          e.progress_id === cmd.progress_id,
      );
      return (
        updates.length === cmd.images.length &&
        updates.every(
          (e, index) =>
            e.stage === "uploading" &&
            e.completed === index + 1 &&
            e.total === updates.length,
        )
      );
    })
  );
}
