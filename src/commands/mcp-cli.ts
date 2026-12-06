// `paco mcp add|remove|list|login|logout`: usage aligned to Pi's own
// `pi mcp` (extensions/mcp/cli.js), but Paco parses its own arguments and reads/writes its own
// files -- Pi's `runMcpCommand` can't be reused directly: its project config path is hardcoded to
// `join(cwd, CONFIG_DIR_NAME, "mcp.json")` (`.pi/mcp.json`, cli.js:127) and its trust check uses
// Pi's own `ProjectTrustStore` (cli.js:133), never Paco's Manifest-based trust. What Paco does reuse:
// config.js's add/remove/load/getMcpToolExposure and runtime.js's connection/OAuth pieces (both
// registered in docs/pi-internals.md, extending the same "mcp-native-config-loader" row and a new
// "mcp-native-runtime" row) -- so the file format, validation, and connection behavior stay
// identical to Pi's and upgrade automatically.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { McpExposure, McpServerConfig, McpServerEntry } from "@earendil-works/pi-coding-agent";
import { mcpNamespace } from "@earendil-works/pi-mcp";

import { parseTrustFlags } from "../args.js";
import { PacoArgumentError } from "../errors.js";
import { assertProjectTrustedFor, isHelpRequested } from "./manifest-cli.js";
import { emptyStateMessage, loadNativeMcpConfig } from "../extensions/mcp.js";
import { manifestDisables } from "../manifest.js";
import { pacoStateDir, resolvePacoPaths } from "../paths.js";
import { findNearestProjectManifest, readProjectTrustDecisionForManifest } from "../project.js";

const piDist = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));

// pi-internals row `mcp-native-config-loader` (extends the row src/extensions/mcp.ts already
// registers for this same file's loadMcpConfig): add/remove/getMcpToolExposure.
interface McpConfigWriteModule {
  addMcpServerConfig(path: string, name: string, config: McpServerConfig): boolean;
  removeMcpServerConfig(path: string, name: string): boolean;
  getMcpToolExposure(config: McpServerConfig, toolName: string): McpExposure;
}
const { addMcpServerConfig, removeMcpServerConfig, getMcpToolExposure } = (await import(
  pathToFileURL(join(piDist, "extensions", "mcp", "config.js")).href
)) as McpConfigWriteModule;

// pi-internals row `mcp-native-validate-config`: core/mcp-servers.js's validateMcpServerConfig.
interface McpValidateModule {
  validateMcpServerConfig(name: string, value: unknown): McpServerConfig | string;
}
const { validateMcpServerConfig } = (await import(
  pathToFileURL(join(piDist, "core", "mcp-servers.js")).href
)) as McpValidateModule;

const HELP = `Usage:
  paco mcp add <server> [options] (--url <url> | -- <command> [args...])
  paco mcp remove <server> [-l]
  paco mcp list [--json] [--approve|--no-approve]
  paco mcp login <server> [--timeout <seconds>] [--approve|--no-approve]
  paco mcp logout <server> [--approve|--no-approve]

Configure and check MCP servers, and sign in to OAuth servers, without starting a session.
Reads ~/.paco/mcp.json and, in a trusted project, .paco/mcp.json.

Commands:
  add <server>            Add or replace a server in mcp.json
  remove <server>         Remove a server from mcp.json
  list                    Show state, tools, and errors (exits 1 on failure)
  login <server>          Sign in through the browser
  logout <server>         Delete the stored OAuth credentials

Options for add and remove:
  -l, --local             Use .paco/mcp.json in the current project instead of the global file

Trust (every command):
  -a, --approve           Trust the project Manifest for this run, even if the project isn't
                          otherwise trusted: add/remove -l may write the project's .paco/mcp.json,
                          list/login/logout read it. Does not persist -- /trust in paco does
  -na, --no-approve       Treat the project as untrusted for this run, even if it is trusted

Options for add:
  --url <url>             Streamable HTTP server URL (instead of a command)
  --env <KEY=VALUE>       Environment variable for a stdio server (repeatable)
  --cwd <dir>             Working directory for a stdio server
  --header <KEY=VALUE>    HTTP header (repeatable)
  --bearer-token-env-var <NAME>
                          Send "Authorization: Bearer \${NAME}"
  --oauth-client-id <id>  Pre-registered OAuth client id
  --oauth-client-secret <secret>
                          OAuth client secret (may be \${NAME} or !command)
  --oauth-callback-port <port>
                          Fixed OAuth callback port
  --oauth-client-name <name>
                          Client name sent when registering with the OAuth server
  --exposure <mode>       codemode (default), deferred, direct, or hidden
  --description <text>    What the server offers, shown in the system prompt

Other options:
  --json                  Print the list as JSON
  --timeout <seconds>     How long login waits for the browser (default: 300)
`;
const HELP_HINT = 'Use "paco mcp --help" for usage.';
const DEFAULT_LOGIN_TIMEOUT_SECONDS = 300;
const MAX_LOGIN_TIMEOUT_SECONDS = 2_147_483;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function describeTransport(entry: McpServerEntry): string {
  const { config } = entry;
  return "url" in config ? config.url : [config.command, ...(config.args ?? [])].join(" ");
}

