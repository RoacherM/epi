import { homedir } from "node:os";
import { sep } from "node:path";

import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";

import type { PacoRuntimeIdentity } from "./runtime-identity.js";
import { blend, gaussian, type MotionTheme, paintRuns } from "./tui/motion.js";

/** The logo (docs/assets/paco-logo-dark.svg), a parrot head, as pixels: `a` head (blue), `b` beak
 * (gold, open: an upper hook and a lower jaw), `.` empty; the eye is an empty pixel. Two pixel rows
 * make one terminal row, drawn with half blocks: a cell is about twice as tall as it is wide, so the
 * pixels come out about square. No pixel pair mixes head and beak, so one foreground color per cell
 * is enough. */
const LOGO_PIXELS = [
  "....aaaaa.....",
  "..aaaaaaaa....",
  ".aaaaaaaaabb..",
  ".aaaaaaaaabbb.",
  "aaaaa..aabbbbb",
  "aaaaa..aabbbbb",
  "aaaaaaaaa...bb",
  "aaaaaaaaa....b",
  "aaaaaaaabbb...",
  "aaaaaaaa.bb...",
  ".aaaaaaa......",
  "..aaaaaa......",
] as const;
const LOGO_WIDTH = LOGO_PIXELS[0].length;
const PIXEL_COLORS = { a: "syntaxFunction", b: "warning" } as const;
/** What each pixel color brightens toward under the welcome-page shimmer, and how far. */
const SHIMMER = { a: { to: "thinkingHigh", amount: 0.8 }, b: { to: "text", amount: 0.6 } } as const;
// A typo in the bitmap would otherwise draw an uncolored block without any error.
for (const row of LOGO_PIXELS) {
  if (row.length !== LOGO_WIDTH || !/^[.ab]+$/.test(row)) {
    throw new Error(`startup logo: pixel row ${JSON.stringify(row)} is not ${LOGO_WIDTH} of ".", "a", "b"`);
  }
}
// One terminal cell has one foreground color: a head pixel over a beak pixel would be drawn wrong.
for (let y = 0; y + 1 < LOGO_PIXELS.length; y += 2) {
  for (let x = 0; x < LOGO_WIDTH; x += 1) {
    const upper = LOGO_PIXELS[y]![x]!;
    const lower = LOGO_PIXELS[y + 1]![x]!;
    if (upper !== "." && lower !== "." && upper !== lower) {
      throw new Error(`startup logo: pixel rows ${y} and ${y + 1} mix colors in column ${x}`);
    }
  }
}

export type PacoStartupTheme = Pick<Theme, "bold" | "fg" | "italic">;

export interface PacoStartupPageOptions {
  modelName?: string;
  modelProvider?: string;
  modelId?: string;
}

/** One frame of the welcome-page motion (docs/tui-motion-design.md M1): `t` in seconds,
 * `strength` 0..1 scales the parrot's shimmer. */
interface Motion {
  theme: MotionTheme;
  t: number;
  strength: number;
}

// The welcome page plays a short intro, then rests on the static frame: an endless shimmer would
// redraw ~8 rows 24 times a second for as long as the page sits idle (docs/tui-motion-design.md §1:
// no idle cost). Full strength for the first 3s, then an ease-out to nothing at 4s.
const INTRO_FULL_MS = 3000;
const INTRO_MS = 4000;

/** How strongly the welcome page animates `elapsedMs` after it was first drawn; 0 once settled. */
export function welcomeMotionStrength(elapsedMs: number): number {
  if (elapsedMs <= INTRO_FULL_MS) return 1;
  const remaining = Math.max(0, INTRO_MS - elapsedMs) / (INTRO_MS - INTRO_FULL_MS);
  return remaining * remaining;
}

function fit(text: string, width: number): string {
  return truncateToWidth(text, Math.max(0, width), "…", true);
}

function halfBlock(upper: string, lower: string): string {
  if (upper !== "." && lower !== ".") return "█";
  if (upper !== ".") return "▀";
  return lower !== "." ? "▄" : " ";
}

/** How lit a logo cell is by the two diagonal highlights sweeping it (0..1). */
function shimmerAt(x: number, y: number, t: number): number {
  const first = ((t * 24) % 60) - 12;
  const second = 44 - (((t * 16) % 60) - 12);
  return Math.min(1, gaussian(x + y * 0.7 - first, 3.8) + 0.6 * gaussian(x - y * 0.5 - second, 4.5));
}

/** The parrot with the shimmer applied, each cell blended on its own. Unlit cells keep their base
 * color, so at strength 0 this is exactly the static parrot. */
