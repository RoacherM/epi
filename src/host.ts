import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  createAgentSessionServices,
  ModelRuntime,
  SettingsManager,
  main as piMain,
  parseArgs,
  type ExtensionFlag,
} from "@earendil-works/pi-coding-agent";

import {
  resolveAssembly,
  type ResolvedAssembly,
} from "./assembly.js";
import { parsePacoArgs, parseTrustFlags, passthroughHasFlag, renderHelp, type PacoArgs } from "./args.js";
import { guardClosedStdout } from "./closed-stdout.js";
import { runAuthCommand } from "./commands/auth-cli.js";
import { runConfigCommand, runInstallCommand, runListCommand, runRemoveCommand } from "./commands/manifest-cli.js";
import { runMcpCommand } from "./commands/mcp-cli.js";
import { PacoArgumentError, reportRunFailure } from "./errors.js";
import { buildInlineExtensions } from "./extensions/index.js";
import { isInteractivePiRun } from "./interactive.js";
import { isListModelsRun, runListModels } from "./list-models.js";
import { resolvePacoPaths } from "./paths.js";
import { defaultExportPath, rewritePiDiagnostics, rewritePiOutput } from "./pi-output.js";
import { findNearestProjectManifest, readProjectTrustDecisionForManifest } from "./project.js";
import { installProviderCostValidation } from "./provider-validation.js";
import { createMagpieInlineExtension } from "./providers/magpie-extension.js";
import {
  createPacoRuntimeIdentity,
  type PacoRuntimeIdentity,
} from "./runtime-identity.js";
import type { ResolvedResource } from "./manifest.js";
import { askProjectTrust, saveProjectTrustChoice, shouldAskProjectTrust } from "./trust-prompt.js";
import { runPacoUpdateCommand, updateCheckDisabled } from "./update.js";
import { PACO_VERSION } from "./version.js";

// scripts/model-snapshot.mjs imports PACO_VERSION from dist/host.js.
export { PACO_VERSION };

/** `paco <subcommand>`: routed before any flag parsing, and only when it is the first argument
 * (`paco -p update` is a prompt), never forwarded to Pi's own CLI dispatcher -- each reads/writes the Manifest or Paco's own agent directory directly. */
const PACO_SUBCOMMANDS = new Set(["update", "install", "remove", "uninstall", "list", "config", "auth", "mcp"]);

async function runSubcommand(subcommand: string, argv: readonly string[], agentDir: string): Promise<number> {
  switch (subcommand) {
    case "update":
      return runPacoUpdateCommand(argv, { currentVersion: PACO_VERSION, agentDir });
    case "install":
      return runInstallCommand(argv);
    case "remove":
      return runRemoveCommand(argv, "remove");
    case "uninstall":
      return runRemoveCommand(argv, "uninstall");
    case "list":
      return runListCommand(argv);
    case "config":
      return runConfigCommand(argv);
    case "auth":
      return runAuthCommand(argv);
    case "mcp":
      // Never reaches piMain: Pi's own `pi mcp` reads/writes.pi/mcp.json
      // and Pi's ProjectTrustStore, both wrong for Paco.
      return runMcpCommand(argv);
    default:
      throw new Error(`unreachable subcommand: ${subcommand}`);
  }
}

export const BASE_PI_RESOURCE_ARGS = [
  "--no-extensions",
  "--no-skills",
  "--no-prompt-templates",
  "--no-themes",
  "--no-context-files",
  // No --no-* flag covers SYSTEM.md / APPEND_SYSTEM.md discovery; an explicit empty
  // value skips discovery and keeps Pi's default prompt.
  "--system-prompt",
  "",
  "--append-system-prompt",
  "",
  // Paco's --approve only trusts .paco/paco.json. Pi must never trust project .pi/ files.
  "--no-approve",
] as const;

export interface PiArgumentResources {
  externalExtensions: readonly ResolvedResource[];
}

export function buildPiArgs(
  resources: PiArgumentResources,
  passthrough: readonly string[],
): string[] {
  const args: string[] = [...BASE_PI_RESOURCE_ARGS];
  for (const extension of resources.externalExtensions) {
    args.push("--extension", extension.value);
  }
  args.push(...passthrough);
  return args;
}

export interface PreparedPacoRun {
  args: PacoArgs;
  pacoHome: string;
  agentDir: string;
  assembly: ResolvedAssembly;
  runtimeIdentity: PacoRuntimeIdentity;
  resolveAssembly: () => ResolvedAssembly;
  piArgs: string[];
}

