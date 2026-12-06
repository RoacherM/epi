// The current git branch, read from HEAD without invoking git (used by the app header and /trace).
import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

function resolveGitDir(dir: string): string | undefined {
  const dotGit = join(dir, ".git");
  try {
    const stat = statSync(dotGit);
    if (stat.isDirectory()) return dotGit;
    if (!stat.isFile()) return undefined;
    const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
    return match ? resolve(dir, match[1]!.trim()) : undefined;
  } catch {
    return undefined;
  }
}

export function readGitBranch(cwd: string): string | undefined {
  for (let dir = cwd; ; dir = dirname(dir)) {
    const gitDir = resolveGitDir(dir);
    if (gitDir !== undefined) {
      try {
        const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
        return head.startsWith("ref: refs/heads/") ? head.slice("ref: refs/heads/".length) : head.slice(0, 7);
      } catch {
        return undefined;
      }
    }
    if (dirname(dir) === dir) return undefined;
  }
}
