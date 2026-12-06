// Orphan process-group reaper: a BASH_ENV hook records every
// bash's PGID in a per-run ledger, a cookie env var marks every descendant, and the reaper kills
// only groups whose members all started inside the run's lifetime window. Plus ref-counted
// SIGINT/SIGTERM/SIGHUP cleanup hooks, so a plain `pi -p -e` exits without leaving children behind.
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const REAP_GRACE_MS = 1_500;
const REAP_POLL_MS = 50;
const CONTINUITY_SKEW_MS = 5_000;
/** Process names the reaper never signals by default; a host adds its own through
 * `DispatchHostAdapter.sharedDaemonNames`. */
export const DEFAULT_SHARED_DAEMON_NAMES: readonly string[] = [
  "tmux", "screen", "mosh-server", "ssh-agent", "gpg-agent", "dbus-daemon", "watchman",
  "fsmonitor--daemon", "fsmonitor--daem", "gradle", "gradledaemon", "bazel", "sccache", "nx", "dockerd",
  "containerd",
];

export interface ExecutionGuard {
  cookie: string; ledgerPath: string; env: NodeJS.ProcessEnv; createdAtMs: number; descendantPgids: Map<number, number>;
}

interface ProcessRow {
  pid: number; ppid: number; pgid: number; uid: number; startMs: number | undefined; comm: string; command: string;
}

const BASH_PGID_HOOK_SCRIPT = [
  'if [ -n "${PI_DISPATCH_PGID_LEDGER:-}" ]; then',
  '  _pd_ledger="$PI_DISPATCH_PGID_LEDGER"; _pd_parents="${PI_DISPATCH_PARENT_PGID_LEDGER:-}"',
  '  unset PI_DISPATCH_PGID_LEDGER PI_DISPATCH_PARENT_PGID_LEDGER',
  '  _pd_pgid=$(/bin/ps -o pgid= -p "$$" 2>/dev/null || ps -o pgid= -p "$$" 2>/dev/null || printf \'%s\' "$$")',
  '  _pd_pgid="${_pd_pgid//[[:space:]]/}"',
  "  _pd_ts=$(/bin/date +%s 2>/dev/null || date +%s 2>/dev/null || printf '0')",
  '  if [ -n "$_pd_pgid" ]; then',
  '    printf \'%s %s\\n\' "$_pd_pgid" "$_pd_ts" >> "$_pd_ledger" 2>/dev/null || true',
  '    if [ -n "$_pd_parents" ]; then',
  '      _pd_old_ifs="$IFS"; IFS=$\'\\n\'',
  '      for _pd_pl in $_pd_parents; do [ -n "$_pd_pl" ] && printf \'%s %s\\n\' "$_pd_pgid" "$_pd_ts" >> "$_pd_pl" 2>/dev/null || true; done',
  '      IFS="$_pd_old_ifs"; unset _pd_old_ifs _pd_pl',
  '    fi',
  '  fi',
  "  unset _pd_ledger _pd_parents _pd_pgid _pd_ts",
  "fi",
  'if [ -n "${PI_DISPATCH_USER_BASH_ENV+x}" ]; then',
  '  BASH_ENV="$PI_DISPATCH_USER_BASH_ENV"; export BASH_ENV',
  '  if [ -n "$PI_DISPATCH_USER_BASH_ENV" ] && [ "$PI_DISPATCH_USER_BASH_ENV" != "${BASH_SOURCE[0]:-}" ] && [ -r "$PI_DISPATCH_USER_BASH_ENV" ]; then',
  '    . "$PI_DISPATCH_USER_BASH_ENV"',
  "  fi",
  "else unset BASH_ENV; fi",
  "",
].join("\n");

const ABORT_EDITOR_SCRIPT = "#!/bin/sh\necho \"dispatch: interactive git editor blocked in a headless command; pass -m or --no-edit instead.\" >&2\nexit 1\n";

function resolveUserBashEnv(baseEnv: NodeJS.ProcessEnv): string | undefined {
  if (baseEnv.BASH_ENV !== undefined && !baseEnv.BASH_ENV.endsWith("/dispatch-pgid.sh")) {
    return baseEnv.BASH_ENV;
  }
  return baseEnv.PI_DISPATCH_USER_BASH_ENV;
}

