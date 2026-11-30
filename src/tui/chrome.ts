// grok-build chrome (docs/tui-design.md 4.1, grok notes 2.1-2.2): header bar, user message block,
// turn status row, framed prompt, shortcuts bar. Pure render functions of the state they are given.
import { homedir } from "node:os";
import { basename, sep } from "node:path";

import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Component, EditorComponent, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";

import type { InspectTarget } from "./buffer/inspector.js";
import { GLYPHS, spinFrame } from "./glyphs.js";
import { TURN_COLUMNS } from "./measure.js";
import { imageLabelNumbers } from "./paste-chips.js";
import { piTui } from "./pi-tui.js";

const { truncateToWidth, visibleWidth } = piTui;

/** Shared with assistant-block.ts (the assistant-message timestamp reuses this row layout). */
export function fit(text: string, width: number): string {
  return truncateToWidth(text, Math.max(0, width), "…");
}

/** Left and right segments on one row; the left side is truncated first. */
/** Columns kept free for a message's time on every row ("12:00 PM"), so text wraps at the same place
 * whatever the time reads; a longer locale string widens it. */
export function clockColumns(clock: string): number {
  return Math.max(8, visibleWidth(clock));
}

export function spread(left: string, right: string, width: number): string {
  const rightWidth = visibleWidth(right);
  if (rightWidth >= width) return fit(right, width);
  const leftFitted = fit(left, width - rightWidth - 1);
  return `${leftFitted}${" ".repeat(Math.max(1, width - visibleWidth(leftFitted) - rightWidth))}${right}`;
}

/** grok: `~` for home, middle components shortened to their first letter, last two kept full. */
export function shortenPath(path: string, home = homedir()): string {
  const withHome = path === home || path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path;
  const parts = withHome.split(sep);
  return parts
    .map((part, index) => (index === 0 || index >= parts.length - 2 || part === "" ? part : [...part][0]))
    .join(sep);
}

export function formatTokens(count: number): string {
  if (count < 1000) return String(count);
  const units = ["K", "M", "B"];
  let value = count / 1000;
  let unit = 0;
  // 999.5 and up would round to "1000"; carry into the next unit instead.
  while (value >= 999.5 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  const text = value >= 100 ? String(Math.round(value)) : value.toFixed(1).replace(/\.0$/, "");
  return `${text}${units[unit]}`;
}

/** Shared with transcript.ts (turn footer) and assistant-block.ts (thinking duration). */
export function formatDuration(ms: number): string {
  const seconds = ms / 1000;
  const tenths = seconds.toFixed(1);
  if (seconds < 60 && tenths !== "60.0") return `${tenths}s`;
  // From a minute on, only h, m and s (docs/tui-one-column-design.md §2.2), zero parts left out.
  const total = Math.max(60, Math.floor(seconds));
  const parts: Array<[number, string]> = [[Math.floor(total / 3600), "h"], [Math.floor((total % 3600) / 60), "m"], [total % 60, "s"]];
  return parts.filter(([value]) => value > 0).map(([value, unit]) => `${value}${unit}`).join("");
}

function line(render: (width: number) => string): Component {
  return { render: (width) => [render(width)], invalidate() {} };
}

// ── header bar ────────────────────────────────────────────────────────────────

export interface HeaderState {
  branch: string | undefined;
  cwd: string;
  contextTokens: number | undefined;
  contextWindow: number | undefined;
}

export function headerBar(theme: Theme, state: () => HeaderState): Component {
  return line((width) => {
    const { branch, cwd, contextTokens, contextWindow } = state();
    const left = `${branch === undefined ? "" : `${theme.fg("dim", branch)} `}${theme.fg("text", shortenPath(cwd))}`;
    const right = contextWindow === undefined
      ? ""
      : theme.fg("text", `${formatTokens(contextTokens ?? 0)} / ${formatTokens(contextWindow)}`);
    return spread(left, right, width);
  });
}

// ── user message block ────────────────────────────────────────────────────────

// The notes Pi appends to a prompt's text after the user's own words when it resizes or converts an
// image (utils/image-resize.js's formatDimensionNote, utils/image-process.js's conversionHint;
// docs/pi-internals.md `image-hint-wording`). The model still gets them; the transcript hides them
// (D9). `[Image omitted: ...]` failure notes are not listed here on purpose: failures stay visible.
const IMAGE_HINT_LINE = /^\[(?:Image: original \d+x\d+, displayed at \d+x\d+\. Multiply coordinates by \d+(?:\.\d+)? to map to original image\.|Image converted from [^\s\]]+ to [^\s\]]+\.)\]$/;

