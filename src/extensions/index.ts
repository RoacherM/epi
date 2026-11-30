import { join } from "node:path";

import {
  createToolSearchExtension,
  type InlineExtension,
} from "@earendil-works/pi-coding-agent";

import { builtInOffInstruction, type ResolvedAssembly } from "../assembly.js";
import { createPacoCodemodeExtension } from "./codemode.js";
import { PacoConfigError } from "../errors.js";
import type { ResolvedInlineExtension } from "../manifest.js";
import { resolveEffectiveHooks } from "../hooks-config.js";
import { createHooksInlineExtension, hooksForChild } from "./hooks.js";
import { createPacoDispatchExtension } from "./dispatch-paco-host.js";
import { createMonitorInlineExtension } from "./monitor.js";
import { createTaskMonitorBridge } from "./task-monitor-bridge.js";
import { createPacoRuntimeExtensions } from "./runtime.js";
import type { PacoRuntimeIdentity } from "../runtime-identity.js";
import { createPacoMcpExtension, filterMcpServers, loadNativeMcpConfig } from "./mcp.js";
import { createWebInlineExtension } from "./web.js";
import type { UpdateCheckOptions } from "./runtime.js";

/** Built-ins are on by default (decision H3/K4), so a broken mcp.json, hooks.json or agent file can
 * now stop a run whose user never asked for that capability: say how to turn it off as well. */
function withDisableHint(
  extension: ResolvedInlineExtension,
  assembly: ResolvedAssembly,
  build: () => void,
): void {
  try {
    build();
  } catch (error) {
    if (!(error instanceof PacoConfigError)) {
      throw error;
    }
    throw new PacoConfigError(
      `${error.message}\nFix that file, or turn ${extension.name} off: ${builtInOffInstruction(extension.name, assembly)}.`,
    );
  }
}

/** What a subagent's own process needs beyond a normal run: `mcpServerFilter` narrows the MCP
 * servers it connects to, `child` drops the hook handlers a child may not run. */
export interface SubagentBuildOptions {
  mcpServerFilter?: readonly string[];
  child?: boolean;
}

/** Whether the subagent argument is the bare filter array rather than an options object. A helper
 * because `Array.isArray` does not narrow a `readonly string[]` union member on its own. */
function isFilterArray(value: readonly string[] | SubagentBuildOptions): value is readonly string[] {
  return Array.isArray(value);
}

/** The subagent options, accepting a bare filter array (the shape this call had before `child`). */
function subagentOptions(
  value: readonly string[] | SubagentBuildOptions | undefined,
): SubagentBuildOptions {
  if (value === undefined) {
    return {};
  }
  return isFilterArray(value) ? { mcpServerFilter: value } : value;
}

function buildTaskPair(assembly: ResolvedAssembly, pacoHome: string): InlineExtension[] {
  const bridge = createTaskMonitorBridge();
  const projectTrusted = assembly.projectManifest?.loaded === true;
  const projectRoot = projectTrusted ? assembly.projectManifest!.root : undefined;
  const projectAgentsDir = projectRoot === undefined ? undefined : join(projectRoot, ".paco", "agents");
  return [
    createPacoDispatchExtension({ pacoHome, projectAgentsDir, projectTrusted, projectRoot, bridge }),
    createMonitorInlineExtension({ pacoHome, agentDir: assembly.agentDir, bridge }),
  ];
}

