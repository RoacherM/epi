// Auto-discovery of skill roots beyond the Manifest. Exactly three fixed
// directories are ever consulted -- never a project's .agents/skills (not a location the user chose
// for Paco). None of them may resolve into, or contain, Paco's state directory (<PACO_HOME>/state:
// auth, sessions, model catalog, settings). A missing directory is skipped, not an error.
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

import { PacoConfigError } from "./errors.js";
import type { DiscoveredSkillProvenance, ResolvedResource } from "./manifest.js";
import { resolveHomeDir } from "./paths.js";

export interface DiscoverSkillRootsOptions {
  /** Same environment `resolvePacoPaths`/`resolveAssembly` were given; HOME here (when set) is
   * honored instead of the real `os.homedir()` so tests never touch the real user's home. */
  environment: NodeJS.ProcessEnv;
  pacoHome: string;
  /** `<pacoHome>/state`, the directory where Paco keeps its runtime state (auth, sessions, model
   * catalog, settings). It is not a skills location: a discovered root resolving inside it or to
   * one of its ancestors (e.g. a project's `.paco/skills` symlinked to it or to `<pacoHome>`) is
   * rejected, not silently skipped. */
  agentDir: string;
  /** The trusted project's root (ProjectManifestState.root), or undefined when there is no
   * trusted project for this run -- the same gate `.paco/paco.json` itself uses. */
  trustedProjectRoot: string | undefined;
}

/** Resolves `dir` to a canonical, existing directory path, or undefined if it doesn't exist, isn't
 * a directory, or can't be resolved (a dangling symlink) -- never throws. */
function canonicalDirectory(dir: string): string | undefined {
  if (!existsSync(dir)) {
    return undefined;
  }
  try {
    const canonical = realpathSync.native(dir);
    return statSync(canonical).isDirectory() ? canonical : undefined;
  } catch {
    return undefined;
  }
}

/** Canonical form of `path` even when it doesn't exist yet: realpath of the deepest existing
 * ancestor plus the rest. On macOS /tmp and /var are symlinks into /private, so comparing a
 * realpath'd candidate against a literal path would miss a match. `.native` (here and in
 * canonicalDirectory) returns the on-disk case: plain realpathSync keeps the caller's case, so on a
 * case-insensitive filesystem `~/.PACO/state` would not compare equal to `~/.paco/state`. */
export function canonicalPath(path: string): string {
  const suffix: string[] = [];
  let current = resolve(path);
  while (true) {
    try {
      return join(realpathSync.native(current), ...suffix);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "EPERM" && code !== "EACCES") {
        throw error;
      }
      const parent = dirname(current);
      if (parent === current) {
        return resolve(path);
      }
      suffix.unshift(basename(current));
      current = parent;
    }
  }
}

interface DiscoveryCandidate {
  dir: string;
  provenance: DiscoveredSkillProvenance;
  source: ResolvedResource["source"];
}

export function isUnderOrEqual(canonicalPath: string, ancestor: string): boolean {
  // The filesystem root already ends in a separator; appending another would never match.
  const prefix = ancestor.endsWith(sep) ? ancestor : `${ancestor}${sep}`;
  return canonicalPath === ancestor || canonicalPath.startsWith(prefix);
}

/** Paco never auto-discovers skills inside its own state directory, even through a symlink a
 * project or ~/.agents/skills happens to contain. Rejected outright (the same way an invalid
 * Manifest path fails, not silently skipped like a merely-missing directory):
 * - a root inside the state directory (e.g. a project's `.paco/skills -> <PACO_HOME>/state/sessions`);
 * - a root that contains it (e.g. `.paco/skills -> <PACO_HOME>` or `~/.agents/skills -> ~`), since
 *   the skill loader recurses into subdirectories. `stateDir` is canonical (see canonicalPath). */
function assertNotStatePath(declaredDir: string, canonical: string, stateDir: string): void {
  if (isUnderOrEqual(canonical, stateDir)) {
    throw new PacoConfigError(
      `${declaredDir}: resolves to ${canonical}, inside Paco's state directory -- Paco never auto-discovers skills there, even via a symlink`,
    );
  }
  if (isUnderOrEqual(stateDir, canonical)) {
    throw new PacoConfigError(
      `${declaredDir}: resolves to ${canonical}, which contains Paco's state directory at ${stateDir} -- Paco never auto-discovers skills there, even via a symlink`,
    );
  }
}

export function discoverSkillRoots(
  options: DiscoverSkillRootsOptions,
): ResolvedResource[] {
  const home = resolveHomeDir(options.environment);
  const candidates: DiscoveryCandidate[] = [
    { dir: join(home, ".agents", "skills"), provenance: "agents", source: "global" },
    { dir: join(options.pacoHome, "skills"), provenance: "paco", source: "global" },
    ...(options.trustedProjectRoot === undefined
      ? []
      : [{ dir: join(options.trustedProjectRoot, ".paco", "skills"), provenance: "project" as const, source: "project" as const }]),
  ];
  // Canonicalized the same way every candidate is below.
  const stateDir = canonicalPath(options.agentDir);

  const roots: ResolvedResource[] = [];
  for (const candidate of candidates) {
    const canonical = canonicalDirectory(candidate.dir);
    if (canonical === undefined) {
      continue;
    }
    assertNotStatePath(candidate.dir, canonical, stateDir);
    roots.push({
      kind: "skill",
      value: canonical,
      source: candidate.source,
      declaredIn: candidate.dir,
      discovered: candidate.provenance,
    });
  }
  return roots;
}
