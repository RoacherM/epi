import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

// The product was renamed twice: from its first name to Epi (decisions NM1, NM2), then from Epi to
// Paco (decision NM3). Old names may only stay in dated history and in the migration notes.
// Patterns spell them with a character class ("[m]mp", "[e]pi") so this file never contains them.
const FIRST_NAME = /[m]mp/i;
// Word-wise, so EPIPE, "episode" or "keeping" never match; camelCase identifiers (fooEpiBar) do.
const EPI_NAME = /(?<![A-Za-z])[e]pi(?![a-z])|(?<![A-Z])[E]pi(?![a-z])|(?<![A-Za-z])[E]PI(?![A-Za-z])/;

/** Each entry: which files, which lines (omit `line` for the whole file), and why. */
const FIRST_NAME_ALLOWED = [
  { file: /^docs\/dogfood-issues\.md$/, reason: "dated issue log, entries keep the name they were filed under" },
  { file: /^docs\/notes\//, reason: "dated research notes" },
  { file: /^docs\/decisions\.md$/, line: /^\| 20\d\d-/, reason: "dated decision rows" },
  { file: /\.md$/, line: /formerly [M]MP/, reason: "current docs naming the old name on purpose" },
  {
    file: /^docs\/development\.md$/,
    line: /reports\/benchmark-adapter\/[m]mp-full-smoke-2026-08-02\//,
    reason: "dated local benchmark output, the directory really has this name",
  },
  { file: /^npm-shrinkwrap\.json$/, line: /^\s*"integrity": "sha512-/, reason: "a dependency hash that happens to contain the letters" },
];

const EPI_NAME_ALLOWED = [
  { file: /^docs\/dogfood-issues\.md$/, reason: "dated issue log, entries keep the name they were filed under" },
  { file: /^docs\/notes\//, reason: "dated research notes" },
  { file: /^test\/naming\.test\.mjs$/, reason: "this guard names the rename it enforces" },
  { file: /^CHANGELOG\.md$/, reason: "release history keeps the name each release shipped under" },
  { file: /^docs\/decisions\.md$/, line: /^\| 20\d\d-/, reason: "dated decision rows" },
  { file: /./, line: /RoacherM\/[e]pi|Projects\/[e]pi\b|sides\/[e]pi\b/, reason: "the GitHub repo and local checkouts still carry the old name" },
  { file: /^docs\/guide\/install\.md$/, line: /[Ee]pi|EPI_|cd [e]pi$/, reason: "the migration section and the clone directory" },
  { file: /^install\.sh$/, line: /[Ee]pi/, reason: "the installer's migration reminder" },
  { file: /^README\.md$/, line: /[Ee]pi/, reason: "the migration note and the dated benchmark" },
  { file: /^npm-shrinkwrap\.json$/, line: /^\s*"integrity": "sha512-/, reason: "a dependency hash that happens to contain the letters" },
];

const root = fileURLToPath(new URL("..", import.meta.url));

// Git's own test for binary content: a NUL byte in the first 8000 bytes. Images and videos (the
// release showcases in docs/showcase/) are bytes, not lines; random bytes can spell the old name.
function isBinary(content) {
  return content.subarray(0, 8000).includes(0);
}

function offendersOf(oldName, allowList) {
  const allowed = (file, line) =>
    allowList.some((entry) => entry.file.test(file) && (entry.line === undefined || entry.line.test(line)));
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter(Boolean);
  assert.ok(files.length > 100, `git ls-files listed only ${files.length} files`);

  const offenders = [];
  for (const file of files) {
    if (oldName.test(file) && !allowed(file, "")) {
      offenders.push(`${file}: file name`);
    }
    const content = readFileSync(`${root}/${file}`);
    if (isBinary(content)) continue;
    const lines = content.toString("utf8").split("\n");
    lines.forEach((line, index) => {
      if (oldName.test(line) && !allowed(file, line)) {
        offenders.push(`${file}:${index + 1}: ${line.trim().slice(0, 120)}`);
      }
    });
  }
  // The skip must not swallow text: every tracked source and doc file is still read.
  assert.ok(files.filter((file) => /\.(ts|md|mjs)$/.test(file)).every((file) => !isBinary(readFileSync(`${root}/${file}`))));
  return offenders;
}

test("no tracked file name or line uses the first product name outside the allow-list", () => {
  const offenders = offendersOf(FIRST_NAME, FIRST_NAME_ALLOWED);
  assert.deepEqual(offenders, [], `${offenders.length} line(s) still use the old name:\n${offenders.slice(0, 40).join("\n")}`);
});

test("no tracked file name or line uses the Epi name outside the allow-list", () => {
  const offenders = offendersOf(EPI_NAME, EPI_NAME_ALLOWED);
  assert.deepEqual(offenders, [], `${offenders.length} line(s) still use the old name:\n${offenders.slice(0, 40).join("\n")}`);
});

test("the Epi pattern matches the old name in every spelling and leaves look-alike words alone", () => {
  for (const hit of ["[e]pi", "~/.[e]pi", "[E]pi", "create[E]piTheme", "[e]piHome", "[E]PI_HOME", "__[E]PI_VERSION__", "dispatch-[e]pi-worker"]) {
    assert.ok(EPI_NAME.test(hit.replaceAll(/\[|\]/g, "")), hit);
  }
  for (const miss of ["EPIPE", "faux-epipe", "episode", "keeping", "Epic", "recipe"]) {
    assert.equal(EPI_NAME.test(miss), false, miss);
  }
});
