import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";

import { PacoConfigError } from "./errors.js";
import {
  resolveManifest,
  type ResolvedManifest,
} from "./manifest.js";
import { canonicalPath, isUnderOrEqual } from "./skill-discovery.js";

export type ProjectDiscovery = "disabled" | "none" | "ignored" | "loaded";

export interface ProjectManifestCandidate {
  root: string;
  manifestPath: string;
}

export interface ProjectManifestState {
  root: string;
  path: string;
  trusted: boolean;
  loaded: boolean;
}

export interface ProjectResolution {
  discovery: ProjectDiscovery;
  state: ProjectManifestState | undefined;
  manifest: ResolvedManifest | undefined;
}

export interface ResolveProjectOptions {
  cwd: string;
  agentDir: string;
  globalManifestPath: string;
  noProject: boolean;
  trustOverride: boolean | undefined;
}

export function findNearestProjectManifest(
  cwd: string,
  globalManifestPath: string,
): ProjectManifestCandidate | undefined {
  let current = realpathSync.native(cwd);
  const excludedManifest = canonicalPath(globalManifestPath);

  while (true) {
    const manifestPath = join(current, ".paco", "paco.json");
    if (canonicalPath(manifestPath) !== excludedManifest && existsSync(manifestPath)) {
      return { root: current, manifestPath };
    }

    const parent = dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

export interface ProjectTrustEntry {
  path: string;
  decision: boolean;
}

export function readProjectTrustEntry(
  agentDir: string,
  cwd: string,
): ProjectTrustEntry | null {
  const trustPath = join(agentDir, "trust.json");
  if (!existsSync(trustPath)) {
    return null;
  }
  try {
    return new ProjectTrustStore(agentDir).getEntry(cwd);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new PacoConfigError(`failed to resolve project trust: ${detail}`);
  }
}

/**
 * The trust store's raw decision for `cwd`: true/false once someone has decided, null when no one
 * has (yet). The store walks up from `cwd`, so it finds a decision saved for the project root (the
 * first-run prompt, TUI v2 `/trust`) and one saved for a subfolder (classic Pi `/trust` saves the
 * session cwd). Skips even opening the store when trust.json does not exist, so an unknown project
 * never causes Paco's agentDir to be created.
 */
export function readProjectTrustDecision(
  agentDir: string,
  cwd: string,
): boolean | null {
  return readProjectTrustEntry(agentDir, cwd)?.decision ?? null;
}

/**
 * Trust decision for a specific discovered project Manifest at `projectRoot` (F22).
 * Accepts:
 * - an explicit decision for `projectRoot` itself or a subfolder inside it;
 * - an inherited `true` from an ancestor folder that has NO `.paco/paco.json` of its own
 *   ("Trust parent folder" subtree choice).
 * Refuses to inherit `true` from an ancestor that is itself a different Paco project (has its own
 * `.paco/paco.json`, excluding `globalManifestPath`), returning `null` (undecided) instead.
 */
export function readProjectTrustDecisionForManifest(
  agentDir: string,
  cwd: string,
  projectRoot: string,
  globalManifestPath: string,
): boolean | null {
  const entry = readProjectTrustEntry(agentDir, cwd);
  if (entry === null || !entry.decision) {
    return entry?.decision ?? null;
  }
  const canonicalEntry = canonicalPath(entry.path);
  const canonicalRoot = canonicalPath(projectRoot);
  if (isUnderOrEqual(canonicalEntry, canonicalRoot)) {
    return true;
  }
  const ancestorManifest = join(canonicalEntry, ".paco", "paco.json");
  if (
    canonicalPath(ancestorManifest) !== canonicalPath(globalManifestPath) &&
    existsSync(ancestorManifest)
  ) {
    return null;
  }
  return true;
}

/**
 * Whether a child may load the project Manifest its own `cwd` sits in. The parent's trust decision
 * counts only for the project it was made for: the child's nearest Manifest must be that same root.
 * Any other cwd resolves untrusted, and the child never reads `trust.json` itself (hard rule 2).
 *
 * This is what keeps `task({ cwd: "../B" })` from loading an untrusted project B when the parent
 * was started in a trusted project A (review pack A P1).
 */
export function childProjectTrust(
  parentProjectRoot: string | undefined,
  parentTrusted: boolean,
  cwd: string,
  globalManifestPath: string,
): boolean {
  if (!parentTrusted || parentProjectRoot === undefined) {
    return false;
  }
  const candidate = findNearestProjectManifest(cwd, globalManifestPath);
  if (candidate === undefined) {
    return false;
  }
  // `candidate.root` is realpath'd; canonicalize the parent's too, so a symlinked tmpdir compares
  // equal to the path a caller happened to build.
  try {
    return realpathSync(parentProjectRoot) === candidate.root;
  } catch {
    return parentProjectRoot === candidate.root;
  }
}

export function resolveProjectManifest(
  options: ResolveProjectOptions,
): ProjectResolution {
  if (options.noProject) {
    return { discovery: "disabled", state: undefined, manifest: undefined };
  }

  const candidate = findNearestProjectManifest(
    options.cwd,
    options.globalManifestPath,
  );
  if (candidate === undefined) {
    return { discovery: "none", state: undefined, manifest: undefined };
  }

  const trusted = options.trustOverride ??
    readProjectTrustDecisionForManifest(
      options.agentDir,
      options.cwd,
      candidate.root,
      options.globalManifestPath,
    ) === true;

  if (!trusted) {
    return {
      discovery: "ignored",
      state: {
        root: candidate.root,
        path: candidate.manifestPath,
        trusted: false,
        loaded: false,
      },
      manifest: undefined,
    };
  }

  const manifest = resolveManifest(candidate.manifestPath, "project");
  return {
    discovery: "loaded",
    state: {
      root: candidate.root,
      path: candidate.manifestPath,
      trusted: true,
      loaded: true,
    },
    manifest,
  };
}
