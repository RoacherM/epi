import {
  formatSkillsForPrompt,
  type NormalizedBuildSystemPromptOptions,
} from "@earendil-works/pi-coding-agent";

/**
 * Paco's own base system prompt (docs/development.md §9.4). The SDK renders a default prompt that
 * introduces the model as running inside the SDK's own harness, tells it about the SDK's `PI_*`
 * environment variables and points it at the SDK package's README/docs/examples. None of that is
 * true of Paco, so Paco does not append to the SDK prompt: `paco:system-prompt` rebuilds the whole
 * prompt from the same `systemPromptOptions` the SDK would have used (tool snippets, tool and prompt
 * guidelines, project context, skills, cwd, and sections added by earlier handlers such as MCP's
 * `mcp_servers`) and forces it.
 *
 * Section order and tag format follow the SDK's own rendering so the cache-stable prefix keeps its
 * shape: preamble, <tools>, <rules>, <addendum>, <project_context>, <skills>, <cwd>, then the
 * custom sections in insertion order.
 */

const PREAMBLE =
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

/** The base prompt Paco sends in place of the SDK default. A `customPrompt` (`--system-prompt`)
 * replaces the preamble and the tool/rule sections, as it does in the SDK; a prompt an earlier
 * before_agent_start handler forced (an external extension's override) is kept as-is. */
export function renderPacoBasePrompt(options: NormalizedBuildSystemPromptOptions): string {
  if (options.forceSystemPrompt !== undefined) return options.forceSystemPrompt;
  const declaredTools = options.selectedTools.filter((name) => !options.hiddenTools.includes(name));
  const customPrompt = options.customPrompt !== undefined && options.customPrompt.length > 0 ? options.customPrompt : undefined;
  // A Map keeps insertion order and lets a custom section of the same name replace a built-in one
  // in place, as the SDK's section object does.
  const sections = new Map<string, string>();
  if (customPrompt === undefined) {
    const visibleTools = declaredTools.filter((name) => (options.toolSnippets[name] ?? "").length > 0);
    const tools = visibleTools.length > 0
      ? visibleTools.map((name) => `- ${name}: ${options.toolSnippets[name]}`).join("\n")
      : "(none)";
    sections.set("tools", `${tools}\n\nAdditional tools may be available.`);
    sections.set("rules", buildRules(options, declaredTools));
  }
  if (options.appendSystemPrompt.length > 0) sections.set("addendum", options.appendSystemPrompt);
  if (options.contextFiles.length > 0) sections.set("project_context", renderProjectContext(options.contextFiles));
  const readTool = skillReadTool(options, declaredTools);
  if (readTool !== undefined && options.skills.length > 0) {
    const skills = formatSkillsForPrompt(options.skills, readTool).trim();
    if (skills.length > 0) sections.set("skills", skills);
  }
  sections.set("cwd", options.cwd.replace(/\\/g, "/"));
  for (const [name, content] of Object.entries(options.sections)) {
    if (content) sections.set(name, content);
  }
  const tagged = [...sections].map(([name, content]) => `<${name}>\n${content}\n</${name}>`);
  return [customPrompt ?? PREAMBLE, ...tagged].join("\n\n");
}