const IMAGE_OMITTED_LINE = /^\[Image omitted: [^\]]*\]$/;

/** Drops Pi's resize/convert notes from the block of note lines at the end of `text` (Pi appends
 * them per image, in order, after a blank line); `[Image omitted: ...]` lines in that block stay. */
export function withoutImageHints(text: string): string {
  const lines = text.trimEnd().split("\n");
  let start = lines.length;
  while (start > 0 && (IMAGE_HINT_LINE.test(lines[start - 1] ?? "") || IMAGE_OMITTED_LINE.test(lines[start - 1] ?? ""))) start -= 1;
  const tail = lines.slice(start);
  if (!tail.some((line) => IMAGE_HINT_LINE.test(line))) return text;
  return [...lines.slice(0, start), ...tail.filter((line) => !IMAGE_HINT_LINE.test(line))].join("\n").trimEnd();
}

const FILE_BLOCK_RE = /<file name="([^"]*)">[\s\S]*?<\/file>\n?/g;

/** The text parts of a user message's content, joined. */
export function messageText(content: unknown): string {
  return typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.filter((part): part is { type: "text"; text: string } => part?.type === "text").map((part) => part.text).join("")
      : "";
}

/** A user message's own display text: `<file name="...">...</file>` blocks (file-arguments.ts's
 * `@file` inlining) collapse to `[File: name]` and Pi's image notes are hidden (D9); this only
 * affects what's drawn in the transcript (item 5, docs/tui-design.md 4.3's 发送 row). An image
 * sent from the editor already has its `[Image #N]` label in the text, which the model sees too
 * (D11). Image parts beyond the text's labels (an extension's `sendUserMessage`, the `@pic.png`
 * startup message, sessions from before D11) show as `[Image]`, unnumbered; a label written twice
 * counts once, as in paste-chips.ts's labelStoredImages (D36). */
function displayText(content: unknown): string {
  const text = messageText(content);
  const imageCount = Array.isArray(content) ? content.filter((part) => part?.type === "image").length : 0;
  const withFileChips = (imageCount > 0 ? withoutImageHints(text) : text).replace(FILE_BLOCK_RE, (_match, name: string) => `[File: ${basename(name)}]\n`).trim();
  const unlabelled = Math.max(0, imageCount - new Set(imageLabelNumbers(withFileChips)).size);
  const images = Array.from({ length: unlabelled }, () => "[Image]").join(" ");
  return [withFileChips, images].filter((part) => part !== "").join("\n");
}

const COLLAPSED_LINES = 3;
/** A line holding nothing but `[Image #N]` / `[Image]` / `[File: name]` chips (image labels and
 * what displayText() emits for unlabelled images and `@file` blocks). */
