import assert from "node:assert/strict";
import test from "node:test";

import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";

import { renderPacoBasePrompt } from "../dist/system-prompt.js";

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
    ...overrides,
  });
}

test("the SDK's bash guideline still names PI_*, so the filter that drops it is still effective", () => {
  const guidelines = createBashToolDefinition("/fixture/work").promptGuidelines ?? [];
  assert.ok(guidelines.some((rule) => /\bPI_\*/.test(rule)), JSON.stringify(guidelines));
});

test("Paco's base prompt is the SDK layout with Paco's preamble, no SDK docs and no PI_* guideline", () => {
  const input = options({
    toolGuidelines: {
      read: ["Use read to examine files."],
      bash: createBashToolDefinition("/fixture/work").promptGuidelines ?? [],
    },
  });
  const paco = renderPacoBasePrompt(input);
  const sdkSections = sdkPrompt.buildSystemPromptSections(options());
  delete sdkSections.docs;
  sdkSections.preamble = "You are Paco, a terminal coding agent. Help users inspect files, run commands, and modify code.";

  assert.equal(paco, Object.values(sdkSections).join("\n\n"));
  assert.doesNotMatch(paco, /running inside pi|PI_\*|pi-coding-agent|\bPi\b|<docs>/);
  assert.match(paco, /<mcp_servers>\n- docs: documentation server\n<\/mcp_servers>$/);
});

test("a section of the same name replaces Paco's in place; a forced prompt passes through untouched", () => {
  const replaced = renderPacoBasePrompt(options({ sections: { cwd: "/elsewhere" } }));
  assert.match(replaced, /<cwd>\n\/elsewhere\n<\/cwd>$/);
  assert.equal(replaced.match(/<cwd>/g).length, 1);

  assert.equal(renderPacoBasePrompt(options({ forceSystemPrompt: "FORCED" })), "FORCED");
});

test("a custom prompt replaces the preamble, tools and rules; hidden tools stay out of the list", () => {
  const custom = renderPacoBasePrompt(options({ customPrompt: "CUSTOM" }));
  assert.match(custom, /^CUSTOM\n\n<project_context>/);
  assert.doesNotMatch(custom, /<tools>|<rules>/);

  const hidden = renderPacoBasePrompt(options({ hiddenTools: ["edit"] }));
  assert.doesNotMatch(hidden, /- edit: Edit files/);
  assert.match(hidden, /- read: Read file contents\n- bash: Execute bash commands\n/);
});
