// Issue #18: codemode keeps its `models` helper, but its description points the model at Paco's own
// reference (docs/model/codemode.md), never at the SDK's docs under node_modules.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { getDocsPath } from "@earendil-works/pi-coding-agent";

import { createPacoCodemodeExtension, PACO_CODEMODE_DOCS } from "../dist/extensions/codemode.js";

const repoDoc = fileURLToPath(new URL("../docs/model/codemode.md", import.meta.url));
const sdkDocs = getDocsPath();

/** Runs Paco's codemode factory against a fake extension API and returns what it registered. */
function registered() {
  const tools = [];
  const pi = {
    registerTool(definition) { tools.push(definition); },
    getAllTools() { return tools; },
    getSettings() { return {}; },
    appendEntry() {},
  };
  createPacoCodemodeExtension()(pi);
  assert.equal(tools.length, 1);
  return tools[0];
}

const loadout = { declared: [], callable: [], getExposure: () => "codemode", getNamespace: () => undefined, getPromptGuidelines: () => [] };

test("codemode keeps the models helper and points at Paco's reference, in both descriptions", () => {
  const tool = registered();
  assert.equal(tool.name, "codemode");
  for (const description of [tool.description, tool.prepareLoadout(loadout).descriptions.codemode]) {
    assert.match(description, /- `models`: classifiers and image generation\. Read (.+) first\./);
    assert.ok(description.includes(`Read ${PACO_CODEMODE_DOCS} first.`), description);
    assert.equal(description.includes(sdkDocs), false, description);
  }
});

test("the reference the model is pointed at exists and is Paco's own", () => {
  assert.equal(PACO_CODEMODE_DOCS, repoDoc);
  assert.equal(existsSync(PACO_CODEMODE_DOCS), true);
  const text = readFileSync(PACO_CODEMODE_DOCS, "utf8");
  assert.match(text, /calls Paco's other tools/);
  assert.match(text, /models\.getAvailableOfType/);
  assert.match(text, /PACO_CODEMODE_MAX_WORKERS/);
  assert.doesNotMatch(text, /\bpi\b|\bPi\b|PI_|pi-coding-agent|\]\([a-z-]+\.md/);
});

test("the wrapped API passes every other member through, bound to the real one", () => {
  const seen = [];
  const pi = {
    registerTool(definition) { this.tool = definition; },
    getAllTools() { return []; },
    // The SDK reads codemode.mode through the API it was given, on every prepareLoadout.
    getSettings() { seen.push(this === pi); return { codemode: { mode: "only" } }; },
    appendEntry() {},
  };
  createPacoCodemodeExtension()(pi);
  pi.tool.prepareLoadout(loadout);
  assert.ok(seen.length > 0 && seen.every(Boolean), JSON.stringify(seen));
});
