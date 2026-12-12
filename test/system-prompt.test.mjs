import assert from "node:assert/strict";
import test from "node:test";

import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";

import { PACO_PREAMBLE, renderPacoBasePrompt } from "../dist/system-prompt.js";

// The SDK's own renderer, reached by file URL (the package's exports map hides it). Used only to
// check that Paco's rebuilt prompt keeps the SDK's section layout apart from the parts Paco drops.
const sdkPrompt = await import(new URL(
  "../node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js",
  import.meta.url,
));

const skill = {
  name: "fixture-skill",
  description: "A fixture skill.",
  filePath: "/fixture/skills/fixture-skill/SKILL.md",
  baseDir: "/fixture/skills/fixture-skill",
  source: "path",
  disableModelInvocation: false,
};

function options(overrides = {}) {
  return sdkPrompt.normalizeBuildSystemPromptOptions({
    selectedTools: ["read", "bash", "edit"],
    toolSnippets: { read: "Read file contents", bash: "Execute bash commands", edit: "Edit files" },
    toolGuidelines: { read: ["Use read to examine files."] },
    promptGuidelines: ["Be careful."],
    cwd: "/fixture/work",
    contextFiles: [{ path: "/fixture/work/RULES.md", content: "Project rule." }],
    skills: [skill],
    sections: { mcp_servers: "- docs: documentation server" },
    model: { id: "fixture-model-1", name: "Fixture Model", provider: "fixture" },
    ...overrides,
  });
}

test("the SDK's bash guideline still names PI_*, so the filter that drops it is still effective", () => {
  const guidelines = createBashToolDefinition("/fixture/work").promptGuidelines ?? [];
  assert.ok(guidelines.some((rule) => /\bPI_\*/.test(rule)), JSON.stringify(guidelines));
});

const bashGuidelines = createBashToolDefinition("/fixture/work").promptGuidelines ?? [];

/** The SDK's own rendering of `input` (no custom prompt), with only what Paco drops removed: its
 * preamble (Paco's instead), its <docs> section and the bash `PI_*` guideline line. */
function sdkLayout(input) {
  const sections = sdkPrompt.buildSystemPromptSections({ ...input, customPrompt: undefined });
  delete sections.docs;
  sections.preamble = PACO_PREAMBLE;
  if (sections.rules !== undefined) sections.rules = sections.rules.replace(/\n- [^\n]*\bPI_\*[^\n]*/, "");
  return Object.values(sections).join("\n\n");
}

/** What a Paco session hands the renderer: Paco's preamble as the SDK's custom base prompt. */
const session = (overrides = {}) => options({ customPrompt: PACO_PREAMBLE, ...overrides });

test("Paco's prompt is the SDK layout with Paco's preamble, no SDK docs and no PI_* guideline", () => {
  const input = { toolGuidelines: { read: ["Use read to examine files."], bash: bashGuidelines } };
  const paco = renderPacoBasePrompt(session(input));
  assert.equal(paco, sdkLayout(options(input)));
  assert.match(paco, /<tools>[\s\S]*<rules>/);
  assert.doesNotMatch(paco, /running inside pi|PI_\*|pi-coding-agent|\bPi\b|<docs>/);
  assert.match(paco, /<mcp_servers>\n- docs: documentation server\n<\/mcp_servers>$/);
});

test("a section of the same name replaces Paco's in place, not at the end", () => {
  const input = { sections: { rules: "- Own rule.", mcp_servers: "- docs: documentation server" } };
  const replaced = renderPacoBasePrompt(session(input));
  assert.equal(replaced, sdkLayout(options(input)));
  assert.match(replaced, /<\/tools>\n\n<rules>\n- Own rule\.\n<\/rules>\n\n<project_context>/);
  assert.equal(replaced.match(/<rules>/g).length, 1);
});

test("hidden readers keep the SDK's skill hint: the other reader, or no tool named", () => {
  for (const hiddenTools of [["read"], ["read", "bash"]]) {
    const input = { hiddenTools };
    assert.equal(renderPacoBasePrompt(session(input)), sdkLayout(options(input)), hiddenTools.join(","));
  }
});

test("a prompt an extension wrapped gets Paco's tools and rules back, and sections added after it", () => {
  const seen = session({ toolGuidelines: { bash: bashGuidelines }, sections: {} });
  // What the SDK shows the extension as event.systemPrompt: Paco's base, no tools or rules.
  const shown = sdkPrompt.buildSystemPrompt(seen);
  assert.match(shown, /^You are Paco[^\n]*\n\n<project_context>/);
  const wrapped = renderPacoBasePrompt({ ...seen, forceSystemPrompt: `${shown}\n\nSUFFIX` });
  assert.equal(wrapped, `${renderPacoBasePrompt(seen)}\n\nSUFFIX`);
  assert.doesNotMatch(wrapped, /PI_\*/);

  // MCP's handler runs after a Manifest extension and adds <mcp_servers> the wrapper never saw.
  const later = { ...seen, sections: { mcp_servers: "- docs: documentation server" } };
  const withMcp = renderPacoBasePrompt({ ...later, forceSystemPrompt: `${shown}\n\nSUFFIX` });
  assert.equal(withMcp, `${renderPacoBasePrompt(later)}\n\nSUFFIX`);
  assert.match(withMcp, /<mcp_servers>\n- docs: documentation server\n<\/mcp_servers>\n\nSUFFIX$/);
});

test("a full replacement is kept as-is, even one that starts with Paco's preamble", () => {
  const input = session();
  assert.equal(renderPacoBasePrompt({ ...input, forceSystemPrompt: "FORCED" }), "FORCED");
  const own = `${PACO_PREAMBLE}\n\nFULL_OVERRIDE`;
  assert.equal(renderPacoBasePrompt({ ...input, forceSystemPrompt: own }), own);
});

test("any other custom prompt replaces the preamble, tools and rules, as in the SDK", () => {
  const custom = renderPacoBasePrompt(options({ customPrompt: "CUSTOM" }));
  assert.match(custom, /^CUSTOM\n\n<project_context>/);
  assert.doesNotMatch(custom, /<tools>|<rules>/);
  assert.equal(custom, Object.values(sdkPrompt.buildSystemPromptSections(options({ customPrompt: "CUSTOM" }))).join("\n\n"));
});