type OptionKind = "flag" | "value" | "list";
interface ParsedOptions {
  positional: string[];
  values: Map<string, string | true>;
  lists: Map<string, string[]>;
}

const OPTION_ALIASES = new Map([["-l", "--local"], ["-a", "--approve"], ["-na", "--no-approve"]]);

const APPROVE_OPTIONS: Record<string, OptionKind> = { approve: "flag", "no-approve": "flag" };

/** `--approve`/`--no-approve` as a this-run-only override of the saved trust decision (decisions
 * U4, same as `paco install -l`): true, false, or undefined for "use the saved decision". */
function approveOverrideOf(values: ParsedOptions["values"]): boolean | undefined {
  const flags: string[] = [];
  if (values.has("approve")) flags.push("--approve");
  if (values.has("no-approve")) flags.push("--no-approve");
  return parseTrustFlags(flags, `--approve and --no-approve can't be used together.\n${HELP_HINT}`).override;
}

/** Parses `--name value` options; throws on an unknown one. `--` ends the options, as does
 * reaching `maxPositionals` positional arguments -- mirrors Pi's own `parseOptions` (cli.js, not
 * exported), so an added stdio command's own flags (`add <server> -- node script.js --flag`) pass
 * through untouched. */
function parseOptions(
  args: readonly string[],
  known: Record<string, OptionKind>,
  maxPositionals = Number.POSITIVE_INFINITY,
): ParsedOptions {
  const positional: string[] = [];
  const values = new Map<string, string | true>();
  const lists = new Map<string, string[]>();
  for (let index = 0; index < args.length; index += 1) {
    const raw = args[index]!;
    const arg = OPTION_ALIASES.get(raw) ?? raw;
    if (arg === "--" || positional.length >= maxPositionals) {
      positional.push(...args.slice(arg === "--" ? index + 1 : index));
      break;
    }
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    const kind = known[name];
    if (kind === undefined) {
      throw new PacoArgumentError(`Unknown option ${arg}.\n${HELP_HINT}`);
    }
    if (kind === "flag") {
      values.set(name, true);
      continue;
    }
    const value = args[index + 1];
    if (value === undefined) {
      throw new PacoArgumentError(`${arg} needs a value.`);
    }
    index += 1;
    if (kind === "list") {
      lists.set(name, [...(lists.get(name) ?? []), value]);
    } else {
      values.set(name, value);
    }
  }
  return { positional, values, lists };
}

function parsePairs(option: string, pairs: string[] | undefined): Record<string, string> {
  const record: Record<string, string> = {};
  for (const pair of pairs ?? []) {
    const separator = pair.indexOf("=");
    if (separator <= 0) {
      throw new PacoArgumentError(`--${option} expects KEY=VALUE, got "${pair}".`);
    }
    record[pair.slice(0, separator)] = pair.slice(separator + 1);
  }
  return record;
}

interface McpCliContext {
  pacoHome: string;
  cwd: string;
}

function globalConfigPath(ctx: McpCliContext): string {
  return join(ctx.pacoHome, "mcp.json");
}

function localConfigPath(ctx: McpCliContext): string {
  return join(ctx.cwd, ".paco", "mcp.json");
}

/** `-l` changes the `.paco/mcp.json` right here (like `paco install -l`), which only counts in a trusted
 * project. Where there is no project Manifest and nothing overrides the trust check, the refusal
 * says there's no project rather than that it isn't trusted (dogfood D47). */
