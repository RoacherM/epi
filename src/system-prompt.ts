import {
  formatSkillsForPrompt,
  type NormalizedBuildSystemPromptOptions,
} from "@earendil-works/pi-coding-agent";

/**
 * Paco's own system prompt (decision NM5). The SDK's default prompt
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
 * shape: preamble, <tools>, <rules>, <addendum>, <project_context>, <skills>, <model>, <cwd>, then
 * the custom sections in insertion order.
 */

export const PACO_PREAMBLE =
  "You are Paco, a terminal coding agent. Help users inspect files, run commands, and modify code.";

/** A guideline that only makes sense inside the SDK's own harness: the SDK's bash/powershell
 * contribution "You can inspect PI_* environment variables ...". Paco does not document those
 * variables, so the rule is dropped (test/system-prompt.test.mjs pins that the SDK still words it
 * with `PI_*`, so a reworded upstream guideline cannot slip past this filter). */
const SDK_ONLY_GUIDELINE = /\bPI_\*/;

function buildRules(options: NormalizedBuildSystemPromptOptions, declaredTools: readonly string[]): string {
  const rules: string[] = [];
  const seen = new Set<string>();
  const addRule = (rule: string): void => {
    const normalized = rule.trim();
    if (normalized.length === 0 || seen.has(normalized) || SDK_ONLY_GUIDELINE.test(normalized)) return;
    seen.add(normalized);
    rules.push(normalized);
  };
  const hasBash = declaredTools.includes("bash");
  const hasPowerShell = declaredTools.includes("powershell");
  const hasSearchTool = ["grep", "find", "ls"].some((name) => declaredTools.includes(name));
  if ((hasBash || hasPowerShell) && !hasSearchTool) {
    if (hasBash && hasPowerShell) addRule("Use bash or PowerShell for file operations like listing, searching, and finding files");
    else if (hasPowerShell) addRule("Use PowerShell for file operations like listing, searching, and finding files");
    else addRule("Use bash for file operations like ls, rg, find");
  }
  for (const name of declaredTools) {
    for (const rule of options.toolGuidelines[name] ?? []) addRule(rule);
  }
  for (const rule of options.promptGuidelines) addRule(rule);
  addRule("Be concise in your responses");
  addRule("Show file paths clearly when working with files");
  return rules.map((rule) => `- ${rule}`).join("\n");
}

function renderProjectContext(contextFiles: NormalizedBuildSystemPromptOptions["contextFiles"]): string {
  return [
    "Project-specific instructions and guidelines:",
    ...contextFiles.map(({ path, content }) => `<project_instructions path="${path}">\n${content}\n</project_instructions>`),
  ].join("\n\n");
}

function skillReadTool(
  options: NormalizedBuildSystemPromptOptions,
  declaredTools: readonly string[],
): "read" | "bash" | "indirect" | undefined {
  // A hidden reader is still reachable through another tool, so skills stay but the hint names no tool.
  const readers = ["read", "bash"] as const;
  return readers.find((tool) => declaredTools.includes(tool))
    ?? (readers.some((tool) => options.selectedTools.includes(tool)) ? "indirect" : undefined);
}

const tag = (name: string, content: string): string => `<${name}>\n${content}\n</${name}>`;

/** The SDK's `model` section text (core/system-prompt.js renderModel, not exported): names the
 * model the request goes to, which the SDK adds because some models reason less without it. */
function renderModel({ id, name, provider }: NonNullable<NormalizedBuildSystemPromptOptions["model"]>): string {
  const details = name === id ? `provider: ${provider}` : `id: ${id}, provider: ${provider}`;
  return `You are powered by the model ${name} (${details}).`;
}

