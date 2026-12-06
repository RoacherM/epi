import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

// The product was renamed twice: from its first name to Epi (decisions NM1, NM2), then from Epi to
// Paco (decision NM4). Old names may only stay in dated history and in the migration notes.
// Patterns spell them with a character class ("[m]mp", "[e]pi") so this file never contains them.
const FIRST_NAME = /[m]mp/i;
// Word-wise, so EPIPE, "episode" or "keeping" never match; camelCase identifiers (fooEpiBar) do.
const EPI_NAME = /(?<![A-Za-z])[e]pi(?![a-z])|(?<![A-Z])[E]pi(?![a-z])|(?<![A-Za-z])[E]PI(?![A-Za-z])/;

/** Each entry: which files, which lines (omit `line` and `section` for the whole file), and why. A
 * `section` allows every line from one matching `from` through the next matching `to` (to the end
 * of the file without `to`), so a migration note can name the old product without letting the
 * rest of the file do so. */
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
  { file: /^docs\/showcase\/0\.3\.0\/README\.md$/, reason: "the rename release's own notes" },
  { file: /^docs\/showcase\/README\.md$/, line: /^\| \[0\.3\.0\]\(0\.3\.0\/README\.md\) \| 改名 [E]pi → Paco/, reason: "the rename release's index row" },
  { file: /^docs\/decisions\.md$/, line: /^\| 20\d\d-/, reason: "dated decision rows" },
  { file: /./, line: /Projects\/[e]pi\b|sides\/[e]pi\b/, reason: "recorded sessions and prototypes that ran in the old local checkout" },
  { file: /^(CHANGELOG\.md|docs\/showcase\/[^/]+\/announce\.md|scripts\/docs\/showcase\/|scripts\/probes\/)/, line: /RoacherM\/[e]pi/, reason: "dated release history and recordings, published under the repo's old name" },
  { file: /^docs\/guide\/install\.md$/, section: { from: /^## 从 [E]pi 迁移$/, to: /^## / }, reason: "the migration section" },
  { file: /^docs\/guide\/install\.md$/, line: /^cd [e]pi$|\[从 [E]pi 迁移\]\(#从-[e]pi-迁移\)/, reason: "the clone directory and the link to the migration section" },
  { file: /^install\.sh$/, section: { from: /^# Paco was called [E]pi up to 0\.2\.10/, to: /^  [e]pi_migration_needed=true$/ }, reason: "the old updater's variables" },
  { file: /^install\.sh$/, section: { from: /^    # [E]pi's private Bun goes away/, to: /legacy_[e]pi_install"\// }, reason: "skipping the old private Bun" },
  { file: /^install\.sh$/, section: { from: /^# Paco never reads [E]pi's data/, to: /^fi$/ }, reason: "the installer's migration reminder" },
  { file: /^README\.md$/, line: /^> \*\*Upgrading from [E]pi\?\*\*|\(then named [E]pi,/, reason: "the migration note and the dated benchmark" },
  { file: /^README\.zh-CN\.md$/, line: /^> 从 [E]pi 升级：|当时名为 [E]pi/, reason: "the migration note and the dated benchmark" },
  { file: /^\.gitignore$/, section: { from: /^# [E]pi's project dir/, to: /^\.[e]pi\/$/ }, reason: "unmigrated projects' config stays ignored" },
  { file: /^(src\/extensions\/preview\/notes\.ts|dist\/extensions\/preview\/notes\.js)$/, section: { from: /^\/\*\* The same entry as written by [E]pi/, to: /LEGACY_REVIEW_NOTE_ENTRY = / }, reason: "review notes a migrated session still holds" },
  { file: /^test\/review\.test\.mjs$/, section: { from: /^\/\/ Notes in a session carried over from [E]pi/, to: /^\}\);$/ }, reason: "the test of reading those notes" },
  { file: /^test\/install\.test\.mjs$/, section: { from: /^\/\/ [E]pi 0\.2\.10's `[e]pi update`/ }, reason: "tests of the old updater's upgrade path" },
  { file: /^npm-shrinkwrap\.json$/, line: /^\s*"integrity": "sha512-/, reason: "a dependency hash that happens to contain the letters" },
];

const root = fileURLToPath(new URL("..", import.meta.url));

// Git's own test for binary content: a NUL byte in the first 8000 bytes. Images and videos (the
// release showcases in docs/showcase/) are bytes, not lines; random bytes can spell the old name.
function isBinary(content) {
  return content.subarray(0, 8000).includes(0);
}

/** For each line of `file`, whether an allow-list entry covers it. */
function allowedLines(file, lines, allowList) {
  const entries = allowList.filter((entry) => entry.file.test(file));
  const allowed = lines.map(() => false);
  for (const entry of entries) {
    let inSection = false;
    lines.forEach((line, index) => {
      if (entry.section !== undefined) {
        if (!inSection && entry.section.from.test(line)) inSection = true;
        else if (inSection && entry.section.to?.test(line)) {
          allowed[index] = true;
          inSection = false;
          return;
        }
        if (inSection) allowed[index] = true;
      } else if (entry.line === undefined || entry.line.test(line)) {
        allowed[index] = true;
      }
    });
  }
  return allowed;
}

function offendersOf(oldName, allowList) {
  const allowed = (file, line) =>
    allowList.some((entry) => entry.file.test(file) && entry.section === undefined && (entry.line === undefined || entry.line.test(line)));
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
    const covered = allowedLines(file, lines, allowList);
    lines.forEach((line, index) => {
      if (oldName.test(line) && !covered[index]) {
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

test("allow-list sections cover their own lines only", () => {
  const lines = ["a [e]pi", "# start", "[e]pi inside", "# end", "[e]pi after"].map((line) => line.replaceAll(/\[|\]/g, ""));
  const covered = allowedLines("x.md", lines, [{ file: /^x\.md$/, section: { from: /^# start$/, to: /^# end$/ } }]);
  assert.deepEqual(covered, [false, true, true, true, false]);
  assert.deepEqual(allowedLines("x.md", lines, [{ file: /^x\.md$/, section: { from: /^# end$/ } }]), [false, false, false, true, true]);
});