function prepareParsedPacoRun(
  args: PacoArgs,
  environment: NodeJS.ProcessEnv,
  cwd: string,
): PreparedPacoRun {
  const paths = resolvePacoPaths(environment);
  const resolveCurrentAssembly = () => resolveAssembly({
    agentDir: paths.agentDir,
    globalManifestPath: paths.globalManifest,
    pacoHome: paths.pacoHome,
    cwd,
    noProject: args.noProject,
    projectTrustOverride: args.projectTrustOverride,
    environment,
  });
  const assembly = resolveCurrentAssembly();
  const runtimeIdentity = createPacoRuntimeIdentity({
    pacoVersion: PACO_VERSION,
    pacoHome: paths.pacoHome,
    assembly,
  });

  return {
    args,
    pacoHome: paths.pacoHome,
    agentDir: paths.agentDir,
    assembly,
    runtimeIdentity,
    resolveAssembly: resolveCurrentAssembly,
    piArgs: buildPiArgs(assembly, args.passthrough),
  };
}

export function preparePacoRun(
  argv: readonly string[],
  environment: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): PreparedPacoRun {
  return prepareParsedPacoRun(parsePacoArgs(argv), environment, cwd);
}

/**
 * `paco --help`'s "Extension options" section: mirrors Pi's own `--help` (dist/main.js), which
 * builds its whole runtime -- extensions included -- before printing help, then lists whatever
 * `pi.registerFlag` calls its `resourceLoader.getExtensions()` picked up. This only needs the
 * resource loader, not a session or model, so it calls `createAgentSessionServices` directly
 * instead of the fuller `createAgentSessionRuntime` src/tui/services.ts's normal path uses.
 *
 * Never throws: like Pi (whose `--help` never checks `runtime.diagnostics` for errors -- see
 * dist/main.js, the `parsed.help` branch runs before that check), an invalid Manifest, untrusted
 * project, or bad PACO_HOME just means an empty section, not a failed `--help`.
 */
async function collectExtensionHelpFlags(
  args: PacoArgs,
  environment: NodeJS.ProcessEnv,
  cwd: string,
): Promise<ExtensionFlag[]> {
  try {
    const prepared = prepareParsedPacoRun(args, environment, cwd);
    process.env.PI_CODING_AGENT_DIR = prepared.agentDir;
    const extensionFactories = [
      createMagpieInlineExtension(),
      ...buildInlineExtensions(
        prepared.assembly,
        prepared.pacoHome,
        prepared.runtimeIdentity,
        prepared.resolveAssembly,
      ),
    ];
    const services = await createAgentSessionServices({
      cwd,
      agentDir: prepared.agentDir,
      settingsManager: SettingsManager.create(cwd, prepared.agentDir, { projectTrusted: false }),
      // Help only lists extension flags: an in-memory model runtime, so `--help` never creates
      // <stateDir>/auth.json or models-store.json (Pi's file-backed default writes both).
      modelRuntime: await ModelRuntime.create({
        credentials: new InMemoryCredentialStore(),
        modelsPath: null,
        refreshOnCreate: false,
      }),
      resourceLoaderOptions: {
        // Same isolation as BASE_PI_RESOURCE_ARGS: only the Manifest's own extensions load.
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        systemPrompt: "",
        appendSystemPrompt: [""],
        additionalExtensionPaths: prepared.assembly.externalExtensions.map((extension) => extension.value),
        extensionFactories,
      },
    });
    return services.resourceLoader.getExtensions().extensions.flatMap((extension) =>
      Array.from(extension.flags.values()),
    );
  } catch {
    return [];
  }
}

/**
 * Interactive first run into a new (undecided) project: ask, then fold the answer into the same
 * --approve/--no-approve override `resolveAssembly` already understands (DEVELOPMENT.md 8.2). Runs
 * before assembly, ahead of starting Paco's TUI. A no-op for print/json/rpc/help/non-TTY
 * runs, `--no-project`, and runs that already carry an explicit trust decision.
 */
async function maybeAskProjectTrust(
  args: PacoArgs,
  environment: NodeJS.ProcessEnv,
  cwd: string,
): Promise<void> {
  const interactive = isInteractivePiRun(
    args.passthrough,
    process.stdin.isTTY === true,
    process.stdout.isTTY === true,
  );
  if (!interactive || args.dryRun || args.noProject || args.projectTrustOverride !== undefined) {
    return;
  }
  const paths = resolvePacoPaths(environment);
  const candidate = findNearestProjectManifest(cwd, paths.globalManifest);
  if (candidate === undefined) {
    return;
  }
  const savedDecision = readProjectTrustDecisionForManifest(
    paths.agentDir,
    cwd,
    candidate.root,
    paths.globalManifest,
  );
  if (!shouldAskProjectTrust({
    interactive,
    dryRun: args.dryRun,
    noProject: args.noProject,
    trustOverride: args.projectTrustOverride,
    projectRoot: candidate.root,
    savedDecision,
  })) {
    return;
  }
  const choice = await askProjectTrust({ root: candidate.root });
  saveProjectTrustChoice(paths.agentDir, choice);
  args.projectTrustOverride = choice.trusted;
}

