import { readdirSync, readFileSync, writeFileSync } from "node:fs";

const source = new URL("./", import.meta.url);
const output = new URL("../whats-new.html", source);
const read = (name) => readFileSync(new URL(name, source), "utf8");
const parts = read("page.html.in").split("<!-- releases -->\n");
if (parts.length !== 2)
  throw new Error("Expected one release marker in page.html.in");

const releases = readdirSync(source)
  .filter((name) => name.endsWith(".html"))
  .sort()
  .reverse()
  .map((name) => {
    const section = read(name);
    const date = name.slice(0, -5);
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !section.includes(`<time datetime="${date}">`)
    ) {
      throw new Error(
        `Expected a YYYY-MM-DD.html file matching the release date in ${name}`,
      );
    }
    return section.trimEnd();
  });
if (!releases.length) throw new Error("Expected at least one dated release");

const page = parts[0] + releases.join("\n\n") + "\n" + parts[1];
if (process.argv.includes("--check")) {
  if (readFileSync(output, "utf8") !== page) {
    throw new Error(
      "docs/whats-new.html is out of date. Run npx nx build website and commit the result.",
    );
  }
} else {
  writeFileSync(output, page);
}