export function buildInlineExtensions(
  assembly: ResolvedAssembly,
  pacoHome: string,
  runtimeIdentity: PacoRuntimeIdentity,
  /** A subagent's own process (src/worker.ts): `{ mcpServerFilter: ["name"] }` narrows the MCP
   * servers it connects to (docs/subagents-design.md §3), `{ child: true }` drops the hook handlers
   * a child may not run (docs/subagents-design.md §9.4). A bare array is the pre-`child` shorthand
   * for `{ mcpServerFilter: array }`. Undefined in a normal run. */
  ...optional: [
    resolveAssembly?: () => ResolvedAssembly,
    updateCheck?: UpdateCheckOptions,
    verbose?: boolean,
    subagent?: readonly string[] | SubagentBuildOptions,
  ]
): InlineExtension[] {
  const [resolveAssembly = () => assembly, updateCheck, verbose = false, subagent] = optional;
  const { mcpServerFilter, child = false } = subagentOptions(subagent);
  const pacoRuntime = createPacoRuntimeExtensions(runtimeIdentity, assembly, resolveAssembly, {
    updateCheck,
    verbose,
    role: child ? "subagent" : "root",
  });
  const extensions: InlineExtension[] = [pacoRuntime.runtime];
  for (const extension of assembly.inlineExtensions) {
    withDisableHint(extension, assembly, () => {
      switch (extension.name) {
        case "paco:task":
          extensions.push(...buildTaskPair(assembly, pacoHome));
          break;
        case "paco:mcp": {
          // Eager, synchronous validation (mirrors paco:hooks below): a bad mcp.json must fail
          // --dry-run and startup immediately. Pi's own createMcpExtension only surfaces
          // LoadedMcpConfig.errors as a soft `ctx.ui.notify(..., "warning")` after session_start
          // (extensions/mcp/index.js's reportProblems) -- not visible enough for AGENTS.md's "failures
          // must be visible" (docs/mcp-design.md; this repo's existing --dry-run contract predates the
          // Pi 0.99 upgrade and is kept here rather than downgraded to Pi's softer default).
          const mcpConfigSource = { pacoHome, resolveAssembly };
          const preflight = loadNativeMcpConfig(mcpConfigSource, process.cwd());
          if (preflight.errors.length > 0) {
            throw new PacoConfigError(`paco:mcp: ${preflight.errors.join("; ")}`);
          }
          // Fail here, before the child session starts: Pi's `session_start` emit swallows a throw
          // from createMcpExtension's own loadConfig, so a bad filter would otherwise let the
          // child run with a silently empty server set (stage-1 review P1-1).
          filterMcpServers(preflight, mcpServerFilter);
          extensions.push(createPacoMcpExtension(mcpConfigSource, mcpServerFilter));
          // Both required alongside paco:mcp (docs/mcp-design.md §2): codemode for the default
          // exposure: "codemode" servers, tool-search for "deferred" exposure. Neither is Pi's own
          // builtin (those are never loaded -- Paco always runs with noExtensions, which in 0.99 also
          // disables builtins, and never adds `-e builtin:*`); these are plain inline copies, so there
          // is no name collision with the (never-instantiated) builtin registry. Both register their
          // tool inactive (defaultActive: false) and Pi's MCP extension only activates them for
          // configured servers, so with no mcp.json they add no tool and no prompt text -- what
          // keeps default-on paco:mcp invisible to the model (K4; scripts/model-snapshot.mjs).
          // codemode's description points at Paco's own reference, not the SDK's docs (src/extensions/codemode.ts).
          extensions.push({ name: "codemode", factory: createPacoCodemodeExtension() });
          extensions.push({ name: "tool-search", factory: createToolSearchExtension() });
          break;
        }
        case "paco:web":
          extensions.push(createWebInlineExtension({ pacoHome }));
          break;
        case "paco:hooks": {
          const effective = resolveEffectiveHooks({
            globalConfigPath: join(pacoHome, "hooks.json"),
            ...(assembly.projectManifest?.loaded === true
              ? {
                  projectConfigPath: join(
                    assembly.projectManifest.root,
                    ".paco",
                    "hooks.json",
                  ),
                }
              : {}),
          });
          extensions.push(
            createHooksInlineExtension({
              hooks: child ? hooksForChild(effective.hooks) : effective.hooks,
              pacoHome,
              agentDir: assembly.agentDir,
              projectAgentsDir:
                assembly.projectManifest?.loaded === true
                  ? join(assembly.projectManifest.root, ".paco", "agents")
                  : undefined,
              projectTrusted: assembly.projectManifest?.loaded === true,
            }),
          );
          break;
        }
      }
    });
  }
  // Last, so Pi's own before_agent_start section edits (MCP's `mcp_servers`) land before Paco forces
  // the prompt (docs/pi-internals.md "system-prompt-forced-last"). Manifest external extensions
  // need no special place: Pi runs them before every inline one, so their section edits land too.
  extensions.push(pacoRuntime.systemPrompt);
  return extensions;
}