const SUBCOMMAND_PREFIX_FLAGS = new Set([
  "-a",
  "--approve",
  "-na",
  "--no-approve",
  "--no-project",
  "--offline",
]);

function trustOverrideFlags(override: boolean | undefined): string[] {
  if (override === true) return ["--approve"];
  if (override === false) return ["--no-approve"];
  return [];
}

function normalizeMcpSubcommandArgv(
  override: boolean | undefined,
  withoutOffline: readonly string[],
  rest: readonly string[],
): string[] {
  if (rest.length === 0 || rest.includes("-h") || rest.includes("--help")) {
    return [...rest];
  }
  const effective = withoutOffline.includes("--no-project") ? ["--no-approve"] : trustOverrideFlags(override);
  return [rest[0]!, ...effective, ...rest.slice(1)];
}

function normalizeSubcommandArgv(
  subcommand: string,
  prefix: readonly string[],
  rest: readonly string[],
): { argv: string[]; offline: boolean } {
  const { override, rest: withoutTrust } = parseTrustFlags(prefix);
  const offline = withoutTrust.includes("--offline");
  const withoutOffline = withoutTrust.filter((flag) => flag !== "--offline");
  if (subcommand === "update" || subcommand === "auth") {
    return { argv: [...rest], offline };
  }
  if (subcommand === "mcp") {
    return { argv: normalizeMcpSubcommandArgv(override, withoutOffline, rest), offline };
  }
  const forwardOffline = offline && subcommand === "install" ? ["--offline"] : [];
  return { argv: [...trustOverrideFlags(override), ...withoutOffline, ...forwardOffline, ...rest], offline };
}

function matchSubcommand(argv: readonly string[]): { subcommand: string; subcommandArgv: string[]; offline: boolean } | undefined {
  let index = 0;
  while (index < argv.length && SUBCOMMAND_PREFIX_FLAGS.has(argv[index]!)) {
    index += 1;
  }
  const subcommand = argv[index];
  if (subcommand === undefined || !PACO_SUBCOMMANDS.has(subcommand)) {
    return undefined;
  }
  const normalized = normalizeSubcommandArgv(subcommand, argv.slice(0, index), argv.slice(index + 1));
  return {
    subcommand,
    subcommandArgv: normalized.argv,
    offline: normalized.offline,
  };
}

function writeDryRunReport(prepared: PreparedPacoRun): void {
  const output = {
    pacoVersion: PACO_VERSION,
    pacoHome: prepared.pacoHome,
    agentDir: prepared.agentDir,
    globalManifest: prepared.assembly.globalManifest,
    globalManifestLoaded: prepared.assembly.globalManifestLoaded,
    projectDiscovery: prepared.assembly.projectDiscovery,
    projectManifest: prepared.assembly.projectManifest ?? null,
    runtimeIdentity: prepared.runtimeIdentity,
    resourceArgs: [...BASE_PI_RESOURCE_ARGS],
    rules: prepared.assembly.rules,
    skills: prepared.assembly.skills,
    inlineExtensions: prepared.assembly.inlineExtensions,
    disabledExtensions: prepared.assembly.disabledExtensions,
    externalExtensions: prepared.assembly.externalExtensions,
  };
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
}

