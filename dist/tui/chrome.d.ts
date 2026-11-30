import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Component, EditorComponent, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import type { InspectTarget } from "./buffer/inspector.js";
/** Shared with assistant-block.ts (the assistant-message timestamp reuses this row layout). */
export declare function fit(text: string, width: number): string;
/** Left and right segments on one row; the left side is truncated first. */
/** Columns kept free for a message's time on every row ("12:00 PM"), so text wraps at the same place
 * whatever the time reads; a longer locale string widens it. */
export declare function clockColumns(clock: string): number;
export declare function spread(left: string, right: string, width: number): string;
/** grok: `~` for home, middle components shortened to their first letter, last two kept full. */
export declare function shortenPath(path: string, home?: string): string;
export declare function formatTokens(count: number): string;
/** Shared with transcript.ts (turn footer) and assistant-block.ts (thinking duration). */
export declare function formatDuration(ms: number): string;
export interface HeaderState {
    branch: string | undefined;
    cwd: string;
    contextTokens: number | undefined;
    contextWindow: number | undefined;
}
export declare function headerBar(theme: Theme, state: () => HeaderState): Component;
/** Drops Pi's resize/convert notes from the block of note lines at the end of `text` (Pi appends
 * them per image, in order, after a blank line); `[Image omitted: ...]` lines in that block stay. */
export declare function withoutImageHints(text: string): string;
/** The text parts of a user message's content, joined. */
export declare function messageText(content: unknown): string;
/** Wraps a rendered block in a prompt zone (a no-op for an empty one, as in Pi). */
export declare function markPromptZone(lines: string[]): string[];
/** A row's leading zone markers, and the rest of it. */
export declare function splitPromptZone(line: string): {
    marker: string;
    rest: string;
};
/** Full-width `userMessageBg` block with one row of padding, `❯ text` and the time on the right.
 * Collapses past `COLLAPSED_LINES` *logical* lines (not wrapped rows) to `… +N lines` -- observed in
 * grok 1.0.44 (docs/tui-design.md 4.2/4.3): a sent 12-line paste renders as its first 3 lines then
 * `…`. Counting logical lines, not wrapped rows, means a single long line never collapses just
 * because a narrow terminal wraps it into more than 3 screen rows. A click on that row opens the
 * whole message in the inspector; the extensions' all-blocks toggle expands it in place. */
export declare class UserMessageBlock implements Component {
    private readonly theme;
    private readonly time;
    private readonly onInspect?;
    private readonly text;
    private expanded;
    /** The row of the last render that reads `… +N lines`, if any. */
    private moreRow;
    constructor(theme: Theme, content: unknown, time: Date, onInspect?: ((target: InspectTarget) => void) | undefined);
    handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined;
    setExpanded(expanded: boolean): void;
    render(fullWidth: number): string[];
    invalidate(): void;
}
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
export declare class TurnStatus implements Component {
    private readonly theme;
    private readonly state;
    private readonly requestRender;
    private timer;
    private indicator;
    constructor(theme: Theme, state: () => TurnState | undefined, requestRender: () => void);
    /** `ui.setWorkingIndicator`; undefined restores the built-in. */
    setIndicator(indicator: WorkingIndicator | undefined): void;
    /** The indicator glyphs followed by their separating space, or "" when hidden. */
    private indicatorText;
    render(width: number): string[];
    stop(): void;
    invalidate(): void;
}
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
export declare function aggregateStatusLineStats(parts: {
    tokens: {
        input: number;
        output: number;
        cacheRead: number;
        cacheWrite: number;
    };
    cost: number;
    model: string | undefined;
    thinkingLevel: string | undefined;
    contextTokens: number | undefined;
    contextWindow: number | undefined;
    liveOutputTokens: number | undefined;
    liveOutputEstimated: boolean;
}): StatusLineStats;
/** Formats the prompt frame's bottom-right label. `width` is the space the frame has for the
 * label (row width minus any scroll hint); returning an empty string or undefined draws no
 * label at all. */
export type StatusLineFormatter = (stats: StatusLineStats, width: number) => string | undefined;
/** The built-in formatter. Context usage is left to the header's top-right corner by design;
 * the `+ 6` is the frame's border and padding around the label. */
export declare function defaultStatusLine(stats: StatusLineStats, width: number): string;
/**
 * Wraps pi-tui's Editor in a rounded frame with `model (level)` on the bottom border. The editor
 * draws its own top and bottom rules (possibly with a `↑ N more` label); those rows are replaced,
 * content rows get side rails, and anything below the bottom rule (autocomplete) stays outside.
 */
/** Columns before the editor's own content starts inside the frame: `│` + space + the 2-column
 * `❯ `/`  ` prompt. Shared by render() and handleMouse() so a click lands on the same character
 * it's drawn on; exported so tests can compute click coordinates without duplicating it. */
export declare const PROMPT_COLUMNS = 4;
export declare class PromptFrame implements Component {
    private readonly theme;
    readonly editor: EditorComponent;
    /** Bottom-right label (model + status line). Receives the label budget: row width minus
     * any scroll hint and joiner (still including the frame's own border allowance), so the
     * formatter degrades before the frame's whole-label cutoff would. */
    private readonly label;
    private readonly borderColor;
    private readonly maxContentRows;
    constructor(theme: Theme, editor: EditorComponent, 
    /** Bottom-right label (model + status line). Receives the label budget: row width minus
     * any scroll hint and joiner (still including the frame's own border allowance), so the
     * formatter degrades before the frame's whole-label cutoff would. */
    label: (width: number) => string, borderColor: () => (text: string) => string, maxContentRows?: () => number | undefined);
    get focused(): boolean;
    set focused(value: boolean);
    /** Finds the editor's own top/bottom border rows within its rendered output at `inner` width,
     * so render() and handleMouse() agree on which rows are content. */
    private contentBounds;
    render(width: number): string[];
    handleInput(data: string): void;
    /** Forwards a click/double-click inside the content rows to the editor, translated into its own
     * coordinate space (docs/tui-design.md 4.3: double-click on a chip expands it). Clicks on the
     * border or the autocomplete dropdown below it are left unhandled, matching prior behavior. At the
     * ≤12-row cap (`maxContentRows`), a click's `y` is shifted by the same crop-window offset
     * `render()` used, so a double-click on a chip on a row *within the drawn window* still lands on
     * the right line of the editor's own (uncropped) content -- a click on a screen position outside
     * the drawn window can't occur in practice (nothing else is drawn there) but is also harmless: it
     * maps past the editor's real content and simply falls through unhandled below. */
    handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined;
    invalidate(): void;
}
export interface Shortcut {
    key: string;
    label: string;
}
/** `Key:label  │  Key:label` on the left; extension statuses and notices on the right. A left
 * click on the right segment calls `onRightClick` with the column inside it. */
export declare function shortcutsBar(theme: Theme, state: () => {
    shortcuts: Shortcut[];
    right: string;
}, onRightClick?: (column: number) => void): Component;
export interface QueuedMessagesState {
    steering: readonly string[];
    followUp: readonly string[];
}
export declare function queuedMessagesBar(theme: Theme, state: () => QueuedMessagesState): Component;
//# sourceMappingURL=chrome.d.ts.map