export function prepareExecutionGuard(guardDir: string, jobId: string, baseEnv: NodeJS.ProcessEnv): ExecutionGuard {
  const cookie = `pd_${jobId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 12)}_${randomBytes(6).toString("hex")}`;
  const ledgerPath = join(guardDir, "pgids.log");
  const hookPath = join(guardDir, "dispatch-pgid.sh");
  const editorPath = join(guardDir, "dispatch-abort-editor.sh");
  writeFileSync(ledgerPath, "", { mode: 0o600 });
  writeFileSync(hookPath, BASH_PGID_HOOK_SCRIPT, { mode: 0o600 });
  writeFileSync(editorPath, ABORT_EDITOR_SCRIPT, { mode: 0o700 });
  chmodSync(editorPath, 0o700);

  const inheritedCookies = baseEnv.PI_DISPATCH_COOKIE?.trim();
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    PI_DISPATCH_COOKIE: inheritedCookies ? `${inheritedCookies},${cookie}` : cookie,
    GIT_TERMINAL_PROMPT: baseEnv.GIT_TERMINAL_PROMPT ?? "0",
    GCM_INTERACTIVE: baseEnv.GCM_INTERACTIVE ?? "never",
    GIT_PAGER: baseEnv.GIT_PAGER ?? "cat",
  };
  if (process.platform !== "win32") {
    const parentLedgers = [baseEnv.PI_DISPATCH_PARENT_PGID_LEDGER, baseEnv.PI_DISPATCH_PGID_LEDGER]
      .filter((p): p is string => typeof p === "string" && p.length > 0)
      .join("\n");
    if (parentLedgers.length > 0) env.PI_DISPATCH_PARENT_PGID_LEDGER = parentLedgers;
    else delete env.PI_DISPATCH_PARENT_PGID_LEDGER;
    env.PI_DISPATCH_PGID_LEDGER = ledgerPath;
    const userBashEnv = resolveUserBashEnv(baseEnv);
    if (userBashEnv !== undefined) env.PI_DISPATCH_USER_BASH_ENV = userBashEnv;
    else delete env.PI_DISPATCH_USER_BASH_ENV;
    env.BASH_ENV = hookPath;
    env.GIT_EDITOR = baseEnv.GIT_EDITOR ?? editorPath;
    env.GIT_SEQUENCE_EDITOR = baseEnv.GIT_SEQUENCE_EDITOR ?? editorPath;
  }
  return { cookie, ledgerPath, env, createdAtMs: Date.now(), descendantPgids: new Map() };
}