function shimmeringLogoRows(motion: Motion): string[] {
  const rows: string[] = [];
  for (let y = 0; y + 1 < LOGO_PIXELS.length; y += 2) {
    const top = LOGO_PIXELS[y]!;
    const bottom = LOGO_PIXELS[y + 1]!;
    const cells = [];
    for (let x = 0; x < LOGO_WIDTH; x += 1) {
      const upper = top[x]!;
      const lower = bottom[x]!;
      const pixel = (upper !== "." ? upper : lower) as keyof typeof PIXEL_COLORS | ".";
      const glyph = halfBlock(upper, lower);
      if (pixel === ".") {
        cells.push({ glyph, blend: undefined });
        continue;
      }
      const shimmer = SHIMMER[pixel];
      const lit = shimmerAt(x, y, motion.t) * shimmer.amount * motion.strength;
      cells.push({ glyph, blend: blend(motion.theme, PIXEL_COLORS[pixel], shimmer.to, lit < 0.02 ? 0 : lit) });
    }
    rows.push(paintRuns(cells));
  }
  return rows;
}

/** The parrot, one string of LOGO_WIDTH columns per terminal row. */
function logoRows(theme: PacoStartupTheme, motion: Motion | undefined): string[] {
  if (motion !== undefined) return shimmeringLogoRows(motion);
  const rows: string[] = [];
  for (let y = 0; y + 1 < LOGO_PIXELS.length; y += 2) {
    const top = LOGO_PIXELS[y]!;
    const bottom = LOGO_PIXELS[y + 1]!;
    // One color code per run of glyphs, not per glyph.
    const runs: { pixel: string; glyphs: string }[] = [];
    for (let x = 0; x < LOGO_WIDTH; x += 1) {
      const upper = top[x]!;
      const lower = bottom[x]!;
      const pixel = upper !== "." ? upper : lower;
      const glyph = halfBlock(upper, lower);
      const last = runs[runs.length - 1];
      if (last?.pixel === pixel) last.glyphs += glyph;
      else runs.push({ pixel, glyphs: glyph });
    }
    rows.push(runs.map(({ pixel, glyphs }) =>
      pixel === "." ? glyphs : theme.fg(PIXEL_COLORS[pixel as keyof typeof PIXEL_COLORS], glyphs)).join(""));
  }
  return rows;
}

/** The page sits two columns in, like the transcript under it. */
const INDENT = "  ";
/** Columns between the parrot and the text beside it. */
const GAP = 4;
/** The text needs this much room to sit beside the parrot; with less, it goes under the parrot. */
const TEXT_BESIDE_MIN = 34;
const LABEL_WIDTH = 9;

function label(text: string, theme: PacoStartupTheme): string {
  return theme.fg("muted", text.padEnd(LABEL_WIDTH, " "));
}

function separator(theme: PacoStartupTheme): string {
  return theme.fg("dim", " · ");
}

function homeRelative(path: string): string {
  const home = homedir();
  return path === home || path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path;
}

function plural(count: number, noun: string): string {
  return `${count} ${count === 1 ? noun : `${noun}s`}`;
}

function hasModel(options: PacoStartupPageOptions): boolean {
  return options.modelName !== undefined || options.modelId !== undefined;
}

function modelRow(theme: PacoStartupTheme, options: PacoStartupPageOptions): string {
  const name = options.modelName ?? options.modelId;
  if (name === undefined) return `${label("model", theme)}${theme.fg("warning", "none selected")}`;
  const provider = options.modelProvider === undefined
    ? ""
    : `${separator(theme)}${theme.fg("muted", options.modelProvider)}`;
  return `${label("model", theme)}${name}${provider}`;
}

function configRow(identity: PacoRuntimeIdentity, theme: PacoStartupTheme): string {
  const global = identity.manifests.global;
  const path = homeRelative(global.path);
  return global.loaded
    ? `${label("config", theme)}${path}`
    : `${label("config", theme)}${theme.fg("muted", path)}${separator(theme)}${theme.fg("warning", "not created")}`;
}

/** The project's paco.json is untrusted: found, but not loaded until /trust. */
function projectUntrusted(identity: PacoRuntimeIdentity): boolean {
  const project = identity.manifests.project;
  return project.discovery !== "disabled" && project.path !== null && !project.loaded;
}

