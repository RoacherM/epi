import assert from "node:assert/strict";
import test from "node:test";

import { visibleWidth } from "@earendil-works/pi-tui";

import { PACO_PACKAGE_VERSION as PACO_VERSION } from "./fixtures/paco-package-version.mjs";
import { createPacoRuntimeExtensions } from "../dist/extensions/runtime.js";
import { renderAnimatedPacoStartupPage, renderPacoStartupPage, welcomeMotionStrength } from "../dist/startup-page.js";
import { piTui } from "../dist/tui/pi-tui.js";
import { createPacoTheme } from "../dist/tui/theme.js";

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const theme = {
  bold: (text) => text,
  fg: (_color, text) => text,
  italic: (text) => text,
};
const stripAnsi = (text) => text.replace(/\x1b\[[0-9;]*m/g, "");

const identity = {
  runtime: {
    name: "Paco",
    version: PACO_VERSION,
  },
  paths: {
    pacoHome: "/fixture/.paco",
    stateDir: "/fixture/.paco/state",
  },
  manifests: {
    global: {
      path: "/fixture/.paco/paco.json",
      loaded: false,
    },
    project: {
      discovery: "none",
      path: null,
      trusted: null,
      loaded: false,
    },
  },
  resourcePolicy: {
    discovery: "manifest-and-fixed-skill-roots",
    relativePaths: "declaring-manifest-directory",
    fixedSkillRoots: ["~/.agents/skills", "<pacoHome>/skills", "<trusted project>/.paco/skills"],
    piDiscoveryPathsLoaded: false,
  },
  declaredResources: {
    rules: [],
    skillRoots: [],
    inlineExtensions: [],
    externalExtensions: [],
  },
};

const assembly = {
  agentDir: "/fixture/.paco/state",
  globalManifest: "/fixture/.paco/paco.json",
  globalManifestLoaded: false,
  projectDiscovery: "none",
  projectManifest: undefined,
  rules: [],
  rulesText: "",
  skills: [],
  inlineExtensions: [],
  externalExtensions: [],
};

// The whole logo, row by row: a parrot head, the eye on row 3 and the beak open on the right (upper hook, lower jaw).
const LOGO_ROWS = [
  "  ▄▄█████▄    ",
  " ███████████▄ ",
  "█████  ███████",
  "█████████   ▀█",
  "████████▀██   ",
  " ▀██████      ",
];
// Each parrot row starts two columns in; the text beside it (or padding) follows.
const LOGO = new RegExp(LOGO_ROWS.map((row) => `^ {2}${escapeRegExp(row)}.*$`).join("\\n"), "m");
// The parrot with the name beside it, on its first row.
const BESIDE = /▄▄█████▄ {8}paco /;
const withModel = { modelName: "MoonshotAI: Kimi K2.5", modelProvider: "openrouter", modelId: "moonshotai/kimi-k2.5" };
const withProject = (project) => ({ ...identity, manifests: { ...identity.manifests, project } });
const setUp = { ...identity, manifests: { ...identity.manifests, global: { ...identity.manifests.global, loaded: true } } };

function assertFits(lines, width) {
  for (const line of lines) {
    assert.ok(
      visibleWidth(line) <= width,
      `${JSON.stringify(line)} exceeds ${width} columns`,
    );
  }
}

test("the welcome page shows the parrot, the name and the facts, with no frame or headings", () => {
  const lines = renderPacoStartupPage(identity, theme, 120, withModel);
  const output = lines.join("\n");

  assertFits(lines, 120);
  assert.match(output, LOGO);
  assert.match(output, BESIDE);
  assert.match(output, new RegExp(`paco ${escapeRegExp(PACO_VERSION)}`));
  assert.match(output, /Compose your own coding agent/);
  assert.match(output, /model {4}MoonshotAI: Kimi K2\.5 · openrouter/);
  assert.match(output, /config {3}\/fixture\/\.paco\/paco\.json · not created/);
  assert.match(output, /loaded {3}0 rules · 0 skill folders · 0 extensions/);
  assert.doesNotMatch(output, /project/, "no project row without a project paco.json");
  assert.doesNotMatch(output, /ASSEMBLY|COMPOSITION|CONFIGURE|Welcome back|identity|Tip:|[╭╰│─]/);
  assert.doesNotMatch(output, /\bPi\b/);
});

test("next steps appear only for what needs doing", () => {
  const fresh = renderPacoStartupPage(identity, theme, 120).join("\n");
  assert.match(fresh, /model {4}none selected/);
  assert.match(fresh, /^ {2}Type \/login or \/model to pick a model/m);
  assert.match(fresh, /^ {2}Create \/fixture\/\.paco\/paco\.json for your own rules and skills, then \/reload/m);

  const ready = renderPacoStartupPage(setUp, theme, 120, withModel);
  assert.match(ready.join("\n"), /config {3}\/fixture\/\.paco\/paco\.json\s*$/m);
  assert.doesNotMatch(ready.join("\n"), /Type|Create|not created|none selected/);
  // Blank line, six parrot rows, blank line: nothing under the facts on a set-up machine.
  assert.equal(ready.length, 8);
});

test("an untrusted project gets a row and a /trust step", () => {
  const untrusted = withProject({ discovery: "ignored", path: "/repo/.paco/paco.json", trusted: false, loaded: false });
  const output = renderPacoStartupPage(untrusted, theme, 120, withModel).join("\n");
  assert.match(output, /project {2}\/repo\/\.paco\/paco\.json · not trusted/);
  assert.match(output, /^ {2}This project has its own paco\.json\. Type \/trust to load it/m);

  const trusted = withProject({ discovery: "loaded", path: "/repo/.paco/paco.json", trusted: true, loaded: true });
  const loaded = renderPacoStartupPage(trusted, theme, 120, withModel).join("\n");
  assert.match(loaded, /project {2}\/repo\/\.paco\/paco\.json\s*$/m);
  assert.doesNotMatch(loaded, /\/trust/);

  const off = renderPacoStartupPage(withProject({ discovery: "disabled", path: null, trusted: null, loaded: false }), theme, 120, withModel);
  assert.match(off.join("\n"), /project {2}off \(--no-project\)/);
  assert.doesNotMatch(off.join("\n"), /\/trust/);
});

test("the parrot sits beside the text when both fit, above it when only the parrot fits, and is dropped below that", () => {
  // Beside needs 2 (indent) + 14 (parrot) + 4 (gap) + 34 (text) = 54 columns; the parrot alone 16.
  for (const width of [54, 80]) {
    const lines = renderPacoStartupPage(identity, theme, width);
    assertFits(lines, width);
    assert.match(lines.join("\n"), BESIDE, `beside at ${width}`);
  }
  for (const width of [53, 30, 16]) {
    const lines = renderPacoStartupPage(identity, theme, width);
    const output = lines.join("\n");
    assertFits(lines, width);
    assert.match(output, LOGO, `parrot at ${width}`);
    assert.doesNotMatch(output, BESIDE, `stacked at ${width}`);
    assert.match(output, /^ {2}paco /m, `name under the parrot at ${width}`);
  }
  for (const width of [15, 12, 1]) {
    const lines = renderPacoStartupPage(identity, theme, width);
    assertFits(lines, width);
    assert.doesNotMatch(lines.join("\n"), /█/, `no parrot at ${width}`);
  }
});

function runtimeHandlers() {
  const handlers = new Map();
  const extension = createPacoRuntimeExtensions(identity, assembly).runtime;
  extension.factory({
    on(event, handler) {
      handlers.set(event, handler);
    },
    registerCommand() {},
    sendMessage() {},
  });
  return handlers;
}

function fakeTui() {
  const tui = { renders: 0, requestRender() { tui.renders += 1; } };
  return tui;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("runtime extension installs the startup page only in TUI mode", async (t) => {
  const handlers = runtimeHandlers();
  const sessionStart = handlers.get("session_start");
  assert.equal(typeof sessionStart, "function");
  t.after(() => handlers.get("session_shutdown")());

  let headerFactory;
  const ui = {
    setHeader(factory) {
      headerFactory = factory;
    },
  };
  await sessionStart({ type: "session_start", reason: "startup" }, {
    mode: "print",
    ui,
  });
  assert.equal(headerFactory, undefined);

  await sessionStart({ type: "session_start", reason: "startup" }, {
    mode: "tui",
    ui,
    model: {
      name: "Fixture Model",
      provider: "fixture-provider",
      id: "fixture-model",
    },
  });
  assert.equal(typeof headerFactory, "function");

  const component = headerFactory(fakeTui(), createPacoTheme("dark"));
  const lines = component.render(80);
  assertFits(lines, 80);
  assert.match(stripAnsi(lines.join("\n")), LOGO);
  assert.match(stripAnsi(lines.join("\n")), /Fixture Model/);
  assert.equal(typeof component.invalidate, "function");
});

// docs/tui-motion-design.md §5.1: every frame keeps the static page's text and fits the width.
test("animated welcome frames keep the static page's text and fit every width", () => {
  const real = createPacoTheme("dark");
  for (const width of [12, 40, 44, 80, 88, 108, 120]) {
    const still = renderPacoStartupPage(identity, real, width).map(stripAnsi);
    for (const t of [0, 0.37, 1.1, 2.5, 7.9, 1234.5]) {
      const frame = renderAnimatedPacoStartupPage(identity, real, width, {}, t);
      assertFits(frame, width);
      assert.deepEqual(frame.map(stripAnsi), still, `width ${width}, t ${t}`);
    }
  }
});

test("the parrot shimmers: frames differ over time", () => {
  const real = createPacoTheme("dark");
  const frames = [0.2, 0.9, 1.6].map((t) => renderAnimatedPacoStartupPage(identity, real, 120, {}, t).join("\n"));
  assert.notEqual(frames[0], frames[1]);
  assert.notEqual(frames[1], frames[2]);
});

// docs/tui-motion-design.md §3.1: the blend follows the theme's color mode.
test("animated colors are 24-bit in truecolor and indexed in 256-color mode", () => {
  // Both modes pinned: the default depends on the terminal running the tests (CI is not truecolor).
  const themeIn = (trueColor) => {
    piTui.setCapabilityOverrides({ trueColor });
    try {
      return createPacoTheme("dark");
    } finally {
      piTui.setCapabilityOverrides({});
      piTui.resetCapabilitiesCache();
    }
  };
  const indexed = themeIn(false);
  assert.equal(indexed.getColorMode(), "256color");
  const frame = renderAnimatedPacoStartupPage(identity, indexed, 120, {}, 0.9).join("\n");
  assert.doesNotMatch(frame, /\x1b\[38;2;/);
  assert.match(frame, /\x1b\[38;5;\d+m/);
  const full = themeIn(true);
  assert.equal(full.getColorMode(), "truecolor");
  assert.match(renderAnimatedPacoStartupPage(identity, full, 120, {}, 0.9).join("\n"), /\x1b\[38;2;/);
});

// docs/tui-motion-design.md §3.2: the timer runs while the transcript draws the page and stops
// itself one tick after it stops (the first message hides the header), with no further renders.
test("the welcome page's redraw timer stops itself once the page is no longer drawn", async (t) => {
  const handlers = runtimeHandlers();
  t.after(() => handlers.get("session_shutdown")());
  let headerFactory;
  await handlers.get("session_start")({ type: "session_start", reason: "startup" }, {
    mode: "tui",
    ui: { setHeader(factory) { headerFactory = factory; }, setStatus() {}, notify() {} },
  });
  const tui = fakeTui();
  const header = headerFactory(tui, createPacoTheme("dark"));

  // Drawn on every requested render, as the transcript does while it has no messages.
  const draw = setInterval(() => header.render(100), 20);
  await sleep(200);
  clearInterval(draw);
  assert.ok(tui.renders >= 2, `the page should keep redrawing while shown (got ${tui.renders})`);

  // No longer drawn: at most the one tick already in flight requests a render, then nothing.
  await sleep(100);
  const settled = tui.renders;
  await sleep(200);
  assert.equal(tui.renders, settled, "no renders once the page is no longer drawn");

  // /new shows the page again: drawing it restarts the timer.
  header.render(100);
  await sleep(100);
  assert.ok(tui.renders > settled, "drawing the page again restarts the timer");
});

test("the intro runs at full strength for 3s, eases out, and is still from 4s on", () => {
  assert.equal(welcomeMotionStrength(0), 1);
  assert.equal(welcomeMotionStrength(3000), 1);
  const easing = [3200, 3500, 3800].map(welcomeMotionStrength);
  assert.ok(easing[0] > easing[1] && easing[1] > easing[2] && easing[2] > 0, easing.join(", "));
  assert.equal(welcomeMotionStrength(4000), 0);
  assert.equal(welcomeMotionStrength(60_000), 0);
  // At strength 0 an animated frame is exactly the static page, so settling never jumps.
  const real = createPacoTheme("dark");
  assert.deepEqual(renderAnimatedPacoStartupPage(identity, real, 120, {}, 2.7, 0), renderPacoStartupPage(identity, real, 120));
});

// An idle welcome page must not keep redrawing (docs/tui-motion-design.md §1: no idle cost).
test("once the intro settles, the welcome page stops redrawing even while it is still shown", async (t) => {
  const handlers = runtimeHandlers();
  t.after(() => handlers.get("session_shutdown")());
  let headerFactory;
  await handlers.get("session_start")({ type: "session_start", reason: "startup" }, {
    mode: "tui",
    ui: { setHeader(factory) { headerFactory = factory; }, setStatus() {}, notify() {} },
  });
  const tui = fakeTui();
  const real = createPacoTheme("dark");
  const header = headerFactory(tui, real);
  const draw = setInterval(() => header.render(100), 20);
  t.after(() => clearInterval(draw));
  await sleep(4300);
  const settled = tui.renders;
  await sleep(300);
  assert.equal(tui.renders, settled, "no timer-driven renders after the intro");
  assert.deepEqual(header.render(100), renderPacoStartupPage(identity, real, 100));
});

test("session_shutdown stops the welcome page's timer", async () => {
  const handlers = runtimeHandlers();
  let headerFactory;
  await handlers.get("session_start")({ type: "session_start", reason: "startup" }, {
    mode: "tui",
    ui: { setHeader(factory) { headerFactory = factory; }, setStatus() {}, notify() {} },
  });
  const tui = fakeTui();
  const header = headerFactory(tui, createPacoTheme("dark"));
  header.render(100);
  handlers.get("session_shutdown")();
  await sleep(150);
  assert.equal(tui.renders, 0);
});