function toolAndRuleSections(options: NormalizedBuildSystemPromptOptions, declaredTools: readonly string[]): string[] {
  const visibleTools = declaredTools.filter((name) => (options.toolSnippets[name] ?? "").length > 0);
  const tools = visibleTools.length > 0
    ? visibleTools.map((name) => `- ${name}: ${options.toolSnippets[name]}`).join("\n")
    : "(none)";
  return [tag("tools", `${tools}\n\nAdditional tools may be available.`), tag("rules", buildRules(options, declaredTools))];
}

/** Paco's tagged sections by name, in order. A Map keeps insertion order and lets a custom section of
 * the same name replace a built-in one in place, as the SDK's section object does. */
function pacoSections(
  options: NormalizedBuildSystemPromptOptions,
  declaredTools: readonly string[],
  toolsAndRules: readonly string[],
): Map<string, string> {
  const sections = new Map<string, string>();
  if (toolsAndRules.length > 0) {
    sections.set("tools", toolsAndRules[0]!);
    sections.set("rules", toolsAndRules[1]!);
  }
  if (options.appendSystemPrompt.length > 0) sections.set("addendum", tag("addendum", options.appendSystemPrompt));
  if (options.contextFiles.length > 0) sections.set("project_context", tag("project_context", renderProjectContext(options.contextFiles)));
  const readTool = skillReadTool(options, declaredTools);
  if (readTool !== undefined && options.skills.length > 0) {
    const skills = formatSkillsForPrompt(options.skills, readTool).trim();
    if (skills.length > 0) sections.set("skills", tag("skills", skills));
  }
  if (options.model !== undefined) sections.set("model", tag("model", renderModel(options.model)));
  sections.set("cwd", tag("cwd", options.cwd.replace(/\\/g, "/")));
  for (const [name, content] of Object.entries(options.sections)) {
    if (content) sections.set(name, tag(name, content));
  }
  return sections;
}

/** A prompt an earlier before_agent_start handler forced. A Manifest extension that wraps
 * `event.systemPrompt` returns the SDK's rendering of Paco's base -- the preamble and every section
 * but tools and rules, which the SDK leaves out next to a custom preamble -- plus its own text. When
 * `forced` starts with exactly that (allowing for custom sections a later handler added, such as
 * MCP's `mcp_servers`, which the wrapper never saw), Paco renders its full prompt and keeps the
 * extension's text after it. Anything else is the extension's own replacement and is kept as-is. */
function unwrapForced(forced: string, preamble: string, sections: ReadonlyMap<string, string>, customNames: ReadonlySet<string>): string {
  const shown = [...sections].filter(([name, text]) => name !== "tools" && name !== "rules" && !(customNames.has(name) && !forced.includes(text)));
  const base = [preamble, ...shown.map(([, text]) => text)].join("\n\n");
  if (!forced.startsWith(base)) return forced;
  return [preamble, ...sections.values()].join("\n\n") + forced.slice(base.length);
}

/** The prompt Paco sends in place of the SDK's. The session's base prompt is `PACO_PREAMBLE`
 * (`customPrompt`); any other `customPrompt` replaces the preamble and the tool/rule sections, as
 * it does in the SDK. */
export function renderPacoBasePrompt(options: NormalizedBuildSystemPromptOptions): string {
  const declaredTools = options.selectedTools.filter((name) => !options.hiddenTools.includes(name));
  const customPrompt = options.customPrompt !== undefined && options.customPrompt.length > 0 && options.customPrompt !== PACO_PREAMBLE
    ? options.customPrompt
    : undefined;
  const toolsAndRules = customPrompt === undefined ? toolAndRuleSections(options, declaredTools) : [];
  const sections = pacoSections(options, declaredTools, toolsAndRules);
  const preamble = customPrompt ?? PACO_PREAMBLE;
  if (options.forceSystemPrompt !== undefined) {
    const customNames = new Set(Object.keys(options.sections).filter((name) => options.sections[name]));
    return unwrapForced(options.forceSystemPrompt, preamble, sections, customNames);
  }
  return [preamble, ...sections.values()].join("\n\n");
}
