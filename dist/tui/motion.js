import { piTui } from "./pi-tui.js";
export function blend(theme, from, to, amount) {
    const clamped = Math.max(0, Math.min(1, amount));
    if (clamped === 0)
        return { key: from, paint: (text) => theme.fg(from, text) };
    if (clamped === 1)
        return { key: to, paint: (text) => theme.fg(to, text) };
    const open = piTui.foregroundAnsi(piTui.mixColors(theme.colors[from], theme.colors[to], clamped, "srgb"), theme.getColorMode());
    return { key: open, paint: (text) => `${open}${text}\x1b[39m` };
}
/** `text` in the blend of `from` and `to` (see `blend`). */
export function blendFg(theme, from, to, amount, text) {
    return blend(theme, from, to, amount).paint(text);
}
/** Glyphs painted one color code per run of equal colors, not one per glyph; an undefined blend
 * leaves its glyph unpainted. */
export function paintRuns(cells) {
    let out = "";
    let run = "";
    let current;
    const flush = () => {
        out += current === undefined ? run : current.paint(run);
        run = "";
    };
    for (const cell of cells) {
        if (run !== "" && cell.blend?.key !== current?.key)
            flush();
        current = cell.blend;
        run += cell.glyph;
    }
    if (run !== "")
        flush();
    return out;
}
/** A bell curve: 1 at distance 0, ~0.37 at distance `spread`. */
export function gaussian(distance, spread) {
    const d = distance / spread;
    return Math.exp(-d * d);
}
/** Seconds on the shared motion clock. One clock keeps every rule and spinner in step. */
export function motionTime(now = Date.now()) {
    return now / 1000;
}
/**
 * A redraw timer that stops itself once nothing draws the component any more (docs/tui-motion-
 * design.md §3.2): `rendered()` is called from render(); a tick that finds no render since the last
 * tick clears the interval. The welcome page uses it -- after the first message the transcript
 * stops rendering the header, so the timer stops one tick later; a later render starts it again.
 */
export class FrameTicker {
    intervalMs;
    requestRender;
    timer;
    renderedSinceTick = false;
    constructor(intervalMs, requestRender) {
        this.intervalMs = intervalMs;
        this.requestRender = requestRender;
    }
    rendered() {
        this.renderedSinceTick = true;
        if (this.timer !== undefined)
            return;
        this.timer = setInterval(() => {
            if (!this.renderedSinceTick) {
                this.stop();
                return;
            }
            this.renderedSinceTick = false;
            this.requestRender();
        }, this.intervalMs);
        this.timer.unref?.();
    }
    get running() {
        return this.timer !== undefined;
    }
    stop() {
        if (this.timer !== undefined)
            clearInterval(this.timer);
        this.timer = undefined;
        this.renderedSinceTick = false;
    }
}
//# sourceMappingURL=motion.js.map