const CHIP_ONLY_LINE = /^\s*(?:\[(?:Image(?: #\d+)?|File: [^\]\n]*)\]\s*)+$/;

/** The text up to its `COLLAPSED_LINES`-th logical line, and how many lines were cut after it.
 * Chip-only lines don't count toward the limit: three `@file` arguments plus a one-line question
 * must still show the question. */
function collapseUserText(text: string): { shown: string; hidden: number } {
  const lines = text.split("\n");
  let counted = 0;
  for (let index = 0; index < lines.length; index += 1) {
    if (CHIP_ONLY_LINE.test(lines[index] ?? "")) continue;
    counted += 1;
    if (counted > COLLAPSED_LINES) return { shown: lines.slice(0, index).join("\n"), hidden: lines.length - index };
  }
  return { shown: text, hidden: 0 };
}

// OSC 133 semantic-prompt zones, marked the way Pi's user-message.js (L39-46) and
// assistant-message.js (L60-68) mark theirs: TuiAltScreen.scrollToPrompt (Ctrl+Up/Down) stops on
// rows that start with the A marker, and the layout strips these prefixes before painting a row.
const PROMPT_ZONE_START = "\x1b]133;A\x07";
const PROMPT_ZONE_END = "\x1b]133;B\x07\x1b]133;C\x07";
const PROMPT_ZONE_PREFIX = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;

/** Wraps a rendered block in a prompt zone (a no-op for an empty one, as in Pi). */
export function markPromptZone(lines: string[]): string[] {
  if (lines.length === 0) return lines;
  const marked = [...lines];
  marked[0] = PROMPT_ZONE_START + marked[0];
  marked[marked.length - 1] = PROMPT_ZONE_END + marked[marked.length - 1];
  return marked;
}

/** A row's leading zone markers, and the rest of it. */
export function splitPromptZone(line: string): { marker: string; rest: string } {
  const marker = PROMPT_ZONE_PREFIX.exec(line)?.[0] ?? "";
  return { marker, rest: line.slice(marker.length) };
}

/** Full-width `userMessageBg` block with one row of padding, `❯ text` and the time on the right.
 * Collapses past `COLLAPSED_LINES` *logical* lines (not wrapped rows) to `… +N lines` -- observed in
 * grok 1.0.44 (docs/tui-design.md 4.2/4.3): a sent 12-line paste renders as its first 3 lines then
 * `…`. Counting logical lines, not wrapped rows, means a single long line never collapses just
 * because a narrow terminal wraps it into more than 3 screen rows. A click on that row opens the
 * whole message in the inspector; the extensions' all-blocks toggle expands it in place. */
export class UserMessageBlock implements Component {
  private readonly text: string;
  private expanded = false;
  /** The row of the last render that reads `… +N lines`, if any. */
  private moreRow: number | undefined;

  constructor(
    private readonly theme: Theme,
    content: unknown,
    private readonly time: Date,
    private readonly onInspect?: (target: InspectTarget) => void,
  ) {
    this.text = displayText(content);
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "click" || event.button !== "left" || this.onInspect === undefined) return undefined;
    if (this.moreRow === undefined || event.y !== this.moreRow) return undefined;
    const lines = this.text.split("\n");
    this.onInspect({ title: "Message", subtitle: `${lines.length} lines`, lines, firstLineNumber: 1, text: this.text, wrap: true });
    return { handled: true };
  }

  setExpanded(expanded: boolean): void {
    this.expanded = expanded;
  }

  render(fullWidth: number): string[] {
    // The bar spans the turn's column, not the terminal (docs/tui-one-column-design.md §2.1).
    const width = Math.min(fullWidth, TURN_COLUMNS);
    const paint = (content: string) => this.theme.bg("userMessageBg", content + " ".repeat(Math.max(0, width - visibleWidth(content))));
    const clock = this.theme.fg("muted", this.time.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }));
    const bodyWidth = Math.max(1, width - 4 - clockColumns(clock) - 3);
    const { shown, hidden } = this.expanded ? { shown: this.text, hidden: 0 } : collapseUserText(this.text);
    const lines = piTui.wrapTextWithAnsi(shown, bodyWidth);
    const rows = lines.map((text, index) => {
      const prefix = index === 0 ? `${this.theme.fg("muted", GLYPHS.user)} ` : "  ";
      const left = `  ${prefix}${this.theme.fg("userMessageText", text)}`;
      return index === 0 ? spread(left, `${clock}  `, width) : fit(left, width);
    });
    // After the top padding row and the text rows.
    this.moreRow = hidden > 0 ? rows.length + 1 : undefined;
    if (hidden > 0) {
      const hint = this.onInspect === undefined ? "" : " (click to view)";
      rows.push(fit(`    ${this.theme.fg("muted", `… +${hidden} ${hidden === 1 ? "line" : "lines"}${hint}`)}`, width));
    }
    return markPromptZone([paint(""), ...rows.map(paint), paint("")]);
  }

  invalidate(): void {}
}

// ── turn status row ───────────────────────────────────────────────────────────

// Frame interval for an extension's custom frames that don't set one.
const SPINNER_MS = 133;
// docs/tui-motion-design.md §3.2: one tick for the status row and every running rail it redraws.
const MOTION_TICK_MS = 80;

/** Pi's WorkingIndicatorOptions (ui.setWorkingIndicator): custom frames drawn verbatim, `[]` hides
 * the indicator. Undefined means Paco's built-in rotating x (docs/tui-glyphs-design.md §7). */
export interface WorkingIndicator {
  frames?: string[];
  intervalMs?: number;
}

export interface TurnState {
  startedAt: number;
  phaseStartedAt: number;
  activity: string;
  outputTokens: number;
  /** Output of this turn's finished messages, already counted in the session stats (folded at
   * message_end); `outputTokens` is only the in-flight message, so the two never double-count. */
  committedOutput: number;
  estimated: boolean;
}

/** `× Waiting for response… 2.4s ····· 2.4s ⇣2.3k [stop]`; zero rows when idle. */
export class TurnStatus implements Component {
  private timer: NodeJS.Timeout | undefined;
  private indicator: WorkingIndicator | undefined;

  constructor(
    private readonly theme: Theme,
    private readonly state: () => TurnState | undefined,
    private readonly requestRender: () => void,
  ) {}

  /** `ui.setWorkingIndicator`; undefined restores the built-in. */
  setIndicator(indicator: WorkingIndicator | undefined): void {
    this.indicator = indicator;
  }

  /** The indicator glyphs followed by their separating space, or "" when hidden. */
  private indicatorText(now: number): string {
    const custom = this.indicator?.frames;
    if (custom !== undefined) {
      if (custom.length === 0) return "";
      const interval = this.indicator?.intervalMs !== undefined && this.indicator.intervalMs > 0 ? this.indicator.intervalMs : SPINNER_MS;
      return `${custom[Math.floor(now / interval) % custom.length] ?? ""} `;
    }
    return `${this.theme.fg("accent", spinFrame(now))} `;
  }

  render(width: number): string[] {
    const turn = this.state();
    if (turn === undefined) {
      this.stop();
      return [];
    }
    this.timer ??= setInterval(this.requestRender, MOTION_TICK_MS).unref();
    const now = Date.now();
    const phase = width >= 60 ? ` ${this.theme.fg("muted", formatDuration(now - turn.phaseStartedAt))}` : "";
    const left = `${this.indicatorText(now)}${this.theme.fg("text", turn.activity)}${phase}`;
    const totalOutput = turn.committedOutput + turn.outputTokens;
    const tokens = totalOutput > 0 ? ` ${turn.estimated ? "~" : ""}⇣${formatTokens(totalOutput).toLowerCase()}` : "";
    const elapsedMs = now - turn.startedAt;
    // Whole-turn average: tool runs drag it down, and under 1s of streaming the quotient is noise.
    const speed = width >= 80 && totalOutput > 0 && elapsedMs >= 1000
      ? ` · ${turn.estimated ? "~" : ""}${Math.round(totalOutput / (elapsedMs / 1000))} tok/s`
      : "";
    const right = `${this.theme.fg("muted", `${formatDuration(elapsedMs)}${tokens}${speed}`)} ${this.theme.fg("muted", "[stop]")}`;
    return [spread(left, right, width)];
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  invalidate(): void {}
}

// ── status line (prompt frame's bottom-right label) ─────────────────────────
// docs/statusbar-design.md: session token stats next to the model label. The formatter is a slot
// (app.ts): defaultStatusLine is what ships, but an extension can replace it wholesale through
// ui.setStatusLine -- the built-in is one formatter among equals, not privileged code.

export interface StatusLineStats {
  /** Model name or id (not pre-composed with the level); undefined when no model is available. */
  model: string | undefined;
  thinkingLevel: string | undefined;
  /** All prompt tokens sent this session: input + cacheRead + cacheWrite. */
  input: number;
  /** Completed output tokens this session plus the running turn's live count, if any. */
  output: number;
  /** The running turn's not-yet-committed output (the live part of `output`); undefined when idle. */
  liveOutputTokens: number | undefined;
  /** Part of `output` is a chars/4 estimate because the provider hasn't reported usage yet. */
  outputEstimated: boolean;
  cacheRead: number;
  cacheWrite: number;
  /** cacheRead / input in [0, 1]; undefined when no message reported cache counters. */
  cacheHitRate: number | undefined;
  /** Context occupancy. The built-in formatter leaves this to the header's top-right corner;
   * extension formatters get it anyway. */
  contextTokens: number | undefined;
  contextWindow: number | undefined;
  /** Session cost at catalog prices, in USD. */
  cost: number;
}

/** Session/token aggregation behind the status line, pure for tests. `liveOutputTokens` is the
 * running turn's un-committed output (app.ts folds each finished message at message_end, so it
 * is never double-counted). */
export function aggregateStatusLineStats(parts: {
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  cost: number;
  model: string | undefined;
  thinkingLevel: string | undefined;
  contextTokens: number | undefined;
  contextWindow: number | undefined;
  liveOutputTokens: number | undefined;
  liveOutputEstimated: boolean;
}): StatusLineStats {
  const input = parts.tokens.input + parts.tokens.cacheRead + parts.tokens.cacheWrite;
  return {
    model: parts.model,
    thinkingLevel: parts.thinkingLevel,
    input,
    output: parts.tokens.output + (parts.liveOutputTokens ?? 0),
    liveOutputTokens: parts.liveOutputTokens,
    outputEstimated: parts.liveOutputEstimated,
    cacheRead: parts.tokens.cacheRead,
    cacheWrite: parts.tokens.cacheWrite,
    // "0% because nothing was ever cached" reads the same as "provider doesn't report
    // caching" -- stay hidden until something was actually written or read.
    cacheHitRate: input === 0 || (parts.tokens.cacheRead === 0 && parts.tokens.cacheWrite === 0) ? undefined : parts.tokens.cacheRead / input,
    contextTokens: parts.contextTokens,
    contextWindow: parts.contextWindow,
    cost: parts.cost,
  };
}

/** Formats the prompt frame's bottom-right label. `width` is the space the frame has for the
 * label (row width minus any scroll hint); returning an empty string or undefined draws no
 * label at all. */
export type StatusLineFormatter = (stats: StatusLineStats, width: number) => string | undefined;

const fmt = (count: number): string => formatTokens(count).toLowerCase();

/** The built-in formatter. Context usage is left to the header's top-right corner by design;
 * the `+ 6` is the frame's border and padding around the label. */
export function defaultStatusLine(stats: StatusLineStats, width: number): string {
  if (stats.model === undefined) return "no model · /login";
  const model = stats.thinkingLevel === undefined ? stats.model : `${stats.model} (${stats.thinkingLevel})`;
  const inOut = `⇡${fmt(stats.input)} ⇣${stats.outputEstimated ? "~" : ""}${fmt(stats.output)}`;
  const cache = stats.cacheHitRate === undefined ? "" : `cache ${Math.round(stats.cacheHitRate * 100)}%`;
  const candidates = [
    [model, inOut, cache],
    [model, inOut],
    [model],
  ];
  for (const parts of candidates) {
    const label = parts.filter((part) => part !== "").join(" · ");
    if (visibleWidth(label) + 6 <= width) return label;
  }
  return model;
}

// ── framed prompt ─────────────────────────────────────────────────────────────

/**
 * Wraps pi-tui's Editor in a rounded frame with `model (level)` on the bottom border. The editor
 * draws its own top and bottom rules (possibly with a `↑ N more` label); those rows are replaced,
 * content rows get side rails, and anything below the bottom rule (autocomplete) stays outside.
 */
/** Columns before the editor's own content starts inside the frame: `│` + space + the 2-column
 * `❯ `/`  ` prompt. Shared by render() and handleMouse() so a click lands on the same character
 * it's drawn on; exported so tests can compute click coordinates without duplicating it. */
export const PROMPT_COLUMNS = 4;

function plainText(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function isBorderRule(text: string): boolean {
  const plain = plainText(text);
  return plain.includes("─") && /^[─↑↓\d\s a-z]+$/.test(plain);
}

/** Item 4 (docs/tui-design.md 4.1/4.2): at ≤12 rows, crop the editor's content down to the row
 * holding the cursor (its reverse-video marker, same as the Editor itself emits it) instead of an
 * arbitrary window -- the point of the cap is to keep editing visible, not just short. Falls back to
 * the last row (unfocused editors don't mark a cursor at all) so this never returns nothing. Returns
 * the window's bounds, not just the cropped slice, so `handleMouse()` can shift a click's `y` by the
 * same `start` offset `render()` cropped by -- otherwise a click lands on the row it would be at
 * without the crop, not the one actually drawn on screen. */
function cropWindow(lines: readonly string[], maxRows: number): { start: number; end: number } {
  if (lines.length <= maxRows) return { start: 0, end: lines.length };
  const cursorIndex = lines.findIndex((line) => line.includes("\x1b[7m"));
  const end = Math.min(lines.length, Math.max(maxRows, (cursorIndex === -1 ? lines.length - 1 : cursorIndex) + 1));
  return { start: end - maxRows, end };
}

function cropToCursor(lines: readonly string[], maxRows: number): string[] {
  const { start, end } = cropWindow(lines, maxRows);
  return lines.slice(start, end);
}

export class PromptFrame implements Component {
  constructor(
    private readonly theme: Theme,
    readonly editor: EditorComponent,
    /** Bottom-right label (model + status line). Receives the label budget: row width minus
     * any scroll hint and joiner (still including the frame's own border allowance), so the
     * formatter degrades before the frame's whole-label cutoff would. */
    private readonly label: (width: number) => string,
    private readonly borderColor: () => (text: string) => string,
    private readonly maxContentRows: () => number | undefined = () => undefined,
  ) {}

  get focused(): boolean {
    return (this.editor as unknown as { focused?: boolean }).focused ?? false;
  }

  set focused(value: boolean) {
    (this.editor as unknown as { focused?: boolean }).focused = value;
  }

  /** Finds the editor's own top/bottom border rows within its rendered output at `inner` width,
   * so render() and handleMouse() agree on which rows are content. */
  private contentBounds(inner: number): { lines: readonly string[]; top: number; bottom: number } {
    const lines = this.editor.render(inner);
    const top = lines.findIndex(isBorderRule);
    let bottom = -1;
    for (let index = lines.length - 1; index > top; index -= 1) {
      if (isBorderRule(lines[index] ?? "")) {
        bottom = index;
        break;
      }
    }
    return { lines, top, bottom };
  }

  render(width: number): string[] {
    const color = this.borderColor();
    // Frame (2 columns each side) plus the `❯ ` prompt column.
    const inner = Math.max(1, width - 6);
    const { lines, top, bottom } = this.contentBounds(inner);
    if (top === -1 || bottom === -1) return lines.map((text) => fit(text, width));

    // Keep the editor's scroll hints (`↑ 3 more`, `↓ 2 more`) inside the new borders.
    const hint = (rule: string) => plainText(rule).replace(/─/g, "").trim();
    const border = (left: string, right: string, text: string) => {
      const label = text === "" ? "" : ` ${text} `;
      const fill = Math.max(0, width - 3 - visibleWidth(label));
      return visibleWidth(label) + 4 <= width
        ? `${color(`${left}─`)}${this.theme.fg("muted", label)}${color(`${"─".repeat(fill - 0)}${right}`)}`
        : color(`${left}${"─".repeat(Math.max(0, width - 2))}${right}`);
    };
    const bottomHint = hint(lines[bottom] ?? "");
    // The hint and the " · " joiner share the row with the label: budget them out before asking
    // the formatter to degrade, or a long hint makes the whole label vanish at once.
    const labelWidth = bottomHint === "" ? width : width - visibleWidth(bottomHint) - 3;
    const bottomLabel = [bottomHint, this.label(labelWidth)].filter((part) => part !== "").join(" · ");
    const out = [border("╭", "╮", hint(lines[top] ?? ""))];
    const maxRows = this.maxContentRows();
    const content = maxRows === undefined ? lines.slice(top + 1, bottom) : cropToCursor(lines.slice(top + 1, bottom), maxRows);
    content.forEach((line, index) => {
      const prompt = index === 0 ? this.theme.fg("muted", "❯ ") : "  ";
      const padded = line + " ".repeat(Math.max(0, inner - visibleWidth(line)));
      out.push(`${color("│")} ${prompt}${padded} ${color("│")}`);
    });
    // grok puts the model label on the right of the bottom border.
    const label = ` ${bottomLabel} `;
    const fill = Math.max(0, width - 3 - visibleWidth(label));
    out.push(visibleWidth(label) + 4 <= width
      ? `${color(`╰${"─".repeat(fill)}`)}${this.theme.fg("muted", label)}${color("─╯")}`
      : color(`╰${"─".repeat(Math.max(0, width - 2))}╯`));
    for (const extra of lines.slice(bottom + 1)) out.push(fit(extra, width));
    return out;
  }

  handleInput(data: string): void {
    this.editor.handleInput(data);
  }

  /** Forwards a click/double-click inside the content rows to the editor, translated into its own
   * coordinate space (docs/tui-design.md 4.3: double-click on a chip expands it). Clicks on the
   * border or the autocomplete dropdown below it are left unhandled, matching prior behavior. At the
   * ≤12-row cap (`maxContentRows`), a click's `y` is shifted by the same crop-window offset
   * `render()` used, so a double-click on a chip on a row *within the drawn window* still lands on
   * the right line of the editor's own (uncropped) content -- a click on a screen position outside
   * the drawn window can't occur in practice (nothing else is drawn there) but is also harmless: it
   * maps past the editor's real content and simply falls through unhandled below. */
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const inner = Math.max(1, event.width - 6);
    const { lines, top, bottom } = this.contentBounds(inner);
    if (top === -1 || bottom === -1) return undefined;
    const contentHeight = bottom - top - 1;
    if (event.y < 1 || event.y > contentHeight) return undefined;
    const x = event.x - PROMPT_COLUMNS;
    if (x < 0 || x >= inner) return undefined;
    const maxRows = this.maxContentRows();
    const offset = maxRows === undefined ? 0 : cropWindow(lines.slice(top + 1, bottom), maxRows).start;
    return this.editor.handleMouse?.({ ...event, x, y: event.y + offset, width: inner, height: contentHeight });
  }

  invalidate(): void {
    this.editor.invalidate();
  }
}

// ── shortcuts bar ─────────────────────────────────────────────────────────────

export interface Shortcut {
  key: string;
  label: string;
}

/** `Key:label  │  Key:label` on the left; extension statuses and notices on the right. A left
 * click on the right segment calls `onRightClick` with the column inside it. */
export function shortcutsBar(
  theme: Theme,
  state: () => { shortcuts: Shortcut[]; right: string },
  onRightClick?: (column: number) => void,
): Component {
  const render = (width: number): string => {
    const { shortcuts, right } = state();
    const left = shortcuts
      .map(({ key, label }) => `${theme.bold(theme.fg("text", key))}${theme.fg("muted", `:${label}`)}`)
      .join(theme.fg("dim", "  │  "));
    return right === "" ? fit(left, width) : spread(left, right, width);
  };
  return {
    render: (width) => [render(width)],
    invalidate() {},
    handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
      if (event.type !== "click" || event.button !== "left" || onRightClick === undefined) return undefined;
      const rightWidth = visibleWidth(state().right);
      // spread() puts the right segment flush with the edge, unless it alone overflows the row.
      const start = rightWidth >= event.width ? 0 : event.width - rightWidth;
      if (rightWidth === 0 || event.x < start) return undefined;
      onRightClick(event.x - start);
      return { handled: true };
    },
  };
}

// ── queued messages ─────────────────────────────────────────────────────────────

export interface QueuedMessagesState {
  steering: readonly string[];
  followUp: readonly string[];
}

/**
 * Messages queued while a turn runs (4.1 排队区), between the turn status row and the prompt.
 * At most 3 lines: Pi's `Steering:` / `Follow-up:` lines, plus an Alt+Up hint if there is room.
 */
/** A queued message's first non-blank line, with `…` when there is more. */
function firstLine(message: string): string {
  const lines = message.split(/\r?\n/).filter((line) => line.trim() !== "");
  return (lines[0] ?? "") + (lines.length > 1 ? " …" : "");
}

export function queuedMessagesBar(theme: Theme, state: () => QueuedMessagesState): Component {
  return {
    render(width: number): string[] {
      const { steering, followUp } = state();
      // One row each: a multi-line message shows its first line (Pi's TruncatedText does the same).
      // Its other lines once reached the screen as rows of their own, under the turn status, where they
      // read as stray transcript text.
      const lines = [
        ...steering.map((message) => `Steering: ${firstLine(message)}`),
        ...followUp.map((message) => `Follow-up: ${firstLine(message)}`),
      ].slice(0, 3);
      if (lines.length === 0) return [];
      if (lines.length < 3) lines.push("↳ Alt+Up to edit all queued messages");
      return lines.map((text) => fit(theme.fg("dim", text), width));
    },
    invalidate() {},
  };
}