function assertLocalAllowed(ctx: McpCliContext, approveOverride: boolean | undefined): void {
  const paths = resolvePacoPaths(process.env);
  if (
    approveOverride === undefined &&
    !existsSync(join(ctx.cwd, ".paco", "paco.json")) &&
    readProjectTrustDecisionForManifest(paths.agentDir, ctx.cwd, ctx.cwd, paths.globalManifest) !== true
  ) {
    throw new PacoArgumentError(
      `${ctx.cwd} has no .paco/paco.json, so it is not a Paco project -- -l has nothing to change here. ` +
        `Create the project with \`paco config -l --approve\`, or leave out -l to use ${globalConfigPath(ctx)}.`,
    );
  }
  assertProjectTrustedFor(ctx.cwd, approveOverride);
}

/** The merged view a real session would see: global always, project only when trusted -- built the
 * same way src/extensions/mcp.ts does, but walking up to the nearest project Manifest (like
 * `paco list`) rather than "only exactly cwd" (like `add -l`/`remove -l`, which always write "here",
 * matching `paco install -l`). `approveOverride` replaces the saved decision for this run only, like
 * `paco --approve`/`--no-approve` (src/project.ts's resolveProjectManifest); nothing is persisted. */
function resolveListConfig(ctx: McpCliContext, approveOverride: boolean | undefined, command: string) {
  const paths = resolvePacoPaths(process.env);
  const candidate = findNearestProjectManifest(ctx.cwd, paths.globalManifest);
  const trusted =
    candidate !== undefined &&
    (approveOverride ??
      readProjectTrustDecisionForManifest(paths.agentDir, ctx.cwd, candidate.root, paths.globalManifest) === true);
  const ignoredPath = candidate === undefined ? undefined : join(candidate.root, ".paco", "mcp.json");
  const untrustedNote =
    candidate === undefined || trusted
      ? undefined
      : approveOverride === false
        ? `${ignoredPath} is ignored because of --no-approve.`
        : `${ignoredPath} is ignored because the project is not trusted. Add --approve to read it this once (paco mcp ${command} --approve), or trust the project with /trust in paco.`;
  const loaded = loadNativeMcpConfig(
    {
      pacoHome: ctx.pacoHome,
      resolveAssembly: () =>
        trusted && candidate !== undefined
          ? { projectManifest: { loaded: true, root: candidate.root, path: candidate.manifestPath, trusted: true } }
          : { projectManifest: undefined },
    },
    ctx.cwd,
  );
  return { loaded, untrustedNote, trustedProjectManifest: trusted ? candidate?.manifestPath : undefined };
}

/** Why `paco mcp list` connects to nothing: `"disable": ["paco:mcp"]` in a Manifest a session started
 * here reads (global, and the project's when trusted) turns MCP off, and mcp.json is not read. */
function mcpOffNote(trustedProjectManifest: string | undefined): string | undefined {
  const manifests = [resolvePacoPaths(process.env).globalManifest, ...(trustedProjectManifest === undefined ? [] : [trustedProjectManifest])];
  const disabledIn = manifests.filter((manifestPath) => manifestDisables(manifestPath, "paco:mcp"));
  return disabledIn.length === 0
    ? undefined
    : `paco:mcp is turned off by "disable" in ${disabledIn.join(" and ")}, so sessions do not load MCP servers. ` +
        'Remove "paco:mcp" from "disable" to use them.';
}

const ADD_OPTIONS: Record<string, OptionKind> = {
  local: "flag",
  ...APPROVE_OPTIONS,
  url: "value",
  env: "list",
  cwd: "value",
  header: "list",
  "bearer-token-env-var": "value",
  "oauth-client-id": "value",
  "oauth-client-secret": "value",
  "oauth-callback-port": "value",
  "oauth-client-name": "value",
  exposure: "value",
  description: "value",
};
const HTTP_ONLY_OPTIONS = [
  "header",
  "bearer-token-env-var",
  "oauth-client-id",
  "oauth-client-secret",
  "oauth-callback-port",
  "oauth-client-name",
];
const STDIO_ONLY_OPTIONS = ["env", "cwd"];

