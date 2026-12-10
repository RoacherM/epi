import { PacoConfigError } from "./errors.js";
import { resolvePacoPaths } from "./paths.js";

/**
 * Pi's own `PI_*` environment variables, isolated from the user's Pi environment (dogfood D63,
 *). A value a user set for their Pi install must never change paco (no shared
 * config): every `PI_*` name Pi reads is cleared at startup, and the
 * user-facing ones are re-set from Paco's own `PACO_*` name.
 *
 * The table covers every `PI_*` name Pi's runtime code mentions; test/pi-internals.test.mjs
 * (`pi-env-reads`) fails when a Pi upgrade adds or drops one, so a new knob gets classified here
 * instead of leaking through.
 */
export type PiEnvRule =
  /** User-facing knob: Pi's variable is set from Paco's own name, same value and semantics. */
  | { kind: "bridged"; paco: string }
  /** Paco sets the variable itself later (agent dir, version-check opt-out). */
  | { kind: "paco-owned" }
  /** Not reachable in paco, or a Pi debug switch: only cleared, no Paco name. */
  | { kind: "cleared" };

export const PI_ENV_RULES: Readonly<Record<string, PiEnvRule>> = {
  PI_OFFLINE: { kind: "bridged", paco: "PACO_OFFLINE" },
  PI_CODING_AGENT_SESSION_DIR: { kind: "bridged", paco: "PACO_SESSION_DIR" },
  PI_CACHE_RETENTION: { kind: "bridged", paco: "PACO_CACHE_RETENTION" },
  PI_OAUTH_CALLBACK_HOST: { kind: "bridged", paco: "PACO_OAUTH_CALLBACK_HOST" },
  PI_HYPERLINKS: { kind: "bridged", paco: "PACO_HYPERLINKS" },
  PI_IMAGE_PROTOCOL: { kind: "bridged", paco: "PACO_IMAGE_PROTOCOL" },
  PI_TRUE_COLOR: { kind: "bridged", paco: "PACO_TRUE_COLOR" },
  PI_TUI_ESC_TIMEOUT: { kind: "bridged", paco: "PACO_TUI_ESC_TIMEOUT" },
  PI_CODING_AGENT_DIR: { kind: "paco-owned" },
  PI_SKIP_VERSION_CHECK: { kind: "paco-owned" },
  PI_PACKAGE_DIR: { kind: "cleared" },
  PI_SHARE_VIEWER_URL: { kind: "cleared" },
  PI_RADIUS_GATEWAY: { kind: "cleared" },
  PI_HARDWARE_CURSOR: { kind: "cleared" },
  PI_CLEAR_ON_SHRINK: { kind: "cleared" },
  PI_EXPERIMENTAL: { kind: "cleared" },
  PI_STARTUP_BENCHMARK: { kind: "cleared" },
  PI_TIMING: { kind: "cleared" },
  PI_TUI_DEBUG: { kind: "cleared" },
  PI_TUI_DEBUG_REDRAW: { kind: "cleared" },
  PI_TUI_WRITE_LOG: { kind: "cleared" },
  PI_MANAGED_INSTALL_ROOT: { kind: "cleared" },
  PI_INSTALLER_API_BASE: { kind: "cleared" },
  PI_SELF_UPDATE_COMMAND: { kind: "cleared" },
  PI_PROGRAM_STATUS: { kind: "cleared" },
  // Pi 1.4: remote clipboard (OSC 52) and the codemode worker limit. Both are user-facing knobs, so
  // Paco's own names bridge them like every other user-facing switch.
  PI_CLIPBOARD_OSC52: { kind: "bridged", paco: "PACO_CLIPBOARD_OSC52" },
  PI_CODEMODE_MAX_WORKERS: { kind: "bridged", paco: "PACO_CODEMODE_MAX_WORKERS" },
};

/**
 * The built-in dispatch extension's own `PI_DISPATCH_*` settings (src/extensions/dispatch/types.ts,
 * runtime.ts), isolated the same way at paco's entry (issue #18): a value left in the user's shell
 * must not change which tools the model gets (`PI_DISPATCH_DEPTH` removes `task`,
 * `PI_DISPATCH_INBOX` adds `outbox`) or which extensions a worker loads. Dispatch's process
 * bookkeeping (pgid ledgers, cookie, chained BASH_ENV: src/extensions/dispatch/reaper.ts) is a
 * parent-to-child protocol, not configuration, and passes through so a parent still reaps a nested
 * paco's children. `PI_DISPATCH_DEPTH` is part of that protocol when it comes with the cookie every
 * worker's environment carries (worker-host.ts `prepareExecutionGuard`): a `paco` started inside a
 * worker, Paco's or a standalone dispatch one, keeps it and still cannot delegate.
 * Without a cookie it is a leftover and is cleared.
 */