export function isPidAlive(pid: number | undefined): boolean {
  if (pid === undefined || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function daemonNameSet(names: readonly string[]): ReadonlySet<string> {
  return new Set([...DEFAULT_SHARED_DAEMON_NAMES, ...names].map((name) => name.toLowerCase()));
}

export function isPgidAlive(pgid: number): boolean {
  if (process.platform === "win32" || pgid <= 1) return false;
  try { process.kill(-pgid, 0); return true; } catch { return false; }
}

function parseLedgerEntries(content: string, fallbackMs: number): Array<{ pgid: number; seenAtMs: number }> {
  const out: Array<{ pgid: number; seenAtMs: number }> = [];
  for (const raw of content.split("\n")) {
    const [pgidStr, secStr] = raw.trim().split(/\s+/);
    const pgid = Number(pgidStr);
    if (!Number.isInteger(pgid) || pgid <= 1) continue;
    const sec = Number(secStr);
    out.push({ pgid, seenAtMs: Number.isFinite(sec) && sec > 0 ? sec * 1_000 : fallbackMs });
  }
  return out;
}

export function initialLedgerOffset(ledgerPath: string | undefined): number {
  if (!ledgerPath || !existsSync(ledgerPath)) return 0;
  try { return statSync(ledgerPath).size; } catch { return 0; }
}

export function inspectNewBackgroundPgids(
  ledgerPath: string,
  byteOffset: number,
  warnedPgids: Set<number>,
): { nextOffset: number; warning?: string | undefined } {
  if (process.platform === "win32" || !existsSync(ledgerPath)) return { nextOffset: byteOffset };
  let buf: Buffer;
  try { buf = readFileSync(ledgerPath); } catch { return { nextOffset: byteOffset }; }
  const safeOffset = Math.min(byteOffset, buf.length);
  const lastNewline = buf.lastIndexOf(0x0a);
  if (lastNewline < safeOffset) return { nextOffset: safeOffset };
  const nextOffset = lastNewline + 1;
  const alivePgids: number[] = [];
  for (const { pgid } of parseLedgerEntries(buf.subarray(safeOffset, nextOffset).toString("utf8"), Date.now())) {
    if (pgid === process.pid || pgid === process.ppid || warnedPgids.has(pgid)) continue;
    if (isPgidAlive(pgid)) { warnedPgids.add(pgid); alivePgids.push(pgid); }
  }
  return alivePgids.length === 0
    ? { nextOffset }
    : { nextOffset, warning: `[dispatch: background process group PGID ${alivePgids.join(", ")} survived after bash exited and will be automatically terminated when this subagent task finishes.]` };
}

const DARWIN_PROCARGS_PERL = [
  "my $needle = <STDIN>; defined $needle or exit 0; chomp $needle;",
  "while (my $line = <STDIN>) {",
  "  chomp $line; my $pid = int($line); next if $pid <= 1;",
  '  my $mib = pack("i3", 1, 49, $pid); my $len = pack("Q", 0);',
  "  next if syscall(202, $mib, 3, 0, $len, 0, 0) != 0;",
  '  my $sz = unpack("Q", $len); next if $sz <= 4 || $sz > 1048576;',
  '  my $buf = "\\0" x $sz;',
  "  next if syscall(202, $mib, 3, $buf, $len, 0, 0) != 0;",
  '  my $actual = unpack("Q", $len); next if $actual <= 4;',
  "  my $raw = substr($buf, 4, $actual - 4); next if length($needle) > 0 && index($raw, $needle) < 0;",
  "  $raw =~ tr/\\0\\r\\n\\t/    /;",
  '  print "$pid\\t$raw\\n";',
  "}",
].join("\n");

function parsePsLine(line: string): ProcessRow | undefined {
  const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(\S+)\s*(.*)$/.exec(line);
  if (!match) return undefined;
  const parsedStart = Date.parse(match[5]!);
  return {
    pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), uid: Number(match[4]),
    startMs: Number.isFinite(parsedStart) ? parsedStart : undefined, comm: match[6]!, command: match[7] ?? "",
  };
}

function parseLsofField(cur: ProcessRow, tag: string, val: string): void {
  if (tag === "R") cur.ppid = Number(val);
  else if (tag === "g") cur.pgid = Number(val);
  else if (tag === "u") cur.uid = Number(val);
  else if (tag === "c") { cur.comm = val; cur.command = val; }
}

function parseLsofRows(output: string, fallbackUid: number): ProcessRow[] {
  const rows: ProcessRow[] = [];
  let cur: ProcessRow | undefined;
  for (const line of output.split("\n")) {
    if (line.length < 2) continue;
    const tag = line[0]!;
    const val = line.slice(1);
    if (tag === "p") {
      if (cur && cur.pid > 0 && cur.pgid > 0) rows.push(cur);
      cur = { pid: Number(val), ppid: 0, pgid: 0, uid: fallbackUid, startMs: undefined, comm: "", command: "" };
    } else if (cur) {
      parseLsofField(cur, tag, val);
    }
  }
  if (cur && cur.pid > 0 && cur.pgid > 0) rows.push(cur);
  return rows;
}

function runCommandAsync(bin: string, args: string[], input?: string): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    try {
      const child = input === undefined
        ? execFile(bin, args, { encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, maxBuffer: 64 * 1024 * 1024, timeout: 2_500 }, (err, stdout) => {
            resolve({ ok: !err, stdout: typeof stdout === "string" ? stdout : "" });
          })
        : spawn(bin, args, { stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, LC_ALL: "C" } });
      if (input === undefined || !("stdin" in child) || !child.stdin || !child.stdout) return;
      let out = "";
      const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* ignore */ } }, 2_500);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => { if (out.length < 64 * 1024 * 1024) out += chunk; });
      child.on("error", () => { clearTimeout(timer); resolve({ ok: false, stdout: out }); });
      child.on("close", (code) => { clearTimeout(timer); resolve({ ok: code === 0, stdout: out }); });
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    } catch {
      resolve({ ok: false, stdout: "" });
    }
  });
}