function stringOption(values: ParsedOptions["values"], option: string): string | undefined {
  const found = values.get(option);
  return typeof found === "string" ? found : undefined;
}

function httpServerConfig(url: string, { values, lists }: ParsedOptions): Record<string, unknown> {
  const value = (option: string) => stringOption(values, option);
  const headers = parsePairs("header", lists.get("header"));
  const bearer = value("bearer-token-env-var");
  if (bearer !== undefined) headers.Authorization = `Bearer \${${bearer}}`;
  const port = value("oauth-callback-port");
  const oauth = {
    ...(value("oauth-client-id") === undefined ? {} : { clientId: value("oauth-client-id") }),
    ...(value("oauth-client-secret") === undefined ? {} : { clientSecret: value("oauth-client-secret") }),
    ...(port === undefined ? {} : { callbackPort: Number(port) }),
    ...(value("oauth-client-name") === undefined ? {} : { clientName: value("oauth-client-name") }),
  };
  return {
    url,
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(Object.keys(oauth).length > 0 ? { oauth } : {}),
  };
}

function stdioServerConfig(command: readonly string[], { values, lists }: ParsedOptions): Record<string, unknown> {
  const env = parsePairs("env", lists.get("env"));
  const cwd = stringOption(values, "cwd");
  const [executable, ...commandArgs] = command;
  return {
    command: executable,
    ...(commandArgs.length > 0 ? { args: commandArgs } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {}),
    ...(cwd === undefined ? {} : { cwd }),
  };
}

/** The flag checks and config object of Pi's `add` (cli.js), validated by Pi's own
 * validateMcpServerConfig; writes nothing. */
function buildServerConfig(parsed: ParsedOptions): { name: string; config: McpServerConfig } {
  const { positional, values, lists } = parsed;
  const [name, ...command] = positional;
  const url = stringOption(values, "url");
  if (!name || (url === undefined) === (command.length === 0)) {
    throw new PacoArgumentError(`Usage: paco mcp add <server> [options] (--url <url> | -- <command> [args...])\n${HELP_HINT}`);
  }
  const misplaced = (url === undefined ? HTTP_ONLY_OPTIONS : STDIO_ONLY_OPTIONS).find((option) => values.has(option) || lists.has(option));
  if (misplaced) {
    throw new PacoArgumentError(`--${misplaced} only applies to ${url === undefined ? "HTTP servers (--url)" : "stdio servers"}.`);
  }
  const config = url === undefined ? stdioServerConfig(command, parsed) : httpServerConfig(url, parsed);
  const exposure = stringOption(values, "exposure");
  if (exposure !== undefined) config.exposure = exposure;
  const description = stringOption(values, "description");
  if (description !== undefined) config.description = description;
  const validated = validateMcpServerConfig(name, config);
  if (typeof validated === "string") {
    throw new PacoArgumentError(validated);
  }
  return { name, config: validated };
}

/** What to run next, after the "Added/Replaced" line -- Pi's `add` ends with the same hints. */
function printAddFollowUp(ctx: McpCliContext, path: string, local: boolean, name: string, config: McpServerConfig): void {
  let approveHint = "";
  if (local) {
    // assertProjectTrustedFor only gates *this write* (an --approve override is this-run-only,
    // never persisted) -- without one of these two hints, a plain future `paco` or `paco mcp list`
    // would silently ignore the file just written, which is exactly the "failure must be visible"
    // violation Pi's own cli.js:294-296 hint (a different case: it always creates the project
    // Manifest first, so only the trust half applies there) also exists to prevent.
    if (!existsSync(join(ctx.cwd, ".paco", "paco.json"))) {
      console.log(`${ctx.cwd} has no .paco/paco.json yet, so it is not a Paco project -- ${path} is ignored until you run \`paco install -l\` (or \`paco config -l\`) here.`);
    } else {
      const paths = resolvePacoPaths(process.env);
      if (readProjectTrustDecisionForManifest(paths.agentDir, ctx.cwd, ctx.cwd, paths.globalManifest) !== true) {
        console.log(`The project is not trusted, so ${path} is ignored until you start paco in the project and trust it (paco --approve or /trust).`);
        // list and login read the file only with the same this-run override (dogfood D47).
        approveHint = " --approve";
      }
    }
  }
  const mayNeedSignIn =
    "url" in config && !Object.keys(config.headers ?? {}).some((header) => header.toLowerCase() === "authorization");
  console.log(`Check it with: paco mcp list${approveHint}${mayNeedSignIn ? `. If it requires sign-in: paco mcp login ${name}${approveHint}` : ""}`);
}