export const DISPATCH_ENV_RULES: Readonly<Record<string, PiEnvRule>> = {
  PI_DISPATCH_DEPTH: { kind: "cleared" },
  PI_DISPATCH_INBOX: { kind: "bridged", paco: "PACO_DISPATCH_INBOX" },
  PI_DISPATCH_WORKER_EXTENSIONS: { kind: "cleared" },
};

/**
 * `PI_*` names that appear in Pi's code but are not inputs Pi reads: Pi writes them for child
 * processes, or the name is not an environment variable at all. Listed so the pin test can tell
 * them apart from an unclassified read.
 */
export const PI_ENV_NOT_READ: readonly string[] = [
  // Process marker Pi's CLI/RPC entry sets for children.
  "PI_CODING_AGENT",
  // Set by the bash tool for the commands it runs; it deletes inherited values itself.
  "PI_SESSION_ID",
  "PI_SESSION_FILE",
  "PI_PROVIDER",
  "PI_MODEL",
  "PI_REASONING_LEVEL",
  // A build-time global of Pi's compiled binary (`typeof PI_BUNDLED_NODE`), not process.env.
  "PI_BUNDLED_NODE",
  // pi-ai module constants (utils/version.js, utils/identity.js), not process.env: the scan sees
  // the names because they are exported uppercase identifiers.
  "PI_AI_VERSION",
  "PI_ATTRIBUTION",
  // Module constants of Pi's 3D logo easter egg (modes/interactive/components/easter-egg-3d.js), not
  // process.env; Pi's own interactive mode only, which Paco does not run.
  "PI_LOGO_COLORS",
  "PI_LOGO_PIXELS",
  // Module constants in Pi 1.6's MCP OAuth helper (extensions/mcp/oauth.js), not process.env.
  "PI_CLIENT",
  "PI_CLIENT_METADATA_DOCUMENTS",
  // Set by Pi 1.8's bash/shell tool for Windows Git Bash env command transport (SHELL_COMMAND_ENV_VAR).
  "PI_BASH_COMMAND",
  // Module constant in Pi 1.9's core/client-identity.js (the Google AI Ultra OAuth client), not process.env.
  "PI_GOOGLE_AI_ULTRA_CLIENT",
];

/**
 * Clears every `PI_*` variable in PI_ENV_RULES, then copies each bridged `PACO_*` variable that is
 * set (even to "") onto Pi's name, so Pi applies its own semantics to Paco's value. Must run before
 * any Pi module is evaluated: some read their variable at import time (`PI_PACKAGE_DIR` in
 * config.js, `PI_TIMING` in timings.js, `PI_OAUTH_CALLBACK_HOST` in two OAuth flows). Child
 * processes spawned with `process.env` (task workers, hooks, tools) inherit the result.
 *
 * `PI_CODING_AGENT_DIR` is set to Paco's own agent dir here too, not only later before each run:
 * Pi's utils/tools-manager.js fixes its managed fd/rg directory (`getBinDir()`) at import time, so
 * without this it would be `~/.pi/agent/bin`. An invalid PACO_HOME leaves it unset; the run then
 * fails on that error before any tool runs, while --help/--version still work.
 */
export function isolatePiEnvironment(env: NodeJS.ProcessEnv): void {
  const parentDepth = env.PI_DISPATCH_COOKIE === undefined ? undefined : env.PI_DISPATCH_DEPTH;
  const rules = { ...PI_ENV_RULES, ...DISPATCH_ENV_RULES };
  for (const name of Object.keys(rules)) {
    delete env[name];
  }
  for (const [name, rule] of Object.entries(rules)) {
    if (rule.kind === "bridged" && env[rule.paco] !== undefined) {
      env[name] = env[rule.paco];
    }
  }
  let agentDir: string | undefined;
  try {
    agentDir = resolvePacoPaths(env).agentDir;
  } catch (error) {
    if (!(error instanceof PacoConfigError)) throw error;
  }
  if (agentDir !== undefined) env.PI_CODING_AGENT_DIR = agentDir;
  if (parentDepth !== undefined) env.PI_DISPATCH_DEPTH = parentDepth;
}