async function queryDarwinProcArgs(pids: number[], needle: string): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  if (pids.length === 0 || !existsSync("/usr/bin/perl")) return out;
  const { stdout } = await runCommandAsync("/usr/bin/perl", ["-e", DARWIN_PROCARGS_PERL], `${needle}\n${pids.join("\n")}\n`);
  for (const line of stdout.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab > 0) out.set(Number(line.slice(0, tab)), line.slice(tab + 1));
  }
  return out;
}

async function listDarwinSandboxProcessesAsync(cookieToken: string, hasLiveKnownPgids: boolean): Promise<ProcessRow[]> {
  const uid = process.getuid?.();
  if (uid === undefined || !existsSync("/usr/sbin/lsof")) return [];
  let cookieArgs = new Map<number, string>();
  if (existsSync("/usr/bin/pgrep")) {
    const { stdout: pidList } = await runCommandAsync("/usr/bin/pgrep", ["-u", String(uid)]);
    const pids = pidList.split("\n").map((s) => Number(s.trim())).filter((n) => n > 1);
    cookieArgs = await queryDarwinProcArgs(pids, cookieToken);
    if (!hasLiveKnownPgids && cookieArgs.size === 0) return [];
  }
  const { stdout } = await runCommandAsync("/usr/sbin/lsof", ["-n", "-P", "-u", String(uid), "-a", "-d", "cwd", "-F", "pRgnuc"]);
  if (stdout.length === 0) return [];
  const rows = parseLsofRows(stdout, uid);
  const fullArgs = await queryDarwinProcArgs(rows.map((r) => r.pid), "");
  for (const row of rows) row.command = fullArgs.get(row.pid) ?? cookieArgs.get(row.pid) ?? row.command;
  return rows;
}

let psUnavailable = false;

async function listUnixProcessesAsync(cookieToken: string, hasLiveKnownPgids: boolean): Promise<ProcessRow[]> {
  if (process.platform === "win32") return [];
  if (!psUnavailable) {
    const psBin = existsSync("/bin/ps") ? "/bin/ps" : "ps";
    const args = process.platform === "darwin"
      ? ["-axwwE", "-o", "pid=,ppid=,pgid=,uid=,lstart=,comm=,command="]
      : ["-axww", "-o", "pid=,ppid=,pgid=,uid=,lstart=,comm=,args="];
    const { ok, stdout } = await runCommandAsync(psBin, args);
    if (ok) return stdout.split("\n").map(parsePsLine).filter((row): row is ProcessRow => row !== undefined);
    if (process.platform === "darwin") psUnavailable = true;
  }
  return process.platform === "darwin" ? listDarwinSandboxProcessesAsync(cookieToken, hasLiveKnownPgids) : [];
}

function listUnixProcessesSync(): ProcessRow[] {
  if (process.platform === "win32") return [];
  const psBin = existsSync("/bin/ps") ? "/bin/ps" : "ps";
  try {
    const out = execFileSync(psBin, ["-axww", "-o", "pid=,ppid=,pgid=,uid=,lstart=,comm=,args="], {
      encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, maxBuffer: 32 * 1024 * 1024, timeout: 2_500,
    });
    return out.split("\n").map(parsePsLine).filter((row): row is ProcessRow => row !== undefined);
  } catch {
    const uid = process.getuid?.();
    if (process.platform !== "darwin" || uid === undefined || !existsSync("/usr/sbin/lsof")) return [];
    try {
      const out = execFileSync("/usr/sbin/lsof", ["-n", "-P", "-u", String(uid), "-a", "-d", "cwd", "-F", "pRgnuc"], {
        encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 2_500,
      });
      return parseLsofRows(out, uid);
    } catch (err) {
      const stdout = (err as { stdout?: unknown })?.stdout;
      return typeof stdout === "string" && stdout.length > 0 ? parseLsofRows(stdout, uid) : [];
    }
  }
}