function addCommand(args: readonly string[], ctx: McpCliContext): number {
  const parsed = parseOptions(args, ADD_OPTIONS, 2);
  const approveOverride = approveOverrideOf(parsed.values);
  const { name, config } = buildServerConfig(parsed);
  const local = parsed.values.has("local");
  if (local) {
    assertLocalAllowed(ctx, approveOverride);
  }
  const path = local ? localConfigPath(ctx) : globalConfigPath(ctx);
  let replaced: boolean;
  try {
    replaced = addMcpServerConfig(path, name, config);
  } catch (addError) {
    throw new PacoArgumentError(`Could not update ${path}: ${errorMessage(addError)}`);
  }
  console.log(`${replaced ? "Replaced" : "Added"} ${local ? "project" : "global"} MCP server "${name}" in ${path}.`);
  printAddFollowUp(ctx, path, local, name, config);
  return 0;
}

function readConfiguredServerUrl(configPath: string, name: string): string | undefined {
  if (!existsSync(configPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as { mcpServers?: Record<string, { url?: unknown }> };
    const url = parsed?.mcpServers?.[name]?.url;
    return typeof url === "string" ? url : undefined;
  } catch {
    return undefined;
  }
}

/** Removes stored OAuth credentials in `<stateDir>/mcp-auth.json` keyed under `<namespace>|*`
 * (and, when `removedUrl` is supplied, its legacy URL-only key). Returns true if any entry was
 * deleted (F25). */
function removeStoredOAuthCredentials(pacoHome: string, name: string, removedUrl?: string): boolean {
  const authPath = join(pacoStateDir(pacoHome), "mcp-auth.json");
  if (!existsSync(authPath)) return false;
  let states: Record<string, unknown>;
  try {
    const parsed = JSON.parse(readFileSync(authPath, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
    states = parsed as Record<string, unknown>;
  } catch {
    return false;
  }
  const prefix = `${mcpNamespace(name)}|`;
  let legacyKey: string | undefined;
  if (removedUrl) {
    try { legacyKey = String(new URL(removedUrl)); } catch { legacyKey = undefined; }
  }
  let removed = false;
  for (const key of Object.keys(states)) {
    if (key.startsWith(prefix) || (legacyKey !== undefined && key === legacyKey)) {
      delete states[key];
      removed = true;
    }
  }
  if (removed) writeFileSync(authPath, `${JSON.stringify(states, null, 2)}\n`);
  return removed;
}

function removeCommand(args: readonly string[], ctx: McpCliContext): number {
  const parsed = parseOptions(args, { local: "flag", ...APPROVE_OPTIONS });
  const [name, ...extra] = parsed.positional;
  if (!name || extra.length > 0) {
    throw new PacoArgumentError(`Usage: paco mcp remove <server> [-l]\n${HELP_HINT}`);
  }
  const approveOverride = approveOverrideOf(parsed.values);
  const local = parsed.values.has("local");
  if (local) {
    assertLocalAllowed(ctx, approveOverride);
  }
  const path = local ? localConfigPath(ctx) : globalConfigPath(ctx);
  const removedUrl = readConfiguredServerUrl(path, name);
  let removed: boolean;
  try {
    removed = removeMcpServerConfig(path, name);
  } catch (removeError) {
    throw new PacoArgumentError(`Could not update ${path}: ${errorMessage(removeError)}`);
  }
  if (removed) {
    const removedCreds = removeStoredOAuthCredentials(ctx.pacoHome, name, removedUrl);
    console.log(`Removed ${local ? "project" : "global"} MCP server "${name}" from ${path}.`);
    if (removedCreds) {
      console.log(`Removed stored OAuth credentials for MCP server "${name}".`);
    }
    return 0;
  }
  const scope = local ? "project" : "global";
  // Mirrors cli.js's remove: not found in the requested scope doesn't mean not configured at all --
  // check the other scope (within what Paco already trusts enough to read; unlike Pi's own CLI, this
  // never reads an untrusted project's mcp.json just for a nicer error) and name where it actually
  // lives, with Paco's own paths and flag (`-l`, not Pi's `--local`).
  const other = resolveListConfig(ctx, approveOverride, "remove").loaded.servers.find((server) => server.name === name && (server.scope ?? "global") !== scope);
  const otherHint = other === undefined ? "" : ` It is defined in ${other.source}${other.scope === "project" ? "; use -l" : "; omit -l"}.`;
  console.error(`No ${scope} MCP server named "${name}" in ${path}.${otherHint}`);
  return 1;
}

async function loadRuntimeModule() {
  // pi-internals row `mcp-native-runtime`: extensions/mcp/runtime.js. Imported lazily, only by the
  // list/login/logout branches below -- add/remove need only config.js/core/mcp-servers.js, and
  // runtime.js pulls in the (heavier) @earendil-works/pi-mcp client, mirroring Pi's own
  // runtime.lazy.js cost-avoidance for the exact same reason.
  return (await import(pathToFileURL(join(piDist, "extensions", "mcp", "runtime.js")).href)) as {
    createDefaultTransport: typeof import("@earendil-works/pi-coding-agent");
    // Pi 1.0 keys credentials by server name and URL (CHANGELOG #10252): servers sharing a URL keep
    // separate accounts, and state stored by URL alone moves to the first server that loads it.
    McpOAuthCredentialStore: new () => {
      forServer(name: string, serverUrl: string): unknown;
      remove(name: string, serverUrl: string): boolean;
    };
    McpServerConnection: new (options: {
      entry: McpServerEntry;
      cwd: string;
      createTransport: unknown;
      credentials: unknown;
      log?: unknown;
      onTools: () => void;
    }) => {
      getClient(): Promise<unknown>;
      close(): Promise<void>;
      reconnect(): Promise<void>;
      state: string;
      error: string | undefined;
      tools: { name: string }[];
      hasResources: boolean;
      resources: unknown[];
      resourceTemplates: unknown[];
      oauthUrl: string | undefined;
      oauthSettings(): unknown;
      challenge: unknown;
    };
    McpServerLog: new (path: string) => unknown;
    McpSignInCancelledError: new (message?: string) => Error;
    signInMcpServer: (options: {
      serverUrl: string;
      store: unknown;
      settings: unknown;
      challenge: unknown;
      prompt: {
        showAuthorizationUrl: (url: URL) => void;
        promptForRedirectUrl: (signal: AbortSignal) => Promise<string | undefined>;
      };
    }) => Promise<void>;
  };
}

interface McpServerReport {
  name: string;
  scope: string;
  source: string;
  enabled: boolean;
  exposure: McpExposure;
  transport: string;
  state: string;
  tools: string[];
  toolExposure?: Record<string, McpExposure>;
  resources?: number;
  resourceTemplates?: number;
  error?: string;
}

const STATE_LABELS: Readonly<Record<string, string>> = { "needs-auth": "needs sign-in", "not-loaded": "not loaded" };

/** `paco mcp list`'s text form of each server, Pi's layout (extensions/mcp/cli.js). */
function printReports(reports: readonly McpServerReport[]): void {
  for (const report of reports) {
    const state =
      report.state === "connected"
        ? `connected, ${report.tools.length} tool${report.tools.length === 1 ? "" : "s"}`
        : (STATE_LABELS[report.state] ?? report.state);
    console.log(`${report.name}: ${state} (${report.exposure}, ${report.scope})`);
    console.log(`  ${report.transport}`);
    if (report.state === "needs-auth") console.log(`  sign in with: paco mcp login ${report.name}`);
    if (report.tools.length > 0) {
      const tools = report.tools.map((tool) => {
        const exposure = report.toolExposure?.[tool];
        return exposure ? `${tool} [${exposure}]` : tool;
      });
      console.log(`  tools: ${tools.join(", ")}`);
    }
    if (report.resources !== undefined) {
      console.log(`  resources: ${report.resources}, URI templates: ${report.resourceTemplates ?? 0}`);
    }
    if (report.error) console.log(`  ${report.error.split("\n").join("\n  ")}`);
  }
}

async function listCommand(args: readonly string[], ctx: McpCliContext): Promise<number> {
  const parsed = parseOptions(args, { json: "flag", ...APPROVE_OPTIONS });
  if (parsed.positional.length > 0) {
    throw new PacoArgumentError(`Usage: paco mcp list [--json] [--approve|--no-approve]\n${HELP_HINT}`);
  }
  const json = parsed.values.has("json");
  const { loaded, untrustedNote, trustedProjectManifest } = resolveListConfig(ctx, approveOverrideOf(parsed.values), "list");
  const offNote = mcpOffNote(trustedProjectManifest);
  const runtime = await loadRuntimeModule();
  const credentials = new runtime.McpOAuthCredentialStore();

  const reports: McpServerReport[] = await Promise.all(
    loaded.servers.map(async (entry): Promise<McpServerReport> => {
      const report: McpServerReport = {
        name: entry.name,
        scope: entry.scope ?? "global",
        source: entry.source,
        enabled: entry.config.enabled !== false,
        exposure: entry.config.exposure ?? "codemode",
        transport: describeTransport(entry),
        state: "disabled",
        tools: [],
      };
      if (!report.enabled) return report;
      if (offNote !== undefined) return { ...report, state: "not-loaded" };
      const connection = new runtime.McpServerConnection({
        entry,
        cwd: ctx.cwd,
        createTransport: runtime.createDefaultTransport,
        credentials,
        log: new runtime.McpServerLog(join(pacoStateDir(ctx.pacoHome), "mcp.log")),
        onTools: () => {},
      });
      try {
        await connection.getClient();
      } catch {
        // The connection records the state and error.
      }
      report.state = connection.state;
      report.tools = connection.tools.map((tool) => tool.name);
      const overrides = connection.tools.flatMap((tool) => {
        const exposure = getMcpToolExposure(entry.config, tool.name);
        return exposure === report.exposure ? [] : ([[tool.name, exposure]] as const);
      });
      if (overrides.length > 0) report.toolExposure = Object.fromEntries(overrides);
      if (connection.hasResources) {
        report.resources = connection.resources.length;
        report.resourceTemplates = connection.resourceTemplates.length;
      }
      if (connection.state !== "connected" && connection.error) report.error = connection.error;
      await connection.close();
      return report;
    }),
  );

  const unconnected = offNote === undefined && reports.some((report) => report.enabled && report.state !== "connected");
  const failed = loaded.errors.length > 0 || unconnected;
  if (json) {
    const notes = [untrustedNote, offNote].filter((note) => note !== undefined).join(" ");
    console.log(JSON.stringify({ servers: reports, errors: loaded.errors, ...(notes ? { note: notes } : {}) }, null, 2));
    return failed ? 1 : 0;
  }
  if (reports.length === 0 && loaded.errors.length === 0) {
    console.log(emptyStateMessage(ctx.pacoHome, ctx.cwd));
  }
  printReports(reports);
  for (const configError of loaded.errors) console.error(`config error: ${configError}`);
  if (untrustedNote) console.log(untrustedNote);
  if (offNote) console.log(offNote);
  return failed ? 1 : 0;
}

/** Pi's waitForRedirectUrl (extensions/mcp/cli.js) without its stdin prompt: resolves to undefined,
 * which cancels the sign-in, after `timeoutMs`, or when the browser callback arrived (`signal`). */
function waitOutSignIn(signal: AbortSignal, timeoutMs: number): Promise<undefined> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve(undefined);
    };
    const timer = setTimeout(finish, timeoutMs);
    signal.addEventListener("abort", finish, { once: true });
  });
}

