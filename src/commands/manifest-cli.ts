// `paco install/remove/uninstall/list/config`: every one of these reads or
// writes a Manifest (~/.paco/paco.json, or the project's .paco/paco.json with -l) through the existing
// manifest code (../manifest.ts), never through Pi's own settings.json or package manager --
// Rules/Skills/Extensions are declared by the Manifest alone.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { parseTrustFlags } from "../args.js";
import { PacoArgumentError, PacoConfigError } from "../errors.js";
import {
  BUILT_IN_EXTENSION_NAMES,
  BUILT_IN_EXTENSIONS,
  resolveManifest,
  type BuiltInExtensionName,
  type ResolvedManifest,
  type ResourceSource,
} from "../manifest.js";
import { resolvePacoPaths } from "../paths.js";
import { findNearestProjectManifest, readProjectTrustDecisionForManifest } from "../project.js";
import { discoverSkillRoots } from "../skill-discovery.js";

interface ManifestTarget {
  path: string;
  source: ResourceSource;
}

function globalTarget(): ManifestTarget {
  return { path: resolvePacoPaths(process.env).globalManifest, source: "global" };
}

/** `-l`: the project Manifest for the current directory. Unlike run-time discovery (project.ts),
 * this does not walk up to an ancestor -- "local" means "here", so `paco install -l` can create a
 * project's first Manifest in the directory the user is standing in. */
function projectTarget(cwd: string): ManifestTarget {
  return { path: join(cwd, ".paco", "paco.json"), source: "project" };
}

/**
 * The rule (DEVELOPMENT.md §8.2 rule 1, `paco list`'s own check below): a project's `.paco/paco.json`
 * is only read when the project is trusted -- `resolveManifest` itself just resolves declared paths,
 * it doesn't execute any Rule/Skill/Extension, but reading an untrusted project's file at all (its
 * declared paths, its JSON) is exactly what an untrusted project must not get to influence. This
 * mirrors that same check for `-l` install/remove/config, and Pi's own requirement that
 * project-scope package/config commands need `--approve` (package-manager-cli.js's
 * `writesProjectPackageConfig`/`isProjectTrusted` checks): an explicit `--approve`/`--no-approve`
 * overrides the saved decision for this run only (never persisted, same as `resolveProjectManifest`
 * in project.ts); otherwise the last decision from `paco --approve`/`/trust` applies.
 */
export function assertProjectTrustedFor(cwd: string, approveOverride: boolean | undefined): void {
  const paths = resolvePacoPaths(process.env);
  const trusted = approveOverride ??
    readProjectTrustDecisionForManifest(paths.agentDir, cwd, cwd, paths.globalManifest) === true;
  if (trusted) return;
  const manifestPath = projectTarget(cwd).path;
  if (approveOverride === false) {
    // The user just said --no-approve; suggesting "use --approve" here would be self-contradictory.
    throw new PacoArgumentError(`Project (${manifestPath}): refused by --no-approve`);
  }
  // Same line `paco list` prints for an untrusted project Manifest (runListCommand, below).
  throw new PacoArgumentError(`Project (${manifestPath}): not trusted -- not read (paco --approve or /trust)`);
}

function detectIndent(raw: string): string {
  const match = /\n([ \t]+)\S/.exec(raw);
  return match ? match[1]! : "  ";
}