export async function runPaco(argv: readonly string[]): Promise<void> {
  // Subcommands read/write Paco's own agent directory (~/.paco/state) directly, never through
  // preparePacoRun -- set the isolation guard (never Pi's default ~/.pi/agent) before each, but not
  // before --help/--version, which must work even with an invalid PACO_HOME.
  const matchedSubcommand = matchSubcommand(argv);
  if (matchedSubcommand !== undefined) {
    const agentDir = resolvePacoPaths(process.env).agentDir;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    if (matchedSubcommand.offline) {
      process.env.PI_OFFLINE = "1";
    }
    process.exitCode = await runSubcommand(
      matchedSubcommand.subcommand,
      matchedSubcommand.subcommandArgv,
      agentDir,
    );
    return;
  }

  const args = parsePacoArgs(argv);
  // Pi's own notice would suggest `pi update`, which does not update Paco's pinned Pi.
  process.env.PI_SKIP_VERSION_CHECK = "1";
  // Before any path below can load an extension that registers a provider (--help included).
  installProviderCostValidation();
  if (args.version) {
    process.stdout.write(`paco ${PACO_VERSION}\n`);
    return;
  }
  if (
    passthroughHasFlag(args.passthrough, "--help") ||
    passthroughHasFlag(args.passthrough, "-h")
  ) {
    const extensionFlags = await collectExtensionHelpFlags(args, process.env, process.cwd());
    // Collecting extensionFlags just ran every declared extension's factory (paco:mcp among them,
    // which can open a real connection to a configured MCP server) -- the same reason Pi's own
    // `--help` calls `process.exit(0)` right after printing (dist/main.js: "so bad extensions
    // cannot keep one-shot commands alive") instead of returning and letting the event loop drain.
    process.stdout.write(renderHelp(extensionFlags), () => process.exit(0));
    return;
  }
  await maybeAskProjectTrust(args, process.env, process.cwd());
  const prepared = prepareParsedPacoRun(args, process.env, process.cwd());
  const updateCheck = {
    pacoHome: prepared.pacoHome,
    currentVersion: PACO_VERSION,
    disabled: updateCheckDisabled(process.env, args.passthrough),
  };
  // Building the inline extensions also validates their config (MCP, hooks), which --dry-run reports.
  const extensionFactories = [
    createMagpieInlineExtension(),
    ...buildInlineExtensions(
      prepared.assembly,
      prepared.pacoHome,
      prepared.runtimeIdentity,
      prepared.resolveAssembly,
      updateCheck,
      passthroughHasFlag(args.passthrough, "--verbose"),
    ),
  ];

  if (prepared.args.dryRun) {
    writeDryRunReport(prepared);
    return;
  }

  process.env.PI_CODING_AGENT_DIR = prepared.agentDir;
  // Every interactive run takes Paco's own TUI; no environment switch.
  // `--help` and `--list-models` are Paco's own too (above/below); print/json/rpc and non-TTY runs
  // go through src/noninteractive.ts, and only `--export` is left to piMain.
  if (isInteractivePiRun(args.passthrough, process.stdin.isTTY === true, process.stdout.isTTY === true)) {
    const tui = await import("./tui/start.js");
    // A failed startup (bind() rejecting) is reported here rather than by cli.ts, so it exits too.
    const code = await tui.runTuiV2(prepared, extensionFactories).catch((error: unknown) => reportRunFailure(error, rewritePiDiagnostics));
    // Pi's interactive shutdown() ends in process.exit(0) too. Waiting for the event loop to drain
    // instead left the process running with the TUI gone whenever anything still held it open, such
    // as a compaction request that ignored its abort (dogfood D35, D41).
    process.exit(code);
  }
  await runNonTuiMode(prepared, extensionFactories);
}

async function runNonTuiMode(
  prepared: PreparedPacoRun,
  extensionFactories: ReturnType<typeof buildInlineExtensions>,
): Promise<void> {
  // `--list-models` is Paco's own (dogfood D48): piMain's drops the extension diagnostics `-p` stops
  // on and prints Pi's empty-list text (src/list-models.ts).
  if (isListModelsRun(prepared.piArgs)) {
    await runListModels(prepared.piArgs, {
      cwd: process.cwd(),
      agentDir: prepared.agentDir,
      assembly: prepared.assembly,
      extensionFactories,
    });
    return;
  }
  rewritePiOutput();
  const parsedPiArgs = parseArgs([...prepared.piArgs]);
  // `--export` is the one run still left to Pi's CLI: it converts a session file and exits before
  // any session, extension or provider exists (decision N1).
  if (parsedPiArgs.export !== undefined) {
    // Without an output path the SDK names the file pi-session-<name>.html: give it Paco's name. An
    // empty one would fall back to the SDK's name too, so it is refused.
    if (parsedPiArgs.messages[0] === "") throw new PacoArgumentError("--export needs a non-empty output path (or none)");
    const outputArgs = parsedPiArgs.messages.length > 0 ? [] : [defaultExportPath(parsedPiArgs.export)];
    await piMain([...prepared.piArgs, ...outputArgs], { extensionFactories });
    return;
  }
  // Before stdout is taken over: Pi's output guard binds process.stdout.write then (D54).
  // Print/json only: an rpc client that stops reading is left to Pi as before, since the guard
  // would keep the process running with its prompts dropped and nothing on stderr.
  const { runNonInteractive } = await import("./noninteractive.js");
  const closedStdout = parsedPiArgs.mode === "rpc" ? undefined : guardClosedStdout();
  await runNonInteractive(
    prepared,
    closedStdout === undefined ? extensionFactories : [...extensionFactories, closedStdout.extension],
    closedStdout?.isStdoutClosed,
  );
  // Deviation from Pi (dogfood D50): after print/json mode, Pi's main.js only sets process.exitCode
  // and returns, so a loaded extension holding a timer or handle keeps the process alive, on success
  // and on failure. rpc and every error exit call process.exit themselves and never get here.
  // Exit once stdout and stderr are flushed, as Pi's package commands do "so bad
  // extensions cannot keep one-shot commands alive".
  await new Promise<void>((resolve) => process.stdout.write("", () => resolve()));
  await new Promise<void>((resolve) => process.stderr.write("", () => resolve()));
  process.exit(process.exitCode ?? 0);
}
