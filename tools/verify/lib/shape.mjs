import { readFileSync } from "node:fs";

// Compares live JSON with the shapes pinned in fixtures/api/responses, which
// the Apple apps decode (APIModels.swift). Every key the fixture sets to a
// non-null value must be present in the live value with the same JSON type.
// A live null is accepted where the fixture holds a scalar, because the
// fixtures cannot say which fields are optional, but not where it holds an
// object or array, which the app models decode as required. Extra live keys are accepted, as the decoders ignore
// them. In tagged event arrays only compare samples with the same type.
// Objects under an OPEN key (a message's `content`, whose fields depend on the
// message type and are all optional in the app) may leave keys out.

export const OPEN_KEYS = new Set(["content"]);

const kind = (value) =>
  value === null ? "null" : Array.isArray(value) ? "array" : typeof value;

// Rust's StatusResponse always serializes all five keys. The fixture
// captures the linking state, so phone and name are null there, while
// a connected session has a null qr. A missing key is still a regression.
export function statusShapeProblems(fixture, live) {
  const required = Object.fromEntries(
    Object.entries(fixture).map(([key, sample]) => [key, sample ?? ""]),
  );
  const problems = shapeProblems(required, live);
  for (const key of ["connected", "connection_state"]) {
    if (live?.[key] === null)
      problems.push(`$.${key}: expected ${kind(required[key])}, got null`);
  }
  return problems;
}

export function shapeProblems(fixture, live, path = "$", open = false) {
  if (fixture === null) return [];
  const want = kind(fixture);
  if (live === null) {
    return want === "object" || want === "array"
      ? [`${path}: expected ${want}, got null`]
      : [];
  }
  const got = kind(live);
  if (want !== got) return [`${path}: expected ${want}, got ${got}`];
  if (want === "array") {
    if (fixture.length === 0) return [];
    const problems = [];
    const tagged = fixture.every((sample) => typeof sample?.type === "string");
    live.forEach((item, index) => {
      // Otherwise a malformed receipt could match a type-only heartbeat.
      const samples = tagged
        ? fixture.filter((sample) => sample.type === item?.type)
        : fixture;
      if (!samples.length) {
        problems.push(`${path}[${index}].type: missing or unknown`);
        return;
      }
      const options = samples.map((sample) =>
        shapeProblems(sample, item, `${path}[${index}]`),
      );
      if (options.every((option) => option.length > 0)) {
        // Report the closest fixture item, the one with fewest problems.
        options.sort((a, b) => a.length - b.length);
        problems.push(...options[0]);
      }
    });
    return problems;
  }
  if (want === "object") {
    const problems = [];
    for (const [key, value] of Object.entries(fixture)) {
      if (value === null) continue;
      if (!Object.hasOwn(live, key)) {
        if (open) continue;
        problems.push(`${path}.${key}: missing`);
        continue;
      }
      problems.push(
        ...shapeProblems(
          value,
          live[key],
          `${path}.${key}`,
          OPEN_KEYS.has(key),
        ),
      );
    }
    return problems;
  }
  return [];
}

// A JSON SyntaxError can include part of the input. Never include fixture
// contents in the diagnostics sent to CI or saved with the evidence.
export function readFixture(url) {
  const text = readFileSync(url, "utf8");
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("invalid JSON fixture");
  }
}

export function loadFixture(root, name) {
  return readFixture(new URL(`fixtures/api/responses/${name}.json`, root));
}