function readManifestJson(path: string): { indent: string; json: Record<string, unknown> } {
  if (!existsSync(path)) {
    return { indent: "  ", json: { version: 1 } };
  }
  const raw = readFileSync(path, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new PacoConfigError(`${path}: invalid JSON: ${detail}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new PacoConfigError(`${path}: manifest must be a JSON object`);
  }
  return { indent: detectIndent(raw), json: parsed as Record<string, unknown> };
}

/** Writes the mutated manifest, preserving the file's existing indent, then re-validates it through
 * the real manifest loader (manifest.ts) -- the same checks every `paco` run applies. An invalid
 * result is never left on disk: the previous content (or no file, if there wasn't one) is restored
 * and the validation error re-thrown. */
function writeManifest(
  target: ManifestTarget,
  mutate: (json: Record<string, unknown>) => Record<string, unknown>,
): ResolvedManifest {
  const before = existsSync(target.path) ? readFileSync(target.path, "utf8") : undefined;
  const { indent, json } = readManifestJson(target.path);
  const next = mutate(json);
  mkdirSync(dirname(target.path), { recursive: true });
  writeFileSync(target.path, `${JSON.stringify(next, null, indent)}\n`);
  try {
    return resolveManifest(target.path, target.source);
  } catch (error) {
    if (before === undefined) rmSync(target.path, { force: true });
    else writeFileSync(target.path, before);
    throw error;
  }
}

function extensionsOf(json: Record<string, unknown>): string[] {
  return Array.isArray(json.extensions) ? json.extensions.filter((entry): entry is string => typeof entry === "string") : [];
}

/** A parsed `npm:`/`git:` source, ready for a real existence check. */
export type ParsedInstallSource = { type: "npm"; spec: string } | { type: "git"; url: string };

/**
 * Checks that a parsed `npm:`/`git:` source actually resolves, throwing with why not. The default
 * (real) implementation shells out to `npm view -- <spec> version` / `git ls-remote -- <url>` -- the
 * same kind of check Pi's own package manager runs to resolve these source kinds
 * (package-manager.js's getLatestNpmVersion/installGit) -- rather than reusing Pi's public
 * `DefaultPackageManager` here, whose temporary-scope resolution is a much bigger hammer (it
 * actually downloads/clones into the shared extension cache as a side effect) and, like this check,
 * has nothing to test against without live network. `runInstallCommand`'s `checkSourceExists` option
 * lets tests substitute a fake result instead of shelling out at all. */
export type SourceExistenceChecker = (source: ParsedInstallSource) => Promise<void>;

/** Mirrors Pi's own NETWORK_TIMEOUT_MS (package-manager.js's getLatestNpmVersion): without a
 * timeout, a dead host or a private/blocked repo hangs the command for as long as the OS takes to
 * give up (routinely a minute or more), and there's no way to answer a credential prompt anyway. */
const NETWORK_CHECK_TIMEOUT_MS = 10_000;

interface CommandCheckResult {
  ok: boolean;
  /** The command itself couldn't be found/started (ENOENT etc.), as opposed to running and failing --
   * "npm package not found" is actively misleading when the real problem is "npm isn't installed". */
  missing: boolean;
  stderr: string;
}

function runCheckCommand(command: string, args: readonly string[], timeoutMs: number): Promise<CommandCheckResult> {
  return new Promise((resolvePromise) => {
    let settled = false;
    let stderr = "";
    const finish = (result: CommandCheckResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(result);
    };
    const child = spawn(command, [...args], {
      stdio: ["ignore", "ignore", "pipe"],
      // Without this, git prompting for credentials on a private or missing repo would hang until
      // the timeout below anyway, but with a dangling prompt nothing running non-interactively could
      // ever answer; npm's `view` has no equivalent prompt, so this is a no-op there.
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ ok: false, missing: false, stderr: `timed out after ${timeoutMs}ms waiting for ${command}` });
    }, timeoutMs);
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.on("error", (error: NodeJS.ErrnoException) => finish({ ok: false, missing: error.code === "ENOENT", stderr: error.message }));
    child.on("close", (code) => finish({ ok: code === 0, missing: false, stderr: stderr.trim() }));
  });
}

/**
 * Argument-injection guard: a source starting with `-` would be read as a flag by `git ls-remote`/
 * `npm view` if it ever reached them unguarded -- a reviewer reproduced `git:--upload-pack=...`
 * running an arbitrary command via a malicious upload-pack. `--` immediately before the source in
 * the actual command (below) is the first line of defense; rejecting it here, before any command
 * ever runs, is the second, and catches it even if a future change to the URL-building in
 * `parseGitSpec` ever passed something through unprefixed.
 */
function assertNotFlagLike(value: string, label: string): void {
  if (value.startsWith("-")) {
    throw new PacoArgumentError(`${label} looks like a command-line flag, not a source: ${value}`);
  }
}

async function defaultCheckSourceExists(
  source: ParsedInstallSource,
  options?: { offline?: boolean; timeoutMs?: number },
): Promise<void> {
  if (isOffline() || options?.offline === true) return;
  const timeoutMs = options?.timeoutMs ?? NETWORK_CHECK_TIMEOUT_MS;
  if (source.type === "npm") {
    const result = await runCheckCommand("npm", ["view", "--", source.spec, "version"], timeoutMs);
    if (result.missing) throw new PacoArgumentError("npm is not on PATH; cannot verify the package exists");
    if (!result.ok) {
      throw new PacoArgumentError(`npm package not found: ${source.spec}${result.stderr ? `\n${result.stderr}` : ""}`);
    }
    return;
  }
  const result = await runCheckCommand("git", ["ls-remote", "--", source.url], timeoutMs);
  if (result.missing) throw new PacoArgumentError("git is not on PATH; cannot verify the repository exists");
  if (!result.ok) {
    throw new PacoArgumentError(`git repository not reachable: ${source.url}${result.stderr ? `\n${result.stderr}` : ""}`);
  }
}

/** Mirrors Pi's own `isOfflineModeEnabled` (package-manager.js): PI_OFFLINE (here always PACO_OFFLINE's
 * value, src/pi-env.ts) disables every
 * network-backed resolution Pi does, including this same kind of npm/git existence check, so
 * `paco install` skips it here too instead of failing on a check nothing intends to satisfy. */
function isOffline(): boolean {
  const value = process.env.PI_OFFLINE;
  return value === "1" || value?.toLowerCase() === "true" || value?.toLowerCase() === "yes";
}

/** Mirrors Pi's splitRef (utils/git.js, not exported): finds an `@ref` suffix pinning a
 * branch/tag/commit in each of Pi's three git source shapes -- scp-like (`git@host:path@ref`), an
 * explicit-scheme URL (`scheme://host/path@ref`), and a bare host/path (`host/path@ref`). The
 * separator is `@`, not `#` (a reviewer caught the earlier version splitting on the wrong
 * character -- `git:github.com/user/repo@v1` would have checked the unreachable
 * ".../repo@v1" instead of ".../repo"). Only the repo part is used for the reachability check below;
 * the ref itself isn't checked (we only promise the repo is reachable). */
function splitPathAtRef(pathWithMaybeRef: string): { repoPath: string; ref: string } | undefined {
  const refSeparator = pathWithMaybeRef.indexOf("@");
  if (refSeparator < 0) return undefined;
  const repoPath = pathWithMaybeRef.slice(0, refSeparator);
  const ref = pathWithMaybeRef.slice(refSeparator + 1);
  return repoPath && ref ? { repoPath, ref } : undefined;
}

function splitGitRef(url: string): { repo: string; ref?: string } {
  const scpLikeMatch = /^git@([^:]+):(.+)$/.exec(url);
  if (scpLikeMatch) {
    const split = splitPathAtRef(scpLikeMatch[2] ?? "");
    return split ? { repo: `git@${scpLikeMatch[1] ?? ""}:${split.repoPath}`, ref: split.ref } : { repo: url };
  }
  if (url.includes("://")) {
    try {
      const parsed = new URL(url);
      const split = splitPathAtRef(parsed.pathname.replace(/^\/+/, ""));
      if (!split) return { repo: url };
      parsed.pathname = `/${split.repoPath}`;
      return { repo: parsed.toString().replace(/\/$/, ""), ref: split.ref };
    } catch {
      return { repo: url };
    }
  }
  const slashIndex = url.indexOf("/");
  if (slashIndex < 0) return { repo: url };
  const host = url.slice(0, slashIndex);
  const split = splitPathAtRef(url.slice(slashIndex + 1));
  return split ? { repo: `${host}/${split.repoPath}`, ref: split.ref } : { repo: url };
}

const GIT_URL_SCHEMES = new Set(["https:", "http:", "ssh:", "git:"]);

/** Rejects a path Pi's own buildGitSource (utils/git.js) would also reject: too few segments (needs
 * at least an org/repo), or an unsafe part (a `..` segment, or -- encoded or not -- a null byte or
 * backslash). */
function hasInvalidGitPath(path: string): boolean {
  const normalized = path.replace(/\.git$/, "").replace(/^\/+|\/+$/g, "");
  const segments = normalized.split("/").filter((segment) => segment.length > 0);
  if (segments.length < 2) return true;
  let decoded: string;
  try {
    decoded = decodeURIComponent(normalized);
  } catch {
    return true;
  }
  return [normalized, decoded].some((candidate) => candidate.includes("\0") || candidate.includes("\\") || candidate.split("/").includes(".."));
}

/**
 * Parses and validates a `git:<spec>` source (the part after the `git:` prefix), scoped to the
 * shapes Paco's own docs show: a bare `host/path`, an explicit
 * `https/http/ssh/git` URL, or `git@host:path` scp syntax, each optionally with an `@ref`. Mirrors
 * the structural checks Pi's own parseGitUrl/buildGitSource (utils/git.js, not exported) apply --
 * host present (a dot, or "localhost", for the bare form), only those four schemes, at least an
 * org/repo path, no unsafe path parts -- so a spec Pi's own loader would reject at `paco` startup is
 * caught here first, before it's ever written to the Manifest, instead of surfacing as a confusing
 * "not reachable" from a mis-built check URL (or, worse, silently written and failing only on the
 * next `paco` run). This is a deliberate subset: it doesn't replicate parseGitUrl's
 * hosted-git-info-based shorthand (an unprefixed "user/repo" resolving to GitHub, bitbucket
 * detection, and the like), since Paco's own git: examples always give an explicit host.
 */
function parseGitSpec(spec: string): { url: string } {
  const { repo } = splitGitRef(spec);
  assertNotFlagLike(repo, "git repository");
  const scpLikeMatch = /^git@([^:@/]+):(.+)$/.exec(repo);
  if (scpLikeMatch) {
    const host = scpLikeMatch[1]!;
    if (!host || hasInvalidGitPath(scpLikeMatch[2]!)) {
      throw new PacoArgumentError(`git source is not a valid repository: git:${spec}`);
    }
    return { url: repo };
  }
  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(repo);
  if (schemeMatch) {
    if (!GIT_URL_SCHEMES.has(schemeMatch[1]!.toLowerCase() + ":")) {
      throw new PacoArgumentError(
        `git source uses an unsupported scheme (${schemeMatch[1]}:); only https, http, ssh, and git are accepted: git:${spec}`,
      );
    }
    let parsed: URL;
    try {
      parsed = new URL(repo);
    } catch {
      throw new PacoArgumentError(`git source is not a valid URL: git:${spec}`);
    }
    if (!parsed.hostname || hasInvalidGitPath(parsed.pathname)) {
      throw new PacoArgumentError(`git source is not a valid repository: git:${spec}`);
    }
    return { url: repo };
  }
  const slashIndex = repo.indexOf("/");
  if (slashIndex < 0) {
    throw new PacoArgumentError(`git source is not a valid repository (expected host/path): git:${spec}`);
  }
  const host = repo.slice(0, slashIndex);
  const path = repo.slice(slashIndex + 1);
  if ((!host.includes(".") && host !== "localhost") || hasInvalidGitPath(path)) {
    throw new PacoArgumentError(`git source is not a valid repository (expected host/path): git:${spec}`);
  }
  return { url: `https://${repo}` };
}

/**
 * Validates the source before it's ever written to the Manifest, and
 * returns the value to actually store. An `npm:`/`git:` source needs a non-empty package spec that
 * actually resolves (checked via `checkSourceExists`); it's stored as-is. A local path is resolved
 * against the current directory -- where the user typing `paco install ./ext.mjs` is standing, same
 * as Pi's own `install` -- not against the Manifest's own directory (`~/.paco/` for a global install,
 * or the project root with `-l`, neither of which is where a relative path on the command line means
 * anything); the absolute result is stored, so manifest.ts's own manifest-relative resolution never
 * re-resolves it against the wrong base.
 */
async function validateAndResolveSource(source: string, checkSourceExists: SourceExistenceChecker): Promise<string> {
  if (source.startsWith("npm:") || source.startsWith("git:")) {
    const spec = source.slice(source.indexOf(":") + 1);
    if (spec.length === 0) {
      throw new PacoArgumentError(`extension package source is empty: ${source}`);
    }
    if (source.startsWith("npm:")) {
      assertNotFlagLike(spec, "npm package");
      await checkSourceExists({ type: "npm", spec });
    } else {
      const { url } = parseGitSpec(spec);
      await checkSourceExists({ type: "git", url });
    }
    return source;
  }
  const resolved = isAbsolute(source) ? source : resolve(process.cwd(), source);
  if (!existsSync(resolved)) {
    throw new PacoArgumentError(`extension path does not exist: ${resolved}`);
  }
  return resolved;
}

/** `-h`/`--help` anywhere in argv, matching Pi's own subcommand help check (dist/main.js's
 * `isAuthCommandHelp`, dist/package-manager-cli.js's `rest.includes("-h") || rest.includes("--help")`)
 * -- Paco's own `paco auth --help` (auth-cli.ts) already works this way. */
export function isHelpRequested(argv: readonly string[]): boolean {
  return argv.includes("-h") || argv.includes("--help");
}

/** Mirrors Pi's `printPackageCommandHelp("install")` (dist/package-manager-cli.js), in Paco's own
 * words: a Manifest instead of settings.json. */
function renderInstallHelp(): string {
  return `Usage:
  paco install <source> [-l] [--approve|--no-approve] [--offline]

Add an extension source to the Manifest.

Options:
  -l, --local        Write the project Manifest (.paco/paco.json) instead of the global one (~/.paco/paco.json)
  -a, --approve      Trust the project Manifest for this -l write, even if the project isn't
                      otherwise trusted (this run only; does not persist -- use paco --approve or
                      /trust to persist it)
  -na, --no-approve  Refuse an -l write even if the project is otherwise trusted
  --offline          Skip checking that an npm:/git: source actually resolves (like PACO_OFFLINE)

Examples:
  paco install npm:@foo/bar
  paco install git:github.com/user/repo
  paco install git:github.com/user/repo@v1.0
  paco install ./local/path
`;
}

/** Mirrors Pi's `printPackageCommandHelp("remove")`. */
function renderRemoveHelp(commandName: "remove" | "uninstall"): string {
  return `Usage:
  paco ${commandName} <source> [-l] [--approve|--no-approve]

Remove an extension source from the Manifest.
Alias: paco ${commandName === "remove" ? "uninstall" : "remove"} <source> [-l] [--approve|--no-approve]

Options:
  -l, --local        Remove from the project Manifest (.paco/paco.json) instead of the global one (~/.paco/paco.json)
  -a, --approve      Trust the project Manifest for this -l write, even if the project isn't
                      otherwise trusted (this run only; does not persist)
  -na, --no-approve  Refuse an -l write even if the project is otherwise trusted

Examples:
  paco ${commandName} npm:@foo/bar
`;
}

/** Mirrors Pi's `printPackageCommandHelp("list")`. */
function renderListHelp(): string {
  return `Usage:
  paco list

List the Rules, Skills, and Extensions declared by the global and project Manifest.
`;
}

/** Mirrors Pi's `printConfigCommandHelp` (dist/package-manager-cli.js). */
function renderConfigHelp(): string {
  return `Usage:
  paco config [-l] [--approve|--no-approve]

Open the Manifest in $VISUAL or $EDITOR.
Without -l, edits the global Manifest (~/.paco/paco.json). Saved changes are re-validated; an
invalid result is discarded and the previous Manifest kept.

Options:
  -l, --local        Edit the project Manifest (.paco/paco.json) instead of the global one
  -a, --approve      Trust the project Manifest for this -l edit, even if the project isn't
                      otherwise trusted (this run only; does not persist)
  -na, --no-approve  Refuse an -l edit even if the project is otherwise trusted
`;
}

/** Pulls out the flags install/remove/config share: `-l`/`--local`, `--no-project`, and
 * `-a`/`--approve` vs `-na`/`--no-approve` via shared `parseTrustFlags` (conflicting pair errors).
 * Everything else is returned in order for the command to handle. */
function parseScopeFlags(
  argv: readonly string[],
): { local: boolean; noProject: boolean; approveOverride: boolean | undefined; rest: string[] } {
  const { override: approveOverride, rest: withoutTrust } = parseTrustFlags(argv);
  let local = false;
  let noProject = false;
  const rest: string[] = [];
  for (const argument of withoutTrust) {
    if (argument === "-l" || argument === "--local") local = true;
    else if (argument === "--no-project") noProject = true;
    else rest.push(argument);
  }
  if (local && noProject) {
    throw new PacoArgumentError("--local cannot be used with --no-project");
  }
  return { local, noProject, approveOverride, rest };
}

function parseSourceArgs(
  argv: readonly string[],
  commandName: string,
): { source: string; local: boolean; approveOverride: boolean | undefined; offline: boolean } {
  const { local, approveOverride, rest } = parseScopeFlags(argv);
  let source: string | undefined;
  // Only `install` acts on this (its own existence check, below); accepted here too so `remove`
  // doesn't need a separate parser for the one flag it ignores.
  let offline = false;
  for (const argument of rest) {
    if (argument === "--offline") {
      offline = true;
      continue;
    }
    if (argument.startsWith("-")) {
      throw new PacoArgumentError(`Unknown option for paco ${commandName}: ${argument}`);
    }
    if (source !== undefined) {
      throw new PacoArgumentError(`paco ${commandName} accepts exactly one source`);
    }
    source = argument;
  }
  if (source === undefined) {
    throw new PacoArgumentError(`paco ${commandName} requires a source`);
  }
  return { source, local, approveOverride, offline };
}

export async function runInstallCommand(
  argv: readonly string[],
  options?: { checkSourceExists?: SourceExistenceChecker },
): Promise<number> {
  if (isHelpRequested(argv)) {
    process.stdout.write(renderInstallHelp());
    return 0;
  }
  const { source: rawSource, local, approveOverride, offline } = parseSourceArgs(argv, "install");
  if (local) assertProjectTrustedFor(process.cwd(), approveOverride);
  const target = local ? projectTarget(process.cwd()) : globalTarget();
  const checkSourceExists = options?.checkSourceExists ??
    ((parsedSource: ParsedInstallSource) => defaultCheckSourceExists(parsedSource, { offline }));
  const source = await validateAndResolveSource(rawSource, checkSourceExists);
  writeManifest(target, (json) => {
    const extensions = extensionsOf(json);
    if (!extensions.includes(source)) extensions.push(source);
    return { ...json, version: 1, extensions };
  });
  process.stdout.write(`Installed ${source} into ${target.path}. Restart paco for it to take effect.\n`);
  return 0;
}

function removeCandidateSet(source: string): Set<string> {
  const candidates = new Set([source]);
  if (
    !source.startsWith("npm:") &&
    !source.startsWith("git:") &&
    !source.startsWith("paco:") &&
    !isAbsolute(source)
  ) {
    candidates.add(resolve(process.cwd(), source));
  }
  return candidates;
}

export async function runRemoveCommand(argv: readonly string[], commandName: "remove" | "uninstall"): Promise<number> {
  if (isHelpRequested(argv)) {
    process.stdout.write(renderRemoveHelp(commandName));
    return 0;
  }
  const { source, local, approveOverride } = parseSourceArgs(argv, commandName);
  if (local) assertProjectTrustedFor(process.cwd(), approveOverride);
  const target = local ? projectTarget(process.cwd()) : globalTarget();
  const candidates = removeCandidateSet(source);
  const builtIn = BUILT_IN_EXTENSIONS[source as BuiltInExtensionName] === true;
  let removed = false;
  let manifestAfter: ResolvedManifest | undefined;

  if (existsSync(target.path)) {
    const { json } = readManifestJson(target.path);
    const before = extensionsOf(json);
    const remaining = before.filter((entry) => !candidates.has(entry));
    removed = remaining.length !== before.length;
    if (removed) {
      manifestAfter = writeManifest(target, (current) => ({
        ...current,
        version: 1,
        extensions: extensionsOf(current).filter((entry) => !candidates.has(entry)),
      }));
    } else if (builtIn) {
      manifestAfter = resolveManifest(target.path, target.source);
    }
  }

  // Built-ins are on by default (decision H3/K4): removing the entry, or finding none, leaves it on.
  const disableHint = manifestAfter?.disabledExtensions.some((extension) => extension.name === source)
    ? `${source} is built in and already off: "disable" in ${target.path} lists it.`
    : `${source} is built in and stays on; to turn it off, add "disable": ["${source}"] to ${target.path}.`;
  if (!removed) {
    process.stderr.write(`paco: no matching extension source ${JSON.stringify(source)} in ${target.path}\n`);
    if (builtIn) process.stderr.write(`${disableHint}\n`);
    return 1;
  }
  process.stdout.write(builtIn
    ? `Removed ${source} from ${target.path}. ${disableHint}\n`
    : `Removed ${source} from ${target.path}. Restart paco for it to take effect.\n`);
  return 0;
}

function describeManifest(label: string, manifest: ResolvedManifest, lines: string[]): void {
  lines.push(`${label} (${manifest.path}):`);
  if (!manifest.loaded) {
    lines.push("  (not found)");
    return;
  }
  for (const rule of manifest.rules) lines.push(`  rule      ${rule.value}`);
  for (const skill of manifest.skills) lines.push(`  skill     ${skill.value}`);
  for (const extension of manifest.inlineExtensions) lines.push(`  extension ${extension.name} (built-in)`);
  for (const extension of manifest.externalExtensions) lines.push(`  extension ${extension.value}`);
  for (const extension of manifest.disabledExtensions) lines.push(`  disable   ${extension.name} (built-in)`);
  const total = manifest.rules.length + manifest.skills.length + manifest.inlineExtensions.length +
    manifest.externalExtensions.length + manifest.disabledExtensions.length;
  if (total === 0) lines.push("  (empty)");
}

export function runListCommand(argv: readonly string[]): number {
  if (isHelpRequested(argv)) {
    process.stdout.write(renderListHelp());
    return 0;
  }
  const { local, noProject, approveOverride, rest } = parseScopeFlags(argv);
  if (local || rest.length > 0) {
    throw new PacoArgumentError("paco list takes no arguments");
  }
  const pacoPaths = resolvePacoPaths(process.env);
  const global = globalTarget();
  const lines: string[] = [];
  const globalManifest = resolveManifest(global.path, "global");
  const manifests: ResolvedManifest[] = [globalManifest];
  describeManifest("Global", globalManifest, lines);
  const projectCandidate = noProject ? undefined : findNearestProjectManifest(process.cwd(), global.path);
  let trustedProjectRoot: string | undefined;
  if (projectCandidate === undefined) {
    lines.push("Project: (none found)");
  } else {
    // Same rule as every real run (DEVELOPMENT.md §8.2 rule 1): before a trust decision, at most
    // check the Manifest exists -- never read its declared Rules/Skills/Extensions.
    const trusted = approveOverride ??
      readProjectTrustDecisionForManifest(
        pacoPaths.agentDir,
        process.cwd(),
        projectCandidate.root,
        pacoPaths.globalManifest,
      ) === true;
    if (!trusted) {
      lines.push(`Project (${projectCandidate.manifestPath}): not trusted -- not read (paco --approve or /trust)`);
    } else {
      trustedProjectRoot = projectCandidate.root;
      const projectManifest = resolveManifest(projectCandidate.manifestPath, "project");
      manifests.push(projectManifest);
      describeManifest("Project", projectManifest, lines);
    }
  }
  const discovered = discoverSkillRoots({
    environment: process.env,
    pacoHome: pacoPaths.pacoHome,
    agentDir: pacoPaths.agentDir,
    trustedProjectRoot,
  });
  lines.push("Discovered skill roots:");
  if (discovered.length === 0) {
    lines.push("  (none)");
  } else {
    for (const root of discovered) lines.push(`  skill     ${root.value} (discovered: ${root.discovered})`);
  }
  // Same rule as resolveAssembly: on by default, off if any read Manifest disables it.
  lines.push("Built-in capabilities:");
  for (const name of BUILT_IN_EXTENSION_NAMES) {
    const disabledIn = manifests.flatMap((manifest) =>
      manifest.disabledExtensions.filter((entry) => entry.name === name).map((entry) => entry.declaredIn));
    lines.push(disabledIn.length === 0 ? `  ${name.padEnd(11)}on` : `  ${name.padEnd(11)}off (disabled in ${disabledIn.join(", ")})`);
  }
  process.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

export async function runConfigCommand(argv: readonly string[]): Promise<number> {
  if (isHelpRequested(argv)) {
    process.stdout.write(renderConfigHelp());
    return 0;
  }
  const { local, approveOverride, rest } = parseScopeFlags(argv);
  if (rest.length > 0) {
    throw new PacoArgumentError(`Unknown option for paco config: ${rest[0]}`);
  }
  if (local) assertProjectTrustedFor(process.cwd(), approveOverride);
  const target = local ? projectTarget(process.cwd()) : globalTarget();
  // Checked before the file is created: a usage error leaves the Manifest as it was.
  const editorCommand = process.env.VISUAL || process.env.EDITOR;
  if (!editorCommand) {
    throw new PacoConfigError("Set $VISUAL or $EDITOR to edit the Manifest with `paco config`");
  }
  if (!existsSync(target.path)) {
    mkdirSync(dirname(target.path), { recursive: true });
    writeFileSync(target.path, `${JSON.stringify({ version: 1 }, null, 2)}\n`);
  }
  const before = readFileSync(target.path, "utf8");
  const [editor, ...editorArgs] = editorCommand.split(" ");
  const exitCode = await new Promise<number>((resolvePromise) => {
    const child = spawn(editor!, [...editorArgs, target.path], { stdio: "inherit" });
    child.on("error", () => resolvePromise(1));
    child.on("close", (code) => resolvePromise(code ?? 1));
  });
  if (exitCode !== 0) {
    process.stderr.write(`paco: editor exited with status ${exitCode}; ${target.path} left unchanged\n`);
    return exitCode;
  }
  try {
    resolveManifest(target.path, target.source);
  } catch (error) {
    // Invalid result: restore the file exactly as it was before the edit.
    writeFileSync(target.path, before);
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`paco: ${message}\n${target.path} left unchanged.\n`);
    return 2;
  }
  process.stdout.write(`Saved ${target.path}. Restart paco for changes to take effect.\n`);
  return 0;
}
