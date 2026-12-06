// Comparison sources for /review: the session's own change ledger, and
// git's Index → Working Tree / HEAD → Index. The source is always explicit; no path is relabelled
// as "the agent's change" when it might have come from a shell command or another program.
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { relative } from "node:path";

import { changedFiles } from "./changes.js";
import { MAX_TEXT_BYTES } from "./files.js";
import { gitRepoRoot, headContent, indexBlobs, readBlob, readWorktreeContent, statusChanges } from "./git.js";
import type { ChangeLedger } from "./ledger.js";

export type ReviewSourceKind = "changes" | "unstaged" | "staged";

export type ReviewStatus = "new" | "modified" | "deleted" | "renamed" | "binary" | "unreadable" | "conflict";

export interface ReviewFile {
  source: ReviewSourceKind;
  /** Path as shown, relative to the working directory. */
  path: string;
  oldPath?: string;
  status: ReviewStatus;
  oldText?: string;
  newText?: string;
  /** Content hashes of the raw bytes on each side; empty string means that side is absent. */
  oldHash: string;
  newHash: string;
  /** Why a side has no text (binary, too large, not read), shown instead of an empty diff. */
  note?: string;
}

function hash(bytes: Buffer | undefined): string {
  if (bytes === undefined) return "";
  return createHash("sha256").update(bytes).digest("hex").slice(0, 16);
}

/** A NUL byte in the first 8 KiB is git's own binary heuristic. */
function looksBinary(bytes: Buffer | undefined): boolean {
  return bytes !== undefined && bytes.subarray(0, 8000).includes(0);
}

function decode(bytes: Buffer | undefined): string | undefined {
  return bytes === undefined ? undefined : bytes.toString("utf8");
}

interface FileSides {
  oldBytes: Buffer | undefined;
  newBytes: Buffer | undefined;
  unmerged?: boolean;
  note?: string;
}

function buildFile(source: ReviewSourceKind, path: string, oldPath: string | undefined, sides: FileSides): ReviewFile {
  const { oldBytes, newBytes } = sides;
  const file: ReviewFile = {
    source,
    path,
    ...(oldPath === undefined || oldPath === "" ? {} : { oldPath }),
    status: "modified",
    oldHash: hash(oldBytes),
    newHash: hash(newBytes),
  };
  if (sides.unmerged === true) {
    file.status = "conflict";
    file.note = "unresolved merge conflict; the index has more than one stage";
    return file;
  }
  if (sides.note !== undefined) {
    file.status = "unreadable";
    file.note = sides.note;
    return file;
  }
  if (looksBinary(oldBytes) || looksBinary(newBytes)) {
    file.status = "binary";
    file.note = "binary file; no text diff is shown";
    return file;
  }
  if ((oldBytes?.length ?? 0) > MAX_TEXT_BYTES || (newBytes?.length ?? 0) > MAX_TEXT_BYTES) {
    file.status = "unreadable";
    file.note = `larger than ${Math.round(MAX_TEXT_BYTES / (1024 * 1024))} MB; not loaded`;
    return file;
  }
  if (oldPath !== undefined && oldPath !== "" && oldPath !== path) file.status = "renamed";
  else if (oldBytes === undefined) file.status = "new";
  else if (newBytes === undefined) file.status = "deleted";
  const oldText = decode(oldBytes);
  const newText = decode(newBytes);
  if (oldText !== undefined) file.oldText = oldText;
  if (newText !== undefined) file.newText = newText;
  return file;
}

function displayPath(cwd: string, path: string): string {
  const rel = relative(cwd, path);
  return rel && !rel.startsWith("..") ? rel : path;
}

/** The files the session's ledger recorded, against their current content on disk. */
function ledgerFiles(ledger: ChangeLedger, cwd: string): ReviewFile[] {
  const files: ReviewFile[] = [];
  for (const change of changedFiles(ledger, "session")) {
    const before = change.before;
    if (before.kind === "not-kept") {
      files.push({
        source: "changes",
        path: displayPath(cwd, change.path),
        status: "unreadable",
        oldHash: "",
        newHash: "",
        note: `no copy from before the change: the file was ${before.reason}`,
      });
      continue;
    }
    let newBytes: Buffer | undefined;
    let note: string | undefined;
    try {
      if (statSync(change.path).size > MAX_TEXT_BYTES) note = "larger than 4 MB now; not loaded";
      else newBytes = readFileSync(change.path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      note = code === "ENOENT" ? "not on disk now" : `could not read file (${code ?? "EIO"})`;
    }
    const oldBytes = before.kind === "text" ? Buffer.from(before.text, "utf8") : undefined;
    files.push(buildFile("changes", displayPath(cwd, change.path), undefined, { oldBytes, newBytes, ...(note === undefined ? {} : { note }) }));
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

function gitFiles(kind: "unstaged" | "staged", repoRoot: string): ReviewFile[] {
  const blobs = indexBlobs(repoRoot);
  const files: ReviewFile[] = [];
  for (const change of statusChanges(repoRoot)) {
    const staged = change.indexStatus !== "." || change.unmerged;
    if (kind === "staged" ? !staged : !(change.worktreeStatus !== "." || change.untracked || change.unmerged)) continue;
    if (kind === "unstaged" && change.unmerged) continue; // conflicts belong to the staged view
    const indexEntry = blobs.get(change.path);
    const oldBytes = kind === "staged"
      ? headContent(repoRoot, change.oldPath ?? change.path)
      : (indexEntry === undefined ? undefined : readBlob(repoRoot, indexEntry.oid));
    let newBytes: Buffer | undefined;
    let note: string | undefined;
    if (kind === "staged") {
      newBytes = indexEntry === undefined ? undefined : readBlob(repoRoot, indexEntry.oid);
    } else {
      const read = readWorktreeContent(repoRoot, change.path);
      if (read.kind === "bytes") newBytes = read.bytes;
      else if (read.kind === "error") note = `could not read work-tree file (${read.code})`;
    }
    // A rename is only a rename on the staged side (HEAD -> index). The unstaged side compares the
    // index path with the work tree, so it is a modify, not a rename.
    files.push(buildFile(kind, change.path, kind === "staged" ? change.oldPath : undefined, {
      oldBytes,
      newBytes,
      ...(change.unmerged ? { unmerged: true } : {}),
      ...(note === undefined ? {} : { note }),
    }));
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

export interface LoadReviewOptions {
  ledger: ChangeLedger;
  cwd: string;
}

/** Load the chosen comparison. Returns an empty list (not an error) when git is absent; callers that
 * care can tell the two apart with isGitRepo. */
export function loadReview(kind: ReviewSourceKind, options: LoadReviewOptions): ReviewFile[] {
  if (kind === "changes") return ledgerFiles(options.ledger, options.cwd);
  const repoRoot = gitRepoRoot(options.cwd);
  if (repoRoot === undefined) return [];
  return gitFiles(kind, repoRoot);
}
