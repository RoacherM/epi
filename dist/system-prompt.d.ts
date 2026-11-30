import { type NormalizedBuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
/** The base prompt Paco sends in place of the SDK default. A `customPrompt` (`--system-prompt`)
 * replaces the preamble and the tool/rule sections, as it does in the SDK; a prompt an earlier
 * before_agent_start handler forced (an external extension's override) is kept as-is. */
export declare function renderPacoBasePrompt(options: NormalizedBuildSystemPromptOptions): string;
//# sourceMappingURL=system-prompt.d.ts.map