/** Only when there is something to say: the project has its own paco.json, or --no-project. */
function projectRow(identity: PacoRuntimeIdentity, theme: PacoStartupTheme): string | undefined {
  const project = identity.manifests.project;
  if (project.discovery === "disabled") return `${label("project", theme)}${theme.fg("muted", "off (--no-project)")}`;
  if (project.path === null) return undefined;
  const path = homeRelative(project.path);
  return projectUntrusted(identity)
    ? `${label("project", theme)}${theme.fg("muted", path)}${separator(theme)}${theme.fg("warning", "not trusted")}`
    : `${label("project", theme)}${path}`;
}

function loadedRow(identity: PacoRuntimeIdentity, theme: PacoStartupTheme): string {
  const resources = identity.declaredResources;
  const extensions = resources.inlineExtensions.length + resources.externalExtensions.length;
  const counts = [
    plural(resources.rules.length, "rule"),
    plural(resources.skillRoots.length, "skill folder"),
    plural(extensions, "extension"),
  ];
  return `${label("loaded", theme)}${counts.join(separator(theme))}`;
}

/** The name, the tagline and the facts; every detail beyond these is in /paco. */
function infoRows(identity: PacoRuntimeIdentity, theme: PacoStartupTheme, options: PacoStartupPageOptions): string[] {
  const project = projectRow(identity, theme);
  return [
    `${theme.bold("paco")} ${theme.fg("muted", identity.runtime.version)}`,
    theme.fg("muted", "Compose your own coding agent"),
    "",
    modelRow(theme, options),
    configRow(identity, theme),
    ...(project === undefined ? [] : [project]),
    loadedRow(identity, theme),
  ];
}

/** One line per thing that needs doing; none on a fully set-up machine. */
function nextSteps(identity: PacoRuntimeIdentity, theme: PacoStartupTheme, options: PacoStartupPageOptions): string[] {
  const command = (name: string) => theme.fg("accent", name);
  const say = (text: string) => theme.fg("muted", text);
  const steps: string[] = [];
  if (!hasModel(options)) {
    steps.push(`${say("Type ")}${command("/login")}${say(" or ")}${command("/model")}${say(" to pick a model")}`);
  }
  if (!identity.manifests.global.loaded) {
    const path = homeRelative(identity.manifests.global.path);
    steps.push(`${say("Create ")}${path}${say(" for your own rules and skills, then ")}${command("/reload")}`);
  }
  if (projectUntrusted(identity)) {
    steps.push(`${say("This project has its own paco.json. Type ")}${command("/trust")}${say(" to load it")}`);
  }
  return steps;
}

/** The parrot beside the text when both fit, the parrot above it when only the parrot fits, and
 * just the text below that. */
function brandBlock(theme: PacoStartupTheme, text: string[], room: number, motion: Motion | undefined): string[] {
  if (room >= LOGO_WIDTH + GAP + TEXT_BESIDE_MIN) {
    const parrot = logoRows(theme, motion);
    return Array.from({ length: Math.max(parrot.length, text.length) }, (_, index) =>
      `${parrot[index] ?? " ".repeat(LOGO_WIDTH)}${" ".repeat(GAP)}${text[index] ?? ""}`);
  }
  if (room >= LOGO_WIDTH) return [...logoRows(theme, motion), "", ...text];
  return text;
}

function renderPage(
  identity: PacoRuntimeIdentity,
  theme: PacoStartupTheme,
  terminalWidth: number,
  options: PacoStartupPageOptions,
  motion: Motion | undefined,
): string[] {
  const width = Math.max(1, Math.floor(terminalWidth));
  const block = brandBlock(theme, infoRows(identity, theme, options), width - INDENT.length, motion);
  const steps = nextSteps(identity, theme, options);
  const lines = ["", ...block, ...(steps.length > 0 ? ["", ...steps] : []), ""];
  return lines.map((line) => (line === "" ? "" : fit(`${INDENT}${line}`, width)));
}

/** The static welcome page: the same layout as every animated frame, with nothing lit. */
export function renderPacoStartupPage(
  identity: PacoRuntimeIdentity,
  theme: PacoStartupTheme,
  terminalWidth: number,
  options: PacoStartupPageOptions = {},
): string[] {
  return renderPage(identity, theme, terminalWidth, options, undefined);
}

/** One animated frame at `t` seconds: the parrot shimmers, scaled by `strength` (see
 * welcomeMotionStrength). */
export function renderAnimatedPacoStartupPage(
  identity: PacoRuntimeIdentity,
  theme: PacoStartupTheme & MotionTheme,
  terminalWidth: number,
  options: PacoStartupPageOptions,
  t: number,
  strength = 1,
): string[] {
  return renderPage(identity, theme, terminalWidth, options, { theme, t, strength });
}