async function loginOrLogoutCommand(command: "login" | "logout", args: readonly string[], ctx: McpCliContext): Promise<number> {
  const parsed = parseOptions(args, command === "login" ? { timeout: "value", ...APPROVE_OPTIONS } : APPROVE_OPTIONS);
  const [name, ...extra] = parsed.positional;
  if (!name || extra.length > 0) {
    throw new PacoArgumentError(`Usage: paco mcp ${command} <server> [--approve|--no-approve]\n${HELP_HINT}`);
  }
  const { loaded, untrustedNote } = resolveListConfig(ctx, approveOverrideOf(parsed.values), command);
  const entry = loaded.servers.find((server) => server.name === name);
  if (!entry) {
    if (command === "logout" && removeStoredOAuthCredentials(ctx.pacoHome, name)) {
      console.log(`Signed out of MCP server "${name}".`);
      return 0;
    }
    console.error(
      `No MCP server named "${name}".${untrustedNote ? ` ${untrustedNote}` : ""} Configured: ${loaded.servers.map((server) => server.name).join(", ") || "none"}.`,
    );
    return 1;
  }
  const runtime = await loadRuntimeModule();
  const credentials = new runtime.McpOAuthCredentialStore();
  const connection = new runtime.McpServerConnection({
    entry,
    cwd: ctx.cwd,
    createTransport: runtime.createDefaultTransport,
    credentials,
    log: new runtime.McpServerLog(join(pacoStateDir(ctx.pacoHome), "mcp.log")),
    onTools: () => {},
  });
  const url = connection.oauthUrl;
  if (!url) {
    await connection.close();
    console.error(`MCP server "${name}" does not use OAuth. Only HTTP servers without an Authorization header do.`);
    return 1;
  }
  try {
    if (command === "logout") {
      const removedCurrent = credentials.remove(name, url);
      const removedStale = removeStoredOAuthCredentials(ctx.pacoHome, name);
      console.log(removedCurrent || removedStale ? `Signed out of MCP server "${name}".` : `No stored credentials for MCP server "${name}".`);
      return 0;
    }
    const timeoutSeconds = Number(parsed.values.get("timeout") ?? DEFAULT_LOGIN_TIMEOUT_SECONDS);
    // Above this, setTimeout overflows and fires at once.
    if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds > MAX_LOGIN_TIMEOUT_SECONDS) {
      console.error(`--timeout must be a positive number of seconds, at most ${MAX_LOGIN_TIMEOUT_SECONDS}.`);
      return 1;
    }
    try {
      await connection.getClient();
      console.log(`Already signed in to MCP server "${name}" (${connection.tools.length} tools).`);
      return 0;
    } catch {
      if (connection.state !== "needs-auth") {
        console.error(`MCP server "${name}" failed to connect: ${connection.error ?? "unknown error"}`);
        return 1;
      }
    }
    try {
      await runtime.signInMcpServer({
        serverUrl: url,
        store: credentials.forServer(name, url),
        settings: connection.oauthSettings(),
        challenge: connection.challenge,
        prompt: {
          showAuthorizationUrl: (authorizationUrl: URL) => {
            console.log(`Sign in to MCP server "${name}" in your browser:\n${authorizationUrl.href}`);
          },
          // Non-interactive-friendly default: paco mcp login is meant to be run by an agent through
          // bash (module comment), so it never blocks on stdin -- it waits out the timeout instead.
          promptForRedirectUrl: (signal: AbortSignal) => waitOutSignIn(signal, timeoutSeconds * 1000),
        },
      });
    } catch (signInError) {
      console.error(
        signInError instanceof runtime.McpSignInCancelledError
          ? `Sign-in to MCP server "${name}" was cancelled or not completed within ${timeoutSeconds} seconds.`
          : `Sign-in to MCP server "${name}" failed: ${errorMessage(signInError)}`,
      );
      return 1;
    }
    connection.challenge = undefined;
    try {
      await connection.reconnect();
    } catch (connectError) {
      console.error(`Signed in, but ${errorMessage(connectError)}`);
      return 1;
    }
    console.log(`Signed in to MCP server "${name}" (${connection.tools.length} tools).`);
    return 0;
  } finally {
    await connection.close();
  }
}

export async function runMcpCommand(argv: readonly string[]): Promise<number> {
  if (isHelpRequested(argv) || argv.length === 0) {
    process.stdout.write(HELP);
    return 0;
  }
  const [command, ...rest] = argv;
  const ctx: McpCliContext = { pacoHome: resolvePacoPaths(process.env).pacoHome, cwd: process.cwd() };
  switch (command) {
    case "add":
      return addCommand(rest, ctx);
    case "remove":
      return removeCommand(rest, ctx);
    case "list":
      return listCommand(rest, ctx);
    case "login":
      return loginOrLogoutCommand("login", rest, ctx);
    case "logout":
      return loginOrLogoutCommand("logout", rest, ctx);
    default:
      throw new PacoArgumentError(`Unknown mcp command "${command}".\n${HELP_HINT}`);
  }
}