function hasDirectChildren(rootPid: number): boolean {
  if (!existsSync("/usr/bin/pgrep")) return true;
  try {
    return execFileSync("/usr/bin/pgrep", ["-P", String(rootPid)], { encoding: "utf8", timeout: 1_000 }).trim().length > 0;
  } catch { return false; }
}

export function snapshotDescendantPgids(rootPid: number | undefined, guard: ExecutionGuard): void {
  if (process.platform === "win32" || rootPid === undefined || rootPid <= 1 || !hasDirectChildren(rootPid)) return;
  const childrenByPpid = new Map<number, ProcessRow[]>();
  for (const row of listUnixProcessesSync()) {
    const list = childrenByPpid.get(row.ppid) ?? [];
    list.push(row);
    childrenByPpid.set(row.ppid, list);
  }
  const now = Date.now();
  const queue = [rootPid];
  const visited = new Set<number>([rootPid]);
  while (queue.length > 0) {
    for (const child of childrenByPpid.get(queue.shift()!) ?? []) {
      if (visited.has(child.pid)) continue;
      visited.add(child.pid);
      queue.push(child.pid);
      if (child.pgid > 1) guard.descendantPgids.set(child.pgid, now);
    }
  }
}

function hasCookieEntry(entry: string, cookie: string): boolean {
  if (!entry.startsWith("PI_DISPATCH_COOKIE=")) return false;
  return entry.slice("PI_DISPATCH_COOKIE=".length).split(",").includes(cookie);
}

function scanLinuxProcCookiePids(cookie: string, currentUid: number, rowsByPid: Map<number, ProcessRow>): number[] {
  if (process.platform !== "linux" || !existsSync("/proc")) return [];
  let entries: string[];
  try { entries = readdirSync("/proc"); } catch { return []; }
  const matched: number[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const row = rowsByPid.get(Number(entry));
    if (!row || row.uid !== currentUid || row.pgid <= 1) continue;
    try {
      if (readFileSync(`/proc/${row.pid}/environ`, "utf8").split("\0").some((item) => hasCookieEntry(item, cookie))) matched.push(row.pgid);
    } catch { /* exited */ }
  }
  return matched;
}

function isSharedDaemonRow(row: ProcessRow, daemonNames: ReadonlySet<string>): boolean {
  const commBase = basename(row.comm).toLowerCase();
  const firstArg = basename(row.command.trim().split(/\s+/)[0] ?? "").toLowerCase();
  if (daemonNames.has(commBase) || daemonNames.has(firstArg)) return true;
  if ((commBase === "ssh" || firstArg === "ssh") && /(?:\s-M\b|\[mux\]|ControlMaster)/i.test(row.command)) return true;
  return /git\s+fsmonitor--daemon|GradleDaemon/i.test(row.command);
}

function readKnownPgids(guard: ExecutionGuard, reapAtMs: number): Map<number, number> {
  const candidates = new Map<number, number>(guard.descendantPgids);
  if (existsSync(guard.ledgerPath)) {
    try {
      for (const item of parseLedgerEntries(readFileSync(guard.ledgerPath, "utf8"), reapAtMs)) {
        candidates.set(item.pgid, Math.max(candidates.get(item.pgid) ?? 0, item.seenAtMs));
      }
    } catch { /* ignore */ }
  }
  return candidates;
}

function hasCookieInCommand(command: string, cookie: string): boolean {
  if (!command.includes("PI_DISPATCH_COOKIE=") || !command.includes(cookie)) return false;
  return /PI_DISPATCH_COOKIE=([^\s]+)/.exec(command)?.[1]?.split(",").includes(cookie) === true;
}

