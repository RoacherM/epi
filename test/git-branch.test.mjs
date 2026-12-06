import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { readGitBranch } from "../dist/git-branch.js";

function git(cwd, args) {
  execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    stdio: "ignore",
  });
}

test("readGitBranch resolves main checkout, linked worktree, nested worktree, and detached HEAD (F08)", (t) => {
  const root = mkdtempSync(join(tmpdir(), "paco-git-branch-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-b", "trunk"]);
  writeFileSync(join(repo, "a.txt"), "hello\n");
  git(repo, ["add", "a.txt"]);
  git(repo, ["commit", "-m", "init"]);

  assert.equal(readGitBranch(repo), "trunk");

  // Sibling linked worktree
  const linked = join(root, "wt-feature");
  git(repo, ["worktree", "add", "-b", "feature-x", linked]);
  assert.equal(readGitBranch(linked), "feature-x");

  // Subdirectory inside linked worktree
  const nestedSub = join(linked, "sub", "deep");
  mkdirSync(nestedSub, { recursive: true });
  assert.equal(readGitBranch(nestedSub), "feature-x");

  // Worktree nested inside the main checkout: must read the worktree branch, not the outer checkout
  const innerWt = join(repo, "inner-wt");
  git(repo, ["worktree", "add", "-b", "nested-branch", innerWt]);
  assert.equal(readGitBranch(innerWt), "nested-branch");

  // Detached HEAD worktree returns 7-char sha
  const detached = join(root, "wt-detached");
  git(repo, ["worktree", "add", "--detach", detached, "HEAD"]);
  assert.match(readGitBranch(detached) ?? "", /^[0-9a-f]{7}$/);

  // Outside any git repository
  const plain = join(root, "plain");
  mkdirSync(plain, { recursive: true });
  assert.equal(readGitBranch(plain), undefined);
});
