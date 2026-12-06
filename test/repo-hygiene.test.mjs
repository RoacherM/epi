// Repository rules that used to live as prose in AGENTS.md, docs/dev-workflow.md and
// docs/code-quality.md. Each test is the rule; a failure message says what to do.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { matchesGlob } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path) => readFileSync(`${root}/${path}`, "utf8");
const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);

test("every .review.json highRisk and shard pattern still matches a tracked file", () => {
  const review = JSON.parse(read(".review.json"));
  const patterns = [...review.highRisk, ...Object.values(review.shards).flat()];
  const dead = [...new Set(patterns)].filter((pattern) => !tracked.some((file) => matchesGlob(file, pattern)));
  assert.deepEqual(dead, [], "these patterns match nothing (file moved or deleted); update .review.json");
});

test("test temp-dir cleanup retries (rmSync recursive carries maxRetries)", () => {
  // A child process may still be writing when the test ends; without retries the cleanup fails
  // with ENOTEMPTY and the failure looks like the test's own.
  const offenders = [];
  for (const file of tracked.filter((path) => /^test\/.*\.mjs$/.test(path) && path !== "test/repo-hygiene.test.mjs")) {
    const text = read(file);
    for (const match of text.matchAll(/rmSync\(/g)) {
      const call = text.slice(match.index, text.indexOf(");", match.index));
      if (/recursive:\s*true/.test(call) && !/maxRetries/.test(call)) {
        offenders.push(`${file}:${text.slice(0, match.index).split("\n").length}`);
      }
    }
  }
  assert.deepEqual(offenders, [], "add `maxRetries: 5, retryDelay: 50` to these rmSync calls");
});

test("the package version is written only in package.json and the lockfile", () => {
  const { version } = JSON.parse(read("package.json"));
  const literal = new RegExp(`(?<![\\d.])${version.replace(/\./g, "\\.")}(?![\\d.])`);
  const offenders = tracked
    .filter((file) => /^(src\/.*\.ts|scripts\/[^/]*\.(mjs|sh)|scripts\/dev\/.*|install\.sh)$/.test(file))
    .filter((file) => literal.test(read(file)));
  assert.deepEqual(offenders, [], `these files hard-code ${version}; read it from package.json (src/version.ts)`);
});

test("src never spawns through an implicit shell", () => {
  const offenders = tracked
    .filter((file) => /^src\/.*\.ts$/.test(file))
    .filter((file) => /shell:\s*true|\bexecSync\(|(?<![.\w])exec\(/.test(read(file)));
  assert.deepEqual(offenders, [], "spawn with an argv array (spawn/execFile), not a shell string");
});

test("AGENTS.md stays within its size budget", () => {
  // 704 B when the ablation eval (.dev/tasks/prose-audit) found extra agent-facing text did not
  // change outcomes; the budget leaves ~25% headroom.
  const bytes = Buffer.byteLength(read("AGENTS.md"));
  assert.ok(bytes <= 880, `AGENTS.md is ${bytes} B (budget 880 B): turn the rule into a check instead (a test, lint or precheck step)`);
});

test("local agent state (.paco/, .dev/, .pi/) is never tracked", () => {
  assert.deepEqual(tracked.filter((file) => /^\.(paco|dev|pi)\//.test(file)), []);
});

// Paths cited in current docs, source comments and tests must exist. KNOWN_DEAD is a ratchet:
// it lists the references that were already dead when this check was added, and may only shrink.
const CITING = /^(AGENTS\.md|README\.md|docs\/[^/]+\.md|docs\/guide\/.*\.md|src\/.*\.ts|test\/[^/]+\.mjs|scripts\/[^/]+\.(mjs|sh)|scripts\/dev\/.*)$/;
const NOT_CITING = /^test\/repo-hygiene\.test\.mjs$/;
const CITED = /(?<![\w/.@-])((?:docs|src|test|scripts)\/[A-Za-z0-9_./-]+\.(?:md|ts|mjs|sh|json|html))(?![\w/-])/g;
// Paths used as names rather than citations: examples in prose, and fixtures a test writes into its
// own temp project (`docs/guide.md` in test/preview.test.mjs).
const ILLUSTRATIVE = new Set(["src/a.ts", "src/b.ts", "src/big.ts", "src/index.ts", "src/app.ts", "src/foo.ts", "docs/project.ts", "docs/guide.md"]);
const KNOWN_DEAD = JSON.parse(read("test/snapshots/dead-references.json"));

function deadReferences() {
  const dead = new Map();
  for (const file of tracked.filter((path) => CITING.test(path) && !NOT_CITING.test(path))) {
    for (const [, cited] of read(file).matchAll(CITED)) {
      if (ILLUSTRATIVE.has(cited) || existsSync(`${root}/${cited}`)) continue;
      dead.set(`${file} -> ${cited}`, true);
    }
  }
  return [...dead.keys()].sort();
}

test("no new reference to a repository path that does not exist", () => {
  const fresh = deadReferences().filter((reference) => !KNOWN_DEAD.includes(reference));
  assert.deepEqual(fresh, [], "these files cite a path that does not exist; fix the path or the citing line");
});

test("the dead-reference ratchet only shrinks", () => {
  const current = new Set(deadReferences());
  const fixed = KNOWN_DEAD.filter((reference) => !current.has(reference));
  assert.deepEqual(fixed, [], "these references are fixed; remove them from test/snapshots/dead-references.json");
});