interface CollectCandidatesInput {
  knownPgids: Map<number, number>;
  cookie: string;
  rows: ProcessRow[];
  currentUid: number;
  reapAtMs: number;
  requireCookie: boolean;
}

function collectCandidatePgids(input: CollectCandidatesInput): Map<number, number> {
  const { knownPgids, cookie, rows, currentUid, reapAtMs, requireCookie } = input;
  const cookiePgids = new Set<number>();
  if (process.platform === "darwin") {
    for (const row of rows) {
      if (row.uid === currentUid && row.pgid > 1 && hasCookieInCommand(row.command, cookie)) cookiePgids.add(row.pgid);
    }
  } else if (process.platform === "linux") {
    for (const pgid of scanLinuxProcCookiePids(cookie, currentUid, new Map(rows.map((r) => [r.pid, r])))) {
      cookiePgids.add(pgid);
    }
  }
  const candidates = new Map<number, number>();
  if (!requireCookie) {
    for (const [pgid, seenAtMs] of knownPgids) candidates.set(pgid, seenAtMs);
  }
  for (const pgid of cookiePgids) {
    candidates.set(pgid, Math.max(knownPgids.get(pgid) ?? 0, reapAtMs));
  }
  return candidates;
}

interface ReapScope {
  currentUid: number;
  selfPgid: number | undefined;
  minStartMs: number;
  daemonNames: ReadonlySet<string>;
}

function isUnsafeMember(m: ProcessRow, scope: ReapScope, maxStartMs: number): boolean {
  if (m.uid !== scope.currentUid || m.pid === process.pid || m.pid === process.ppid) return true;
  if (scope.selfPgid !== undefined && m.pgid === scope.selfPgid) return true;
  if (isSharedDaemonRow(m, scope.daemonNames)) return true;
  return m.startMs !== undefined && (m.startMs < scope.minStartMs || m.startMs > maxStartMs);
}

function selectSafeTargetPgids(
  candidates: Map<number, number>,
  rows: ProcessRow[],
  base: { currentUid: number; createdAtMs: number; reapAtMs: number; daemonNames: ReadonlySet<string> },
): number[] {
  const { currentUid, createdAtMs, reapAtMs, daemonNames } = base;
  const selfPgid = rows.find((r) => r.pid === process.pid)?.pgid;
  const membersByPgid = new Map<number, ProcessRow[]>();
  for (const row of rows) {
    const list = membersByPgid.get(row.pgid) ?? [];
    list.push(row);
    membersByPgid.set(row.pgid, list);
  }
  const scope: ReapScope = { currentUid, selfPgid, minStartMs: createdAtMs - CONTINUITY_SKEW_MS, daemonNames };
  const targets: number[] = [];
  for (const [pgid, seenAtMs] of candidates) {
    if (pgid <= 1 || pgid === process.pid || pgid === process.ppid || pgid === selfPgid) continue;
    const members = membersByPgid.get(pgid);
    if (!members || members.length === 0) continue;
    const maxStartMs = Math.max(seenAtMs, reapAtMs) + CONTINUITY_SKEW_MS;
    if (!members.some((m) => isUnsafeMember(m, scope, maxStartMs))) targets.push(pgid);
  }
  return targets;
}

export function signalPgids(pgids: readonly number[], signal: NodeJS.Signals): void {
  for (const pgid of pgids) { try { process.kill(-pgid, signal); } catch { /* gone */ } }
}

/** Send SIGTERM (or custom initial signal) to a process group and escalate to SIGKILL after `graceMs`
 * if still alive (F29). */
export function terminateGroup(
  pgid: number,
  options: { graceMs?: number; alive?: () => boolean; beforeKill?: () => void; fallbackKill?: (sig: NodeJS.Signals) => void; signal?: NodeJS.Signals } = {},
): NodeJS.Timeout | undefined {
  const initialSignal = options.signal ?? "SIGTERM";
  const send = (sig: NodeJS.Signals): void => {
    if (process.platform !== "win32") {
      try {
        process.kill(-pgid, sig);
        return;
      } catch {
        // Group gone or not leader; try fallback handle if provided.
      }
    }
    try {
      options.fallbackKill?.(sig);
    } catch { /* already gone */ }
  };
  send(initialSignal);
  if (initialSignal === "SIGKILL") return undefined;
  const timer = setTimeout(() => {
    const stillAlive = options.alive ? options.alive() : isPgidAlive(pgid);
    if (!stillAlive) return;
    options.beforeKill?.();
    send("SIGKILL");
  }, options.graceMs ?? REAP_GRACE_MS);
  timer.unref?.();
  return timer;
}

