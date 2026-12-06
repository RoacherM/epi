// Read-only tool grouping ("连续只读工具合并成一行", "动词分组"): consecutive collapsed read/grep/find/ls tool blocks
// render as one line, e.g. `◈ Read 3 files`. Grouping is derived at render time from the order and
// state of `Transcript`'s existing `messages` container -- nothing is tracked incrementally, so a
// history replay (reset()) produces identical groups without any special-cased replay logic, and an
// assistant message that streamed no visible text/thinking (the common "one tool call per turn"
// shape) stays transparent to a run instead of splitting it (an empty message renders zero lines).
import type { Theme, ToolExecutionOptions } from "@earendil-works/pi-coding-agent";
import { ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import type { Component, Container, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";

import { displayNow, drawAt } from "../clock.js";
import { GLYPHS, paintMarker } from "../glyphs.js";
import { piTui } from "../pi-tui.js";
import { type ChildRows, dispatchToRows } from "../rows.js";
import { type ClockGated, isClockGated, lastTextRow, paintSpine, type SpineBlock, type SpineMember, spineMember, TIP_ROWS } from "../spine.js";
import { durationBar, fitCallRow } from "./common.js";
import { createFlashState, disposeFlash, type FlashState, isFlashing, startFlash } from "./flash.js";
import type { ToolRenderers } from "./types.js";

export type GroupKind = "read" | "grep" | "find" | "ls";

const GROUP_KINDS = new Set<GroupKind>(["read", "grep", "find", "ls"]);

/** Only a built-in read/grep/find/ls tool groups; an extension overriding one of these names (or any
 * other extension tool) never does ("Only built-in read-only tools group"). */
export function asGroupKind(toolName: string, isBuiltIn: boolean): GroupKind | undefined {
  return isBuiltIn && GROUP_KINDS.has(toolName as GroupKind) ? (toolName as GroupKind) : undefined;
}

/** grok observed verb ("Read"); noun counts calls, not results, matching the observed
 * `Read 2 files, Searched 1 pattern, Listed 1 dir` (grok notes 4.4). Neither
 * source gives `find` a verb. "Found N files" was tried first and rejected on review: it reads as a
 * *result* count ("N files were found") when it's actually a *call* count (find was invoked N times,
 * each returning anywhere from 0 to many files) -- the same trap `grep`'s "matches" wording avoids by
 * counting patterns, not hits. `find`'s call-scoping argument is its `path`, so it reuses grep's
 * "Searched" verb (both tools search something) with its own noun, "path(s)", which names what was
 * searched rather than implying what was found. */
const VERBS: Record<GroupKind, { label: string; singular: string; plural: string }> = {
  read: { label: "Read", singular: "file", plural: "files" },
  grep: { label: "Searched", singular: "pattern", plural: "patterns" },
  find: { label: "Searched", singular: "path", plural: "paths" },
  ls: { label: "Listed", singular: "dir", plural: "dirs" },
};

// Group line layout matches tools/block.ts's CALL_PREFIX: a 1-column rail, 2 columns of padding,
// then a 2-character bullet ("◈ ") before the text.
const PREFIX = 3;
const MAX_UNFOLDED_MEMBERS = 10;
const RUN_LABEL = "Reading…";

type Status = "running" | "done" | "error";

/**
 * A tool call in a run. `Transcript.tool()` is the only place these get built, alongside the
 * `groupKind`/`status`/`expandedFlag` bookkeeping the render wrapper below reads back out --
 * `ToolExecutionComponent`'s own fields are private, so overriding its mutators is how a subclass
 * observes its own state. `flash` is public: `GroupedMessages` reads each member's own flash state
 * directly to decide whether (and in what color) the group's merged line should flash -- there is no
 * separate group-level flash timer (see `GroupedMessages.renderSummaryLine`).
 */
export class ToolEntry extends ToolExecutionComponent implements SpineMember, ClockGated {
  readonly spineRole = "tool";
  status: Status = "running";
  expandedFlag = false;
  readonly flash: FlashState = createFlashState();
  /** The final result's run time, for the group row's bar. */
  durationMs: number | undefined;
  /** When it finished, if it was seen running: the group row's marker shakes then (glyphs.ts). */
  endedAt: number | undefined;
  clockLive = true;
  /** Pi keeps the call id private; Ctrl+O's per-block state (Transcript.expandedBlocks) is keyed by it. */
  readonly callId: string;
  // The time this block last showed with a live clock; it is drawn at that time while it may not move.
  private shownAt: number | undefined;
  private started = false;

  constructor(
    toolName: string,
    toolCallId: string,
    args: unknown,
    renderers: ToolRenderers | undefined,
    private readonly hostUi: TUI,
    cwd: string,
    readonly groupKind: GroupKind | undefined,
    options?: ToolExecutionOptions,
  ) {
    super(toolName, toolCallId, args, options, renderers as never, hostUi, cwd);
    this.callId = toolCallId;
  }

  override markExecutionStarted(): void {
    this.started = true;
    super.markExecutionStarted();
  }

  /** With its call row outside the transcript's tip: drawn at the time it last showed inside it, so
   * the duration bar and the rotating marker hold still and a landing shake doesn't play, while the
   * rest redraws as usual (spine.ts ClockGated). */
  override render(width: number): readonly string[] {
    if (this.clockLive) {
      this.shownAt = Date.now();
      return super.render(width);
    }
    // Never drawn live (Ctrl+O just unfolded it outside the tip): held at now, not the real clock.
    this.shownAt ??= Date.now();
    return drawAt(this.shownAt, () => super.render(width));
  }

  override updateResult(
    result: { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>; details?: unknown; isError: boolean; durationMs?: number },
    isPartial = false,
  ): void {
    super.updateResult(result, isPartial);
    if (!isPartial) this.durationMs = result.durationMs;
    if (isPartial) {
      this.status = "running";
      return;
    }
    const wasRunning = this.status === "running";
    this.status = result.isError ? "error" : "done";
    // Gated on `started`: replay (addFinishedMessage -> syncToolCalls -> a "toolResult" message
    // attaching the already-known result) never called markExecutionStarted, so it never flashes.
    if (wasRunning && this.started) {
      this.endedAt = Date.now();
      startFlash(this.flash, this.status === "error" ? "error" : "success", () => this.hostUi.requestRender());
    }
  }

  override setExpanded(expanded: boolean): void {
    this.expandedFlag = expanded;
    super.setExpanded(expanded);
  }

  /** The completion flash lights the whole block's stretch of the turn spine (src/tui/spine.ts). */
  spineFlash(): FlashState | undefined {
    return isFlashing(this.flash) ? this.flash : undefined;
  }

  /** Running: the carriage sits on its last row, the running slice's newest line or the call row. */
  spineWriteRow(lines: readonly string[]): number | undefined {
    return this.status === "running" ? lastTextRow(lines) : undefined;
  }

  isSettled(now: number): boolean {
    return this.status !== "running" && !isFlashing(this.flash, now) && (this.endedAt === undefined || now - this.endedAt > 600);
  }

  /** Cleared on `Transcript.reset()` so a stale flash timer never fires after this entry is gone. */
  dispose(): void {
    disposeFlash(this.flash);
  }
}

interface MemberLike {
  groupKind: GroupKind | undefined;
  status: Status;
  /** The final run time, when the result recorded one. */
  durationMs?: number | undefined;
  /** When it finished, if it was seen running. */
  endedAt?: number | undefined;
}

function summarize(members: MemberLike[]): { running: number; completed: number; failed: number; breakdown: string } {
  let running = 0;
  let completed = 0;
  let failed = 0;
  const order: GroupKind[] = [];
  const counts = new Map<GroupKind, number>();
  for (const member of members) {
    if (member.status === "running") running += 1;
    else if (member.status === "error") failed += 1;
    else completed += 1;
    if (member.groupKind !== undefined) {
      if (!counts.has(member.groupKind)) order.push(member.groupKind);
      counts.set(member.groupKind, (counts.get(member.groupKind) ?? 0) + 1);
    }
  }
  // grep and find share "Searched"; keep them together and name the verb once:
  // "Searched 1 pattern, 2 paths", in the order each verb first appeared.
  const firstLabelIndex = (kind: GroupKind) => order.findIndex((other) => VERBS[other].label === VERBS[kind].label);
  let previousLabel: string | undefined;
  const breakdown = [...order]
    .sort((a, b) => firstLabelIndex(a) - firstLabelIndex(b))
    .map((kind) => {
      const count = counts.get(kind) ?? 0;
      const verb = VERBS[kind];
      const noun = `${count} ${count === 1 ? verb.singular : verb.plural}`;
      const clause = verb.label === previousLabel ? noun : `${verb.label} ${noun}`;
      previousLabel = verb.label;
      return clause;
    })
    .join(", ");
  return { running, completed, failed, breakdown };
}

/** Pure text+layout for the collapsed group line, split out from `GroupedMessages` so widths
 * 40/80/120 can be checked without a real `Transcript`/`ToolEntry`. While a member runs, the marker is
 * the rotating x, read at `now`; once all settled it shakes twice and becomes `◈`.
 * The turn spine's carriage sits on it while it runs. */
export function verbGroupLine(members: MemberLike[], theme: Theme, width: number, now = displayNow()): string {
  const { running, failed, completed, breakdown } = summarize(members);
  const anyRunning = running > 0;
  const anyFailed = failed > 0;
  let text = anyRunning ? `${RUN_LABEL} · ${completed} completed` : breakdown;
  if (anyFailed) text += ` ${theme.fg("error", `· ${failed} failed`)}`;
  const lead = " ".repeat(PREFIX);
  const ended = members.map((member) => member.endedAt).filter((at): at is number => at !== undefined);
  const bullet = `${paintMarker(theme, {
    state: anyRunning ? "running" : anyFailed ? "error" : "done",
    glyph: GLYPHS.group,
    color: "muted",
    // One failed member doesn't fail the others: the row keeps its own glyph, in red.
    failedGlyph: GLYPHS.group,
    endedAt: ended.length > 0 ? Math.max(...ended) : undefined,
  }, now)} `;
  const contentWidth = Math.max(1, width - PREFIX - 2);
  // The group's bar is the sum of its members' times, in the same column as single calls,
  // none while one runs or when a time is missing.
  const times = members.map((member) => member.durationMs);
  const total = !anyRunning && times.every((ms) => ms !== undefined) ? times.reduce<number>((sum, ms) => sum + ms!, 0) : undefined;
  const bar = total === undefined ? "" : durationBar(theme, total);
  return lead + bullet + fitCallRow({ body: text, tail: "", bar }, contentWidth, "…");
}

/** A muted `◈ ...` line laid out with the same 3-column lead as every other line (rail + padding),
 * for the "N more" and "fold" affordances, which have no rail of their own to draw. */
function leadLine(theme: Theme, text: string): string {
  return " ".repeat(PREFIX) + theme.fg("muted", text);
}

function isGroupable(component: Component): component is ToolEntry {
  return component instanceof ToolEntry && component.groupKind !== undefined;
}

const noop = (): void => {};

/** A row with nothing to draw itself (its text is pushed to `out` directly by the caller) but that
 * runs `onClick` on a left click -- used for the group line, "N more" and "fold" affordances. */
function clickTarget(onClick: () => void): Component {
  return {
    render: () => [],
    invalidate: noop,
    handleMouse: (event: TuiMouseEvent) => {
      if (event.type !== "click" || event.button !== "left") return undefined;
      onClick();
      return { handled: true };
    },
  };
}

/**
 * Wraps `Transcript`'s `messages` container: folds consecutive collapsed built-in read-only tool
 * blocks into one line at render time. Swapped in for `this.messages` as `root`'s child; `add()`
 * keeps mutating the real container exactly as before. This class reads `messages.children`
 * directly and never calls `messages.render()`/`messages.handleMouse()` -- so `messages`'s own
 * (inherited) `mouseLayout` cache is never populated and must never be relied on by anything else.
 *
 * "Unfolded" (this class's own per-run state, below) is a different axis from "expanded" (each
 * `ToolEntry`'s own `expandedFlag`, i.e. Pi's normal show-full-output toggle): clicking a folded
 * group line only unfolds it into its individual (still content-collapsed) blocks, it never expands
 * any member's output -- clicking `◈ Read 10 files` must show ten one-line blocks, not print all ten
 * files' contents. `Ctrl+O` (`setToolsExpanded`) is authoritative over folding: it always clears
 * `unfolded`/`revealed`, so the very next render folds every settled run again regardless of any
 * member's `expandedFlag` or any run's prior unfold/reveal state.
 */
export class GroupedMessages implements Component {
  private mouseLayout: { width: number; rows: ChildRows[] } | undefined;
  private toolsExpanded = false;
  // Both keyed by a run's first member: stable across renders because runs only grow at the tail
  // (children are never reordered or inserted before an existing one), so the same object always
  // identifies "this run" for as long as it exists.
  private readonly unfolded = new Set<ToolEntry>();
  private readonly revealed = new Set<ToolEntry>();
  // Last frame's blocks, and those whose clock row (first row with text) is in the transcript's last
  // TIP_ROWS rows: only there may a clock-driven block move (spine.ts ClockGated). A block not drawn
  // last frame counts as live.
  private drawn = new Set<Component>();
  private inTip = new Set<Component>();
  /** A folded run's row has no block of its own: it is tracked by its first member, and drawn at the
   * time it last showed in the tip while outside it, like a ClockGated block. */
  private readonly runShownAt = new WeakMap<object, number>();
  /** Folded runs drawn while a member ran: only those shake as they settle (glyphs.ts). */
  private readonly runShownRunning = new WeakSet<ToolEntry>();
  /** A folded run's own tip key, apart from its first member's: Ctrl+O switches between drawing the
   * run as one row and as its members, and the two must not take each other's place in the tip. */
  private readonly runKeys = new WeakMap<ToolEntry, Component>();

  /** Cached pre-painted prefix of settled turns (F38): avoids re-rendering and re-painting the
   * spine for every earlier turn on every 80 ms animation tick during a long session. */
  private prefixCache:
    | {
        width: number;
        toolsExpanded: boolean;
        version: number;
        prefixEnd: number;
        lastChild: Component;
        lines: string[];
        rows: ChildRows[];
        drawnKeys: Component[];
      }
    | undefined;
  private cacheVersion = 0;

  constructor(
    private readonly messages: Container,
    private readonly tui: TUI,
    private readonly theme: Theme,
    /** A turn is in progress: its spine is live (src/tui/spine.ts). */
    private readonly turnRunning: () => boolean = () => false,
    /** Ctrl+O opened the run starting at this member (Transcript.expandedBlocks): it draws like a
     * run under the all-blocks toggle, every member and no fold row. */
    private readonly isOpen: (anchor: ToolEntry) => boolean = () => false,
  ) {}

  invalidate(): void {
    this.cacheVersion += 1;
    this.prefixCache = undefined;
    this.messages.invalidate();
  }

  /** `Ctrl+O`: always wins over any per-group unfold/reveal state left over from clicks. */
  setToolsExpanded(expanded: boolean): void {
    this.toolsExpanded = expanded;
    this.unfolded.clear();
    this.revealed.clear();
    this.cacheVersion += 1;
    this.prefixCache = undefined;
  }

  /** Ctrl+O on one run: a click's unfold/reveal of it is dropped, so closing it again folds it. */
  forget(anchor: ToolEntry): void {
    this.unfolded.delete(anchor);
    this.revealed.delete(anchor);
    this.cacheVersion += 1;
    this.prefixCache = undefined;
  }

  /** The most recent tool block, newest last: one tool, or every member of the read-only run it
   * ends (a run is one row, so Ctrl+O opens it whole). Read again on every call: runs grow at the
   * tail while a turn streams. */
  lastToolBlock(): ToolEntry[] | undefined {
    const children = this.messages.children;
    const lastIndex = children.findLastIndex((child) => child instanceof ToolEntry);
    const last = children[lastIndex] as ToolEntry | undefined;
    if (last === undefined || !isGroupable(last)) return last === undefined ? undefined : [last];
    const width = this.mouseLayout?.width ?? 80;
    const members = [last];
    for (let index = lastIndex - 1; index >= 0; index -= 1) {
      const child = children[index]!;
      if (isGroupable(child)) members.unshift(child);
      else if (child.render(width).length > 0) break;
    }
    return members;
  }

  /** Cleared on `Transcript.reset()`: old runs' first members no longer resolve to anything on screen. */
  dispose(): void {
    this.unfolded.clear();
    this.revealed.clear();
    this.drawn.clear();
    this.inTip.clear();
    this.prefixCache = undefined;
    this.cacheVersion += 1;
  }

  /** Largest non-spine boundary `split` such that every block in `0..split` is completely settled
   * (not streaming, running, flashing, or shaking). A mid-turn notice after a still-streaming
   * AssistantBlock is skipped so the active turn stays in the live tail while earlier turns stay cached. */
  private settledPrefixEnd(children: readonly Component[], now: number): number {
    let firstUnsettled = children.length;
    for (let i = 0; i < children.length; i += 1) {
      const member = spineMember(children[i]!);
      if (member?.isSettled?.(now) === false) {
        firstUnsettled = i;
        break;
      }
    }
    for (let i = Math.min(firstUnsettled, children.length - 1); i > 0; i -= 1) {
      const child = children[i]!;
      const isNonMember = !(child instanceof piTui.Spacer) && spineMember(child) === undefined;
      if (isNonMember) return i;
    }
    return 0;
  }

  private placeSlice(children: readonly Component[], start: number, end: number, width: number, forceHeld: boolean): Placed[] {
    const placed: Placed[] = [];
    for (let k = start; k < end; k += 1) {
      const child = children[k]!;
      if (isClockGated(child)) {
        child.clockLive = forceHeld ? false : (!this.drawn.has(child) || this.inTip.has(child));
      }
    }
    let i = start;
    while (i < end) {
      const first = children[i]!; // guarded by the `while` bound above
      if (isGroupable(first)) {
        const members: ToolEntry[] = [first];
        let lastIndex = i;
        let j = i + 1;
        // Bridge children that render zero lines (an assistant turn with only tool calls, no
        // visible text/thinking): the spec breaks a run on "other tool, text or thinking", not on
        // the (usually empty) assistant message every tool call is nested under.
        while (j < end) {
          const candidate = children[j]!; // guarded by the `while` bound above
          if (isGroupable(candidate)) {
            members.push(candidate);
            lastIndex = j;
            j += 1;
            continue;
          }
          if (candidate.render(width).length === 0) {
            j += 1;
            continue;
          }
          break;
        }
        if (members.length > 1) {
          const anchor = members[0]!;
          if (!this.toolsExpanded && !this.isOpen(anchor) && !this.unfolded.has(anchor)) {
            placed.push(this.summaryLine(anchor, members, width, forceHeld));
          } else {
            this.renderUnfolded(anchor, members, width, placed);
          }
          i = lastIndex + 1;
          continue;
        }
      }
      const rendered = first.render(width);
      if (rendered.length > 0) placed.push(place(first, rendered, width));
      i += 1;
    }
    joinToolRuns(placed);
    return placed;
  }

  render(width: number): string[] {
    const children = this.messages.children;
    const now = Date.now();
    const prefixEnd = this.settledPrefixEnd(children, now);
    let prefixLines: string[] = [];
    let prefixRows: ChildRows[] = [];
    let prefixDrawnKeys: Component[] = [];

    if (prefixEnd > 0) {
      const hit = this.prefixCache;
      if (
        hit !== undefined &&
        hit.width === width &&
        hit.toolsExpanded === this.toolsExpanded &&
        hit.version === this.cacheVersion &&
        hit.prefixEnd === prefixEnd &&
        hit.lastChild === children[prefixEnd - 1]
      ) {
        prefixLines = hit.lines;
        prefixRows = hit.rows;
        prefixDrawnKeys = hit.drawnKeys;
      } else {
        const prefixPlaced = this.placeSlice(children, 0, prefixEnd, width, true);
        // Every turn in the prefix is cut by the non-member at `prefixEnd`; paint once as settled
        // (by adding a synthetic non-member sentinel so `paintSpine` marks the final prefix turn cut).
        const sentinel: SpineBlock = { lines: ["x"], member: undefined };
        paintSpine(this.theme, [...prefixPlaced, sentinel], width, false, now);
        prefixLines = prefixPlaced.flatMap((block) => block.lines);
        prefixRows = prefixPlaced.map(({ component, lines, skipped }) => ({ component, height: lines.length, skipped }));
        prefixDrawnKeys = prefixPlaced.map((block) => block.clockKey ?? block.component);
        this.prefixCache = {
          width,
          toolsExpanded: this.toolsExpanded,
          version: this.cacheVersion,
          prefixEnd,
          lastChild: children[prefixEnd - 1]!,
          lines: prefixLines,
          rows: prefixRows,
          drawnKeys: prefixDrawnKeys,
        };
      }
    } else {
      this.prefixCache = undefined;
    }

    const tailPlaced = this.placeSlice(children, prefixEnd, children.length, width, false);
    // Before the spine paints: it fills a blank row with `│`, which would read as the clock row.
    this.noteTip(tailPlaced, prefixDrawnKeys);
    this.holdOutsideTip(tailPlaced);
    paintSpine(this.theme, tailPlaced, width, this.turnRunning(), now);
    const tailRows = tailPlaced.map(({ component, lines, skipped }) => ({ component, height: lines.length, skipped }));
    const tailLines = tailPlaced.flatMap((block) => block.lines);
    this.mouseLayout = { width, rows: prefixRows.length === 0 ? tailRows : [...prefixRows, ...tailRows] };
    return prefixLines.length === 0 ? tailLines : [...prefixLines, ...tailLines];
  }

  /** Whether a block may move with the clock is judged from the last frame's layout. A block drawn
   * live that this frame's layout put outside the tip (a long reply pushed it up as it finished) is
   * drawn again held, so no frame changes a row outside the tip with the clock alone: a landing shake
   * there would otherwise show for one frame. Only clock-driven cells differ, so the row count holds. */
  private holdOutsideTip(placed: Placed[]): void {
    for (const block of placed) {
      if (block.held === undefined || this.inTip.has(block.clockKey ?? block.component)) continue;
      block.lines = block.held().slice(block.skipped);
    }
  }

  private hold(key: object): number {
    const now = Date.now();
    this.runShownAt.set(key, now);
    return now;
  }

  /** Which blocks this frame drew, and which have their clock row -- the first row with text, where
   * a call's duration bar is -- in the last TIP_ROWS rows. */
  private noteTip(placed: readonly Placed[], prefixDrawnKeys: readonly Component[] = []): void {
    const total = placed.reduce((rows, block) => rows + block.lines.length, 0);
    this.drawn = new Set(prefixDrawnKeys);
    this.inTip = new Set();
    let start = 0;
    for (const block of placed) {
      const own = isClockGated(block.component) ? block.component.clockRow : undefined;
      const clockRow = start + (own ?? Math.max(0, block.lines.findIndex((line) => line.trim() !== "")));
      start += block.lines.length;
      const key = block.clockKey ?? block.component;
      this.drawn.add(key);
      if (clockRow >= total - TIP_ROWS) this.inTip.add(key);
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.y < 0 || event.y >= event.height) return undefined;
    if (this.mouseLayout?.width !== event.width) this.render(event.width);
    const result = dispatchToRows(this.mouseLayout!.rows, event);
    if (event.type === "click") {
      this.cacheVersion += 1;
      this.prefixCache = undefined;
    }
    return result;
  }

  /**
   * Individual blocks again. Under `Ctrl+O` every member shows, uncapped (the user asked to see
   * everything). Unfolded by a click instead, only the most recent `MAX_UNFOLDED_MEMBERS` show by
   * default -- the newest, most likely still-running calls, not the oldest -- behind a clickable
   * "N more" that reveals the rest; a "fold" line folds this one run back (Ctrl+O stays the only way
   * to fold *and* unfold everything at once).
   */
  private renderUnfolded(anchor: ToolEntry, members: ToolEntry[], width: number, placed: Placed[]): void {
    const all = this.toolsExpanded || this.isOpen(anchor);
    const capped = !all && !this.revealed.has(anchor) && members.length > MAX_UNFOLDED_MEMBERS;
    const visible = capped ? members.slice(-MAX_UNFOLDED_MEMBERS) : members;
    if (capped) {
      const hidden = members.length - visible.length;
      const reveal = clickTarget(() => { this.revealed.add(anchor); this.cacheVersion += 1; this.prefixCache = undefined; this.tui.requestRender(); });
      placed.push({ component: reveal, lines: [leadLine(this.theme, `◈ ${hidden} more`)], skipped: 0, member: TRUNK, toolish: true });
    }
    for (const member of visible) placed.push(place(member, member.render(width), width));
    if (!all) {
      const fold = clickTarget(() => {
        this.unfolded.delete(anchor);
        this.revealed.delete(anchor);
        this.cacheVersion += 1;
        this.prefixCache = undefined;
        this.tui.requestRender();
      });
      placed.push({ component: fold, lines: [leadLine(this.theme, "◈ fold")], skipped: 0, member: TRUNK, toolish: true });
    }
  }

  /**
   * The merged line has no group-level flash timer of its own: once every member has settled, its
   * spine branch flashes in whichever tone a still-flashing member is showing (error wins over
   * success), which is exactly the 400ms window each member already tracks on its own
   * `ToolEntry.flash` (and fades the same way, read from that member's own state). This needs no
   * "did a render happen between running and settled" observation -- pi-tui's own render throttle
   * can (and in the real app, does) coalesce a fast run's frames so no such render ever happens,
   * which a wall-clock read of `isFlashing()` doesn't care about.
   */
  private summaryLine(anchor: ToolEntry, members: ToolEntry[], width: number, forceHeld = false): Placed {
    const running = members.some((member) => member.status === "running");
    const flash = (): FlashState | undefined => {
      if (running) return undefined;
      const flashing = members.filter((member) => isFlashing(member.flash));
      return (flashing.find((member) => member.flash.tone === "error") ?? flashing[0])?.flash;
    };
    const unfold = clickTarget(() => { this.unfolded.add(anchor); this.cacheVersion += 1; this.prefixCache = undefined; this.tui.requestRender(); });
    let key = this.runKeys.get(anchor);
    if (key === undefined) {
      key = { render: () => [], invalidate: noop };
      this.runKeys.set(anchor, key);
    }
    const live = !forceHeld && (!this.drawn.has(key) || this.inTip.has(key));
    if (live) this.runShownAt.set(key, Date.now());
    if (running) this.runShownRunning.add(anchor);
    const shown = this.runShownRunning.has(anchor) ? members : members.map(({ groupKind, status, durationMs }) => ({ groupKind, status, durationMs }));
    // Held but never drawn live (Ctrl+O just folded it outside the tip): held at now, not the real clock.
    const heldAt = live ? undefined : this.runShownAt.get(key) ?? this.hold(key);
    const line = live ? verbGroupLine(shown, this.theme, width) : drawAt(heldAt, () => verbGroupLine(shown, this.theme, width));
    const runKey = key;
    return {
      component: unfold,
      clockKey: key,
      ...(live ? { held: () => ["", drawAt(this.runShownAt.get(runKey), () => verbGroupLine(shown, this.theme, width))] } : {}),
      lines: ["", line],
      skipped: 0,
      member: { spineRole: "tool", spineWriteRow: (lines) => (running ? lastTextRow(lines) : undefined), spineFlash: flash },
      toolish: true,
    };
  }
}

/** A block as GroupedMessages lays it out: its rows (a copy, so the spine can paint into them), how
 * many leading rows of its own render were left out, and what it is to the turn spine. */
interface Placed extends SpineBlock {
  component: Component;
  /** What the tip is tracked by, when not `component` (a folded run's row: its own key). */
  clockKey?: Component;
  /** Drawn live this frame: draws it again held, for when this frame's layout put it outside the tip. */
  held?: () => readonly string[];
  skipped: number;
  /** A tool row: a tool block, a group line, or a group's "N more"/"fold" row. */
  toolish: boolean;
}

const TRUNK: SpineMember = { spineRole: "trunk" };

function place(component: Component, lines: readonly string[], width: number): Placed {
  const member = component instanceof piTui.Spacer ? "spacer" : spineMember(component);
  const placed: Placed = { component, lines: [...lines], skipped: 0, member, toolish: component instanceof ToolEntry };
  if (isClockGated(component) && component.clockLive) {
    placed.held = () => {
      component.clockLive = false;
      return component.render(width);
    };
  }
  return placed;
}

/**
 * Consecutive tool rows sit together with no blank row between them (docs/tui-transcript-layout-
 * design.md R4). That blank row is the one Pi's ToolExecutionComponent puts first in its own render
 * (and the group line copies): it is left out here, and a click on the block is handed on one row
 * lower, where Pi's own handleMouse expects it (pi-internals row `tool-exec-leading-blank`).
 */
function joinToolRuns(placed: Placed[]): void {
  let previousToolish = false;
  for (const block of placed) {
    if (block.toolish && previousToolish && block.lines[0] === "") {
      block.lines.shift();
      block.skipped = 1;
    }
    if (block.lines.length > 0) previousToolish = block.toolish;
  }
}
