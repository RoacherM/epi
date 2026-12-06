import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PACO_PACKAGE_VERSION as PACO_VERSION } from "./fixtures/paco-package-version.mjs";
import { buildInlineExtensions } from "../dist/extensions/index.js";
import { createPacoRuntimeExtensions } from "../dist/extensions/runtime.js";
import { BUILT_IN_EXTENSIONS } from "../dist/manifest.js";
import { createPacoRuntimeIdentity } from "../dist/runtime-identity.js";

function fixture() {
  const assembly = {
    agentDir: "/fixture/paco/state",
    globalManifest: "/fixture/paco/paco.json",
    globalManifestLoaded: true,
    projectDiscovery: "none",
    projectManifest: undefined,
    rules: [],
    rulesText: "",
    skills: [{
      kind: "skill",
      value: "/fixture/paco/skills",
      source: "global",
      declaredIn: "/fixture/paco/paco.json",
    }],
    inlineExtensions: [],
    externalExtensions: [],
    disabledExtensions: [],
  };
  const identity = createPacoRuntimeIdentity({
    pacoVersion: PACO_VERSION,
    pacoHome: "/fixture/paco",
    assembly,
  });
  return { assembly, identity };
}

/** Runs both Paco runtime factories in their inline-list order against one fake `pi`. */
function startPacoRuntime(extensions, pi) {
  extensions.runtime.factory(pi);
  extensions.systemPrompt.factory(pi);
}

/** What the SDK hands before_agent_start: normalized prompt options and its own default prompt,
 * which Paco must never pass on (src/system-prompt.ts). */
const SDK_DEFAULT_PROMPT = "You are a coding assistant running inside pi, a coding agent harness.";
function promptOptions(overrides) {
  return {
    selectedTools: ["read", "bash"],
    hiddenTools: [],
    toolSnippets: { read: "Read file contents", bash: "Execute bash commands" },
    toolGuidelines: { bash: ["You can inspect PI_* environment variables for current model and session details."] },
    promptGuidelines: [],
    appendSystemPrompt: "",
    sections: {},
    contextFiles: [],
    skills: [],
    cwd: "/fixture/work",
    ...overrides,
  };
}
const PACO_BASE = String.raw`You are Paco, a terminal coding agent\.[^\n]*\n\n<tools>[\s\S]*?<\/cwd>`;

const loadedSkill = {
  name: "fixture-skill",
  description: "A fixture skill loaded by Paco.",
  filePath: "/fixture/paco/skills/fixture-skill/SKILL.md",
  disableModelInvocation: false,
};

test("Paco runtime identity is always installed, with the prompt-forcing extension after it", () => {
  const { assembly, identity } = fixture();
  const extensions = buildInlineExtensions(
    assembly,
    "/fixture/paco",
    identity,
  );

  assert.deepEqual(extensions.map((extension) => extension.name), [
    "paco:runtime",
    "paco:system-prompt",
  ]);
});

