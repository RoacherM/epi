#!/usr/bin/env node
// "Failures stay visible" as a gate: a changed file may not gain a `ub check` finding it did not
// have at the base (an error swallowed into `[]`/`""`, a fixed sleep, a skipped or hollowed test).
// Findings a touched file already had do not block; adding one does.
//
//   node scripts/dev/ub-gate.mjs --base-dir <dir> <file...>    base = an exported copy of the repo
//   node scripts/dev/ub-gate.mjs --base-ref <ref> <file...>    base = a commit of this repo
//
// `ub` is the ub-mode skill's runner (UB_BIN overrides the lookup). A missing or failing runner is
// exit 2, never a pass.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const [mode, base, ...files] = process.argv.slice(2);
if ((mode !== "--base-dir" && mode !== "--base-ref") || base === undefined) {
  console.error("usage: ub-gate.mjs --base-dir <dir> | --base-ref <ref> <file...>");
  process.exit(64);
}
if (files.length === 0) process.exit(0);

const ub = process.env.UB_BIN ?? "ub";

function findings(cwd, paths) {
  if (paths.length === 0) return [];
  const run = spawnSync(ub, ["check", "--json", ...paths], { cwd, encoding: "utf8" });
  if (run.error !== undefined || (run.status !== 0 && run.status !== 1)) {
    console.error(`ub-gate: \`${ub} check\` did not run in ${cwd} (${run.error?.message ?? `exit ${run.status}`}).`);
    if (run.error !== undefined) console.error("  Install the ub-mode skill so `ub` is on PATH, or point UB_BIN at its scripts/ub.");
    // `ub` reports its own failures ({"ok": false, "error": ...}) on stdout, tracebacks on stderr.
    for (const output of [run.stdout, run.stderr]) if (output?.trim()) console.error(output.trim());
    process.exit(2);
  }
  try {
    return JSON.parse(run.stdout).findings;
  } catch {
    // `ub` exits 1 with a traceback and no JSON when it cannot start (e.g. its tree-sitter grammars
    // are not cached and the download fails): that is "did not run", not a parse bug in this gate.
    console.error(`ub-gate: \`${ub} check\` did not run in ${cwd} (no JSON report on stdout).`);
    console.error((run.stderr ?? "").trim().split("\n").slice(-4).join("\n"));
    process.exit(2);
  }
}

function exportBase(ref) {
  const dir = mkdtempSync(join(tmpdir(), "paco-ub-gate-"));
  for (const file of files) {
    const shown = spawnSync("git", ["show", `${ref}:${file}`], { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 });
    if (shown.status !== 0) continue; // new in this change: every finding in it counts as new
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), shown.stdout);
  }
  return dir;
}

const baseDir = mode === "--base-ref" ? exportBase(execFileSync("git", ["rev-parse", "--verify", `${base}^{commit}`], { encoding: "utf8" }).trim()) : base;
const tally = (list) => {
  const counts = new Map();
  for (const { file, rule } of list) counts.set(`${file}\0${rule}`, (counts.get(`${file}\0${rule}`) ?? 0) + 1);
  return counts;
};

let added = 0;
try {
  const head = findings(process.cwd(), files);
  const before = tally(findings(baseDir, files.filter((file) => existsSync(join(baseDir, file)))));
  for (const [key, count] of tally(head)) {
    const extra = count - (before.get(key) ?? 0);
    if (extra <= 0) continue;
    added += extra;
    const [file, rule] = key.split("\0");
    console.error(`${file}: ${extra} new ${rule} (${before.get(key) ?? 0} -> ${count}):`);
    for (const finding of head.filter((entry) => entry.file === file && entry.rule === rule)) {
      console.error(`  ${file}:${finding.line}:${finding.column} ${finding.message}`);
    }
  }
} finally {
  if (mode === "--base-ref") rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
if (added > 0) {
  console.error(`ub-gate: ${added} new finding(s). Let the error propagate, or mark a deliberate case with`);
  console.error("  // ub-check: allow <rule>: <reason>");
  process.exit(1);
}
console.log(`ub-gate: no new findings in ${files.length} changed file(s)`);
