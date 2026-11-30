import { type NormalizedBuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
/**
 * Paco's own system prompt (docs/development.md §9.3, decision NM5). The SDK's default prompt
 * introduces the model as running inside the SDK's own harness, tells it about the SDK's `PI_*`
 * environment variables and points it at the SDK package's README/docs/examples. None of that is
 * true of Paco, so it must reach neither the model nor anything else that shows the prompt:
 *
 * - Every Paco session hands the SDK `PACO_PREAMBLE` as its base prompt (`systemPromptOverride`
 *   in src/tui/services.ts and src/dispatch-paco-worker.ts). The SDK then renders it in place of its
 *   own default, without its tools, rules or docs sections, wherever it shows the prompt: the
 *   transcript (session files, `--mode json` events, rpc `get_messages`, exports) and the
 *   `event.systemPrompt` a Manifest extension reads in `before_agent_start`.
 * - `paco:system-prompt`, the last handler, renders what the model receives
 *   (`renderPacoBasePrompt`): the preamble, then the tool and rule sections the SDK leaves out next
 *   to a custom preamble, then everything else from the same `systemPromptOptions` (project context,
 *   skills, cwd, and sections added by earlier handlers such as MCP's `mcp_servers`), and forces it.
 *
 * Section order and tag format follow the SDK's own rendering so the cache-stable prefix keeps its
 * shape: preamble, <tools>, <rules>, <addendum>, <project_context>, <skills>, <cwd>, then the
 * custom sections in insertion order.
 */
export declare const PACO_PREAMBLE = "You are Paco, a terminal coding agent. Help users inspect files, run commands, and modify code.";
/** The prompt Paco sends in place of the SDK's. The session's base prompt is `PACO_PREAMBLE`
 * (`customPrompt`); any other `customPrompt` replaces the preamble and the tool/rule sections, as
 * it does in the SDK. */
export declare function renderPacoBasePrompt(options: NormalizedBuildSystemPromptOptions): string;
//# sourceMappingURL=system-prompt.d.ts.map