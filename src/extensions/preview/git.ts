// Git reads for /review: argv arrays, machine output, no shell and no
// user-configured diff or textconv program. Path listings use -z so paths are literal, never quoted
// or re-encoded; blob reads use an explicit object name and never a path that could look like a
// flag. Status and index failures throw, so the page shows them instead of "no changes".
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface GitResult {
  ok: boolean;
  stdout: Buffer;
  error?: string;
}

function git(cwd: string, args: readonly string[]): GitResult {
  try {
    // core.fsmonitor=false keeps a user hook from running as a side effect of these reads.
    const stdout = execFileSync("git", ["-C", cwd, "-c", "core.fsmonitor=false", ...args], {
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_PAGER: "cat" },
    });
    return { ok: true, stdout };
  } catch (error) {
    const stderr = (error as { stderr?: Buffer })?.stderr;
    const message = stderr !== undefined && stderr.length > 0 ? stderr.toString("utf8").trim() : (error as Error).message;
    return { ok: false, stdout: Buffer.alloc(0), error: message };
  }
}

/** A file git reports as changed, split into the index side and the work-tree side. */
export interface GitChange {
  path: string;
  oldPath?: string;
  /** `X`: the index's status against HEAD (`.` unmodified). */
  indexStatus: string;
  /** `Y`: the work tree's status against the index (`.` unmodified). */
  worktreeStatus: string;
  untracked: boolean;
  unmerged: boolean;
}

/** The repository's top-level work tree, or undefined outside a git work tree (F18). */
export function gitRepoRoot(cwd: string): string | undefined {
  const result = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (!result.ok) return undefined;
  const root = result.stdout.toString("utf8").trim();
  return root === "" ? undefined : root;
}

export function isGitRepo(cwd: string): boolean {
  return gitRepoRoot(cwd) !== undefined;
}

/** `git status --porcelain=v2 -z`: one entry per path, renames keep their old path. Throws when git
 * itself fails, so a broken repository is not shown as "no changes". */
export function statusChanges(cwd: string): GitChange[] {
  const root = gitRepoRoot(cwd) ?? cwd;
  const result = git(root, ["status", "--porcelain=v2", "-z", "--untracked-files=all"]);
  if (!result.ok) throw new Error(`git status failed: ${result.error ?? "unknown error"}`);
  const fields = result.stdout.toString("utf8").split("\0");
  const changes: GitChange[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const line = fields[index]!;
    if (line === "") continue;
    const kind = line[0];
    if (kind === "?") {
      changes.push({ path: line.slice(2), indexStatus: ".", worktreeStatus: "?", untracked: true, unmerged: false });
      continue;
    }
    const parts = line.split(" ");
    const xy = parts[1] ?? "..";
    if (kind === "1") {
      changes.push({ path: parts.slice(8).join(" "), indexStatus: xy[0]!, worktreeStatus: xy[1]!, untracked: false, unmerged: false });
    } else if (kind === "2") {
      const oldPath = fields[index + 1] ?? "";
      index += 1;
      changes.push({ path: parts.slice(9).join(" "), oldPath, indexStatus: xy[0]!, worktreeStatus: xy[1]!, untracked: false, unmerged: false });
    } else if (kind === "u") {
      changes.push({ path: parts.slice(10).join(" "), indexStatus: xy[0]!, worktreeStatus: xy[1]!, untracked: false, unmerged: true });
    }
  }
  return changes;
}

export interface IndexBlob {
  oid: string;
  mode: string;
  /** More than one stage means an unresolved merge conflict. */
  stages: number;
}

/** The index's blob for each path, from `ls-files --stage -z` at the repository root. */
export function indexBlobs(cwd: string): Map<string, IndexBlob> {
  const root = gitRepoRoot(cwd) ?? cwd;
  const result = git(root, ["ls-files", "--stage", "-z"]);
  if (!result.ok) throw new Error(`git ls-files failed: ${result.error ?? "unknown error"}`);
  const blobs = new Map<string, IndexBlob>();
  for (const field of result.stdout.toString("utf8").split("\0")) {
    if (field === "") continue;
    const tab = field.indexOf("\t");
    if (tab < 0) continue;
    const [mode, oid, stage] = field.slice(0, tab).split(" ");
    if (mode === undefined || oid === undefined || stage === undefined) continue;
    const path = field.slice(tab + 1);
    const existing = blobs.get(path);
    if (existing === undefined) blobs.set(path, { oid, mode, stages: 1 });
    else existing.stages += 1;
  }
  return blobs;
}

export function readBlob(cwd: string, oid: string): Buffer | undefined {
  const result = git(cwd, ["cat-file", "blob", oid]);
  return result.ok ? result.stdout : undefined;
}

/** The file at HEAD, or undefined when it did not exist (a new file). */
export function headContent(cwd: string, path: string): Buffer | undefined {
  const result = git(cwd, ["cat-file", "blob", `HEAD:${path}`]);
  return result.ok ? result.stdout : undefined;
}

export type WorktreeReadResult =
  | { kind: "bytes"; bytes: Buffer }
  | { kind: "absent" }
  | { kind: "error"; code: string };

/** Read a work-tree file relative to the repository root, distinguishing ENOENT from read errors (F18). */
export function readWorktreeContent(repoRoot: string, path: string): WorktreeReadResult {
  try {
    return { kind: "bytes", bytes: readFileSync(join(repoRoot, path)) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return { kind: "absent" };
    return { kind: "error", code: code ?? "EIO" };
  }
}

/** The work-tree file as bytes, or undefined when it is gone or unreadable. */
export function worktreeContent(cwd: string, path: string): Buffer | undefined {
  const result = readWorktreeContent(cwd, path);
  return result.kind === "bytes" ? result.bytes : undefined;
}