/**
 * Terminate every process group the guarded run left behind (PGID ledger, descendant snapshot and
 * cookie scan), never touching this process, its parent, other users or shared daemons.
 * When `options.requireCookie` is true (stale crash/detached records, F17), a candidate group is
 * signaled only if at least one live member still carries `guard.cookie`.
 */
export async function reapOrphans(
  guard: ExecutionGuard | undefined,
  sharedDaemonNames: readonly string[] = DEFAULT_SHARED_DAEMON_NAMES,
  options?: { requireCookie?: boolean },
): Promise<number[]> {
  if (guard === undefined || process.platform === "win32") return [];
  if (guard.descendantPgids.size === 0 && initialLedgerOffset(guard.ledgerPath) === 0) return [];
  const currentUid = process.getuid?.();
  if (currentUid === undefined) return [];
  const reapAtMs = Date.now();
  const knownPgids = readKnownPgids(guard, reapAtMs);
  const hasLiveKnown = [...knownPgids.keys()].some((pgid) => pgid !== process.pid && pgid !== process.ppid && isPgidAlive(pgid));
  const rows = await listUnixProcessesAsync(guard.cookie, hasLiveKnown);
  const targets = rows.length === 0
    ? []
    : selectSafeTargetPgids(
        collectCandidatePgids({
          knownPgids, cookie: guard.cookie, rows, currentUid, reapAtMs, requireCookie: options?.requireCookie === true,
        }),
        rows,
        {
          currentUid, createdAtMs: guard.createdAtMs, reapAtMs, daemonNames: daemonNameSet(sharedDaemonNames),
        },
      );
  if (targets.length === 0) return [];
  signalPgids(targets, "SIGTERM");
  const deadline = Date.now() + REAP_GRACE_MS;
  let remaining = targets.filter((pgid) => isPgidAlive(pgid));
  while (remaining.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, REAP_POLL_MS));
    remaining = remaining.filter((pgid) => isPgidAlive(pgid));
  }
  if (remaining.length > 0) signalPgids(remaining, "SIGKILL");
  return targets;
}

type CleanupFn = () => void;
const EXIT_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const cleanupFns = new Set<CleanupFn>();
let installedHandlers: Map<NodeJS.Signals, () => void> | undefined;

function runCleanups(): void {
  for (const fn of [...cleanupFns]) {
    try { fn(); } catch { /* best effort on the way out */ }
  }
}

function onExitSignal(signal: NodeJS.Signals): void {
  runCleanups();
  // Only ours is listening: restore the default action (exit by that signal) after cleaning up.
  if (process.listenerCount(signal) === 1) {
    uninstallSignalHandlers();
    process.kill(process.pid, signal);
  }
}

function uninstallSignalHandlers(): void {
  for (const [signal, handler] of installedHandlers ?? []) process.removeListener(signal, handler);
  installedHandlers = undefined;
}

/**
 * Register a synchronous cleanup to run on SIGINT/SIGTERM/SIGHUP (and normal exit). One process
 * listener per signal however many runtimes register; the last unregister removes them.
 */
export function addSignalCleanup(fn: CleanupFn): () => void {
  cleanupFns.add(fn);
  if (installedHandlers === undefined && process.platform !== "win32") {
    installedHandlers = new Map(EXIT_SIGNALS.map((signal) => [signal, () => onExitSignal(signal)]));
    for (const [signal, handler] of installedHandlers) process.on(signal, handler);
    process.on("exit", runCleanups);
  }
  return () => {
    cleanupFns.delete(fn);
    if (cleanupFns.size > 0) return;
    uninstallSignalHandlers();
    process.removeListener("exit", runCleanups);
  };
}