// Its before_agent_start returns `systemPrompt`, which Pi forces: section edits by any later handler
// (Pi's MCP `mcp_servers`) would be dropped. Every built-in is declared, so a new one -- or any push
// after the loop -- that lands after it fails here.
test("the prompt-forcing extension is last in the inline list with every built-in extension declared", (t) => {
  const { assembly, identity } = fixture();
  const pacoHome = mkdtempSync(join(tmpdir(), "paco-inline-order-"));
  t.after(() => rmSync(pacoHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const declared = Object.keys(BUILT_IN_EXTENSIONS);
  const extensions = buildInlineExtensions(
    {
      ...assembly,
      agentDir: join(pacoHome, "state"),
      inlineExtensions: declared.map((name) => ({ name, source: "global", declaredIn: join(pacoHome, "paco.json") })),
    },
    pacoHome,
    identity,
  );

  const names = extensions.map((extension) => extension.name);
  assert.equal(names[0], "paco:runtime", names.join(", "));
  assert.equal(names.at(-1), "paco:system-prompt", names.join(", "));
  assert.equal(names.filter((name) => name === "paco:system-prompt").length, 1, names.join(", "));
  for (const name of declared) {
    assert.ok(names.includes(name), `${name} was not built: ${names.join(", ")}`);
  }
});

test("Paco runtime identity injects authoritative loaded skills", async () => {
  const { assembly, identity } = fixture();
  const handlers = new Map();
  const commands = new Map();
  const messages = [];
  startPacoRuntime(createPacoRuntimeExtensions(identity, assembly), {
    on(event, handler) {
      handlers.set(event, handler);
    },
    registerCommand(name, command) {
      commands.set(name, command);
    },
    sendMessage(message) {
      messages.push(message);
    },
  });

  const beforeAgentStart = handlers.get("before_agent_start");
  assert.equal(typeof beforeAgentStart, "function");
  const result = await beforeAgentStart({
    type: "before_agent_start",
    prompt: "Which skills are available?",
    systemPrompt: SDK_DEFAULT_PROMPT,
    systemPromptOptions: promptOptions({ skills: [loadedSkill] }),
  });

  assert.match(result.systemPrompt, new RegExp(`^${PACO_BASE}\n\n# Paco Runtime Contract`));
  assert.match(result.systemPrompt, /You are running in Paco, a terminal coding agent\. When asked which runtime, harness or agent you are, answer Paco\./);
  assert.match(result.systemPrompt, /global: \/fixture\/paco\/paco\.json/);
  assert.match(result.systemPrompt, /<available_skills>[\s\S]*fixture-skill/);
  assert.match(result.systemPrompt, /"name": "fixture-skill"/);
  assert.match(result.systemPrompt, /"modelInvocable": true/);
  assert.match(result.systemPrompt, /"stateDir": "\/fixture\/paco\/state"/);
  // Nothing of the SDK's own identity, environment variables or docs reaches the model.
  assert.doesNotMatch(result.systemPrompt, /running inside pi|PI_\*|pi-coding-agent|\bPi\b|"engine"|piDiscoveryPathsLoaded|~\/\.pi/);

  const command = commands.get("paco");
  assert.equal(
    command.description,
    "Show the authoritative Paco runtime and resource inventory",
  );
  await command.handler("", {
    getSystemPromptOptions() {
      return { cwd: "/fixture/work", skills: [loadedSkill] };
    },
  });

  assert.equal(messages.length, 1);
  const report = JSON.parse(messages[0].content);
  assert.equal(messages[0].customType, "paco-runtime");
  assert.equal(report.runtime.name, "Paco");
  assert.deepEqual(Object.keys(report.runtime), ["name", "version"]);
  assert.deepEqual(report.loadedSkills, [{
    name: "fixture-skill",
    description: "A fixture skill loaded by Paco.",
    filePath: "/fixture/paco/skills/fixture-skill/SKILL.md",
    modelInvocable: true,
  }]);
});

test("Paco reload re-resolves Rules and Skill roots", async () => {
  const { assembly, identity } = fixture();
  const handlers = new Map();
  const notifications = [];
  const reloadedAssembly = {
    ...assembly,
    rules: [{
      kind: "rule",
      value: "/fixture/paco/RELOADED.md",
      source: "global",
      declaredIn: "/fixture/paco/paco.json",
    }],
    rulesText: "# Reloaded Rules",
    skills: [{
      kind: "skill",
      value: "/fixture/paco/reloaded-skills",
      source: "global",
      declaredIn: "/fixture/paco/paco.json",
    }],
  };
  startPacoRuntime(createPacoRuntimeExtensions(
    identity,
    assembly,
    () => reloadedAssembly,
  ), {
    on(event, handler) {
      handlers.set(event, handler);
    },
    registerCommand() {},
  });

  await handlers.get("session_start")(
    { type: "session_start", reason: "reload" },
    {
      mode: "print",
      ui: {
        notify(message, level) {
          notifications.push({ message, level });
        },
      },
    },
  );

  assert.deepEqual(
    await handlers.get("resources_discover")({
      type: "resources_discover",
      reason: "reload",
      cwd: "/fixture/work",
    }),
    { skillPaths: ["/fixture/paco/reloaded-skills"] },
  );
  const result = await handlers.get("before_agent_start")({
    type: "before_agent_start",
    prompt: "Use the reloaded configuration",
    systemPrompt: SDK_DEFAULT_PROMPT,
    systemPromptOptions: promptOptions(),
  });
  assert.match(
    result.systemPrompt,
    new RegExp(`^${PACO_BASE}\n\n# Reloaded Rules\n\n# Paco Runtime Contract`),
  );
  assert.match(result.systemPrompt, /reloaded-skills/);
  assert.deepEqual(notifications, [{
    message: "Paco reloaded 1 rule files and 1 skill roots.",
    level: "info",
  }]);
});

// Pi re-runs every extension factory on /reload (and /new, session switch, fork) before it emits
// session_start, so a failed refresh has to keep what an earlier factory run loaded: each reload
// below starts from a fresh `pi`, as Pi's does. The real-runtime check is in rules-skills.test.mjs.
test("failed Paco reload after factories re-run keeps the last valid assembly, not the startup one", async () => {
  const { assembly, identity } = fixture();
  const reloadedAssembly = {
    ...assembly,
    rulesText: "# Reloaded Rules",
    skills: [{
      kind: "skill",
      value: "/fixture/paco/reloaded-skills",
      source: "global",
      declaredIn: "/fixture/paco/paco.json",
    }],
  };
  const resolutions = [
    () => reloadedAssembly,
    () => {
      throw new Error("unknown field \"skillRoots\"");
    },
  ];
  const extensions = createPacoRuntimeExtensions(
    identity,
    assembly,
    () => resolutions.shift()(),
  );
  const notifications = [];
  async function reload() {
    const handlers = new Map();
    startPacoRuntime(extensions, {
      on(event, handler) {
        handlers.set(event, handler);
      },
      registerCommand() {},
    });
    await handlers.get("session_start")(
      { type: "session_start", reason: "reload" },
      {
        mode: "print",
        ui: {
          notify(message, level) {
            notifications.push({ message, level });
          },
        },
      },
    );
    return handlers;
  }

  await reload();
  const handlers = await reload();

  assert.deepEqual(
    await handlers.get("resources_discover")({
      type: "resources_discover",
      reason: "reload",
      cwd: "/fixture/work",
    }),
    { skillPaths: ["/fixture/paco/reloaded-skills"] },
  );
  const result = await handlers.get("before_agent_start")({
    type: "before_agent_start",
    prompt: "Which Rules apply?",
    systemPrompt: SDK_DEFAULT_PROMPT,
    systemPromptOptions: promptOptions(),
  });
  assert.match(result.systemPrompt, new RegExp(`^${PACO_BASE}\n\n# Reloaded Rules\n\n# Paco Runtime Contract`));
  assert.match(result.systemPrompt, /reloaded-skills/);
  assert.deepEqual(notifications, [
    { message: "Paco reloaded 0 rule files and 1 skill roots.", level: "info" },
    { message: "Paco Manifest reload failed: unknown field \"skillRoots\"", level: "error" },
  ]);
});

test("Paco runtime identity states explicitly when no skills are loaded", async () => {
  const { assembly, identity } = fixture();
  let beforeAgentStart;
  startPacoRuntime(createPacoRuntimeExtensions(identity, assembly), {
    on(event, handler) {
      if (event === "before_agent_start") beforeAgentStart = handler;
    },
    registerCommand() {},
  });

  const result = await beforeAgentStart({
    type: "before_agent_start",
    prompt: "Which skills are available?",
    systemPrompt: SDK_DEFAULT_PROMPT,
    systemPromptOptions: promptOptions(),
  });

  assert.match(result.systemPrompt, /"loadedSkills": \[\]/);
});

test("runtime prompt tailors content to interactive-root, headless-root, and subagent audiences", async () => {
  const { assembly, identity } = fixture();
  const capture = async (options, ctx) => {
    let beforeAgentStart;
    startPacoRuntime(createPacoRuntimeExtensions(identity, assembly, undefined, options), {
      on(event, handler) {
        if (event === "before_agent_start") beforeAgentStart = handler;
      },
      registerCommand() {},
    });
    return beforeAgentStart(
      {
        type: "before_agent_start",
        prompt: "hi",
        systemPrompt: SDK_DEFAULT_PROMPT,
        systemPromptOptions: promptOptions(),
      },
      ctx,
    );
  };

  const interactive = await capture(undefined, { hasUI: true });
  assert.match(interactive.systemPrompt, /<paco_runtime_inventory>/);
  assert.doesNotMatch(interactive.systemPrompt, /autonomous|non-interactive/);

  const headless = await capture(undefined, { mode: "print" });
  assert.match(headless.systemPrompt, /<paco_runtime_inventory>/);
  assert.match(headless.systemPrompt, /non-interactive/);

  const subagent = await capture({ role: "subagent" }, { hasUI: false });
  assert.match(subagent.systemPrompt, new RegExp(`^${PACO_BASE}\n\n# Paco Subagent Contract`));
  assert.match(subagent.systemPrompt, /You are a subagent run by Paco for a parent agent/);
  assert.doesNotMatch(subagent.systemPrompt, /running inside pi|PI_\*|\bPi\b/);
  assert.doesNotMatch(subagent.systemPrompt, /<paco_runtime_inventory>/);
  assert.doesNotMatch(subagent.systemPrompt, /Manifest edits|\/reload/);
});

test("runtime prompt omits duplicate skill descriptions and filePaths while /paco keeps them (F01)", async () => {
  const { assembly, identity } = fixture();
  const manySkills = Array.from({ length: 40 }, (_, i) => ({
    name: `skill-${i}`,
    description: `Long description ${i}: ${"x".repeat(400)}`,
    filePath: `/fixture/paco/skills/skill-${i}/SKILL.md`,
    baseDir: `/fixture/paco/skills/skill-${i}`,
    source: "path",
    disableModelInvocation: i % 2 === 0,
  }));
  const handlers = new Map();
  startPacoRuntime(createPacoRuntimeExtensions(identity, assembly), {
    on(event, handler) { handlers.set(event, handler); },
    registerCommand() {},
  });
  const result = await handlers.get("before_agent_start")({
    type: "before_agent_start",
    prompt: "hi",
    systemPrompt: SDK_DEFAULT_PROMPT,
    systemPromptOptions: promptOptions({ skills: manySkills }),
  });
  const inventoryMatch = result.systemPrompt.match(/<paco_runtime_inventory>\n([\s\S]*?)\n<\/paco_runtime_inventory>/);
  assert.ok(inventoryMatch);
  const inventory = JSON.parse(inventoryMatch[1]);
  assert.equal(inventory.loadedSkills.length, 40);
  assert.deepEqual(Object.keys(inventory.loadedSkills[0]).sort(), ["modelInvocable", "name"]);
  assert.ok(Buffer.byteLength(inventoryMatch[1]) < 6000, "inventory must not duplicate skill descriptions");
});

test("paco:system-prompt keeps the forced head stable when mcp_servers changes mid-session (F28)", async () => {
  const { assembly, identity } = fixture();
  const handlers = new Map();
  startPacoRuntime(createPacoRuntimeExtensions(identity, assembly), {
    on(event, handler) { handlers.set(event, handler); },
    registerCommand() {},
  });
  const beforeAgentStart = handlers.get("before_agent_start");
  const first = await beforeAgentStart({
    type: "before_agent_start",
    prompt: "turn 1",
    systemPrompt: SDK_DEFAULT_PROMPT,
    systemPromptOptions: promptOptions({ sections: { mcp_servers: "- mcp__docs (codemode)" } }),
  });
  assert.equal(first.message, undefined);
  assert.match(first.systemPrompt, /<mcp_servers>\n- mcp__docs \(codemode\)\n<\/mcp_servers>/);

  // Background MCP server finishes connecting and adds server instructions.
  const second = await beforeAgentStart({
    type: "before_agent_start",
    prompt: "turn 2",
    systemPrompt: SDK_DEFAULT_PROMPT,
    systemPromptOptions: promptOptions({
      sections: { mcp_servers: "- mcp__docs (codemode): Search the product docs." },
    }),
  });
  assert.equal(second.systemPrompt, first.systemPrompt, "forced system prompt head must stay byte-identical");
  assert.equal(second.message?.display, false);
  assert.match(second.message?.content ?? "", /Search the product docs\./);

  // Unchanged on turn 3: still stable head and no duplicate update message.
  const third = await beforeAgentStart({
    type: "before_agent_start",
    prompt: "turn 3",
    systemPrompt: SDK_DEFAULT_PROMPT,
    systemPromptOptions: promptOptions({
      sections: { mcp_servers: "- mcp__docs (codemode): Search the product docs." },
    }),
  });
  assert.equal(third.systemPrompt, first.systemPrompt);
  assert.equal(third.message, undefined);
});
