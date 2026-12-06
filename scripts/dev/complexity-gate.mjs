#!/usr/bin/env node
// Baseline-relative complexity lint gate: a changed TypeScript file may not gain a complexity
// violation it did not have at the base (`scripts/dev/eslint.config.mjs`). Existing violations in
// touched files do not block unrelated changes; adding a new one does.
//
//   node scripts/dev/complexity-gate.mjs --base-dir <dir> <file...>   base = an exported repo copy
//   node scripts/dev/complexity-gate.mjs --base-ref <ref> <file...>   base = a git commit
//
// `ESLINT_BIN` overrides the eslint binary lookup (used by tests). A missing or broken runner exits
// 2, never a pass.
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const [mode, base, ...files] = process.argv.slice(2);
if ((mode !== "--base-dir" && mode !== "--base-ref") || base === undefined) {
  console.error("usage: complexity-gate.mjs --base-dir <dir> | --base-ref <ref> <file...>");
  process.exit(64);
}
if (files.length === 0) process.exit(0);

const scriptDir = dirname(fileURLToPath(import.meta.url));
const eslintDir = process.env.PACO_ESLINT_DIR || join(homedir(), ".cache", "paco-eslint");
const eslintBin = process.env.ESLINT_BIN || join(eslintDir, "node_modules", ".bin", "eslint");
const configSource = join(scriptDir, "eslint.config.mjs");

function prepareConfig() {
  if (process.env.ESLINT_BIN) return configSource;
  if (!existsSync(join(eslintDir, "node_modules", "eslint", "bin", "eslint.js"))) {
    console.error(`complexity-gate: eslint not found in ${eslintDir}.`);
    console.error(`  Install with: mkdir -p "${eslintDir}" && (cd "${eslintDir}" && npm i eslint@9 typescript-eslint eslint-plugin-sonarjs)`);
    process.exit(2);
  }
  const dest = join(eslintDir, "eslint.config.mjs");
  copyFileSync(configSource, dest);
  return dest;
}

const configPath = prepareConfig();

function violations(cwd, paths) {
  if (paths.length === 0) return [];
  const resolvedCwd = realpathSync(cwd);
  const run = spawnSync(eslintBin, ["--config", configPath, "--format", "json", ...paths], {
    cwd: resolvedCwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (run.error !== undefined || (run.status !== 0 && run.status !== 1)) {
    console.error(`complexity-gate: eslint did not run in ${cwd} (${run.error?.message ?? `exit ${run.status}`}).`);
    for (const output of [run.stdout, run.stderr]) if (output?.trim()) console.error(output.trim());
    process.exit(2);
  }
  let report;
  try {
    report = JSON.parse(run.stdout);
  } catch {
    console.error(`complexity-gate: eslint did not produce a JSON report in ${cwd}.`);
    if (run.stderr?.trim()) console.error(run.stderr.trim().split("\n").slice(-4).join("\n"));
    process.exit(2);
  }
  const out = [];
  for (const entry of report) {
    const file = relative(resolvedCwd, entry.filePath).replace(/\\/g, "/");
    for (const message of entry.messages ?? []) {
      if (message.severity !== 2) continue;
      out.push({
        file,
        rule: message.ruleId ?? "parse-error",
        line: message.line ?? 0,
        column: message.column ?? 0,
        message: message.message ?? "",
      });
    }
  }
  return out;
}

function exportBase(ref) {
  const dir = mkdtempSync(join(tmpdir(), "paco-complexity-gate-"));
  for (const file of files) {
    const shown = spawnSync("git", ["show", `${ref}:${file}`], { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 });
    if (shown.status !== 0) continue;
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), shown.stdout);
  }
  return dir;
}

const baseDir = mode === "--base-ref"
  ? exportBase(execFileSync("git", ["rev-parse", "--verify", `${base}^{commit}`], { encoding: "utf8" }).trim())
  : base;

const tally = (list) => {
  const counts = new Map();
  for (const { file, rule } of list) counts.set(`${file}\0${rule}`, (counts.get(`${file}\0${rule}`) ?? 0) + 1);
  return counts;
};

let added = 0;
try {
  const head = violations(process.cwd(), files);
  const before = tally(violations(baseDir, files.filter((file) => existsSync(join(baseDir, file)))));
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
  console.error(`complexity-gate: ${added} new violation(s). Split or simplify the added/changed function.`);
  process.exit(1);
}
console.log(`complexity-gate: no new violations in ${files.length} changed file(s)`);
