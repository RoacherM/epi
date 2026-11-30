// An assistant reply's markdown laid out by segment (docs/tui-transcript-layout-design.md R1, §4-F/G/H):
// body text wraps at a reading measure (76 columns of text by default) from the content column, while
// top-level code blocks and tables are data and get the full width. Pi's `Markdown` draws one width for
// everything and shows code fences as raw ```` ```lang ```` rows, so a reply is split into top-level
// segments here and each is drawn on its own: prose and tables through Pi's `Markdown`, code blocks
// directly (fence rows dropped, a dim language label, a `│` rail in the marker column).
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { CONTENT_COLUMN, DEFAULT_MEASURE } from "./measure.js";
import { renderMermaid } from "./mermaid.js";
import { piTui } from "./pi-tui.js";
// The marked copy pi-tui parses with (pi-internals row `pi-tui-marked`: a dependency of pi-tui, not of
// Paco), so a segment boundary falls where Pi's own Markdown sees a block boundary.
const piEntry = import.meta.resolve("@earendil-works/pi-coding-agent");
const piTuiEntry = createRequire(piEntry).resolve("@earendil-works/pi-tui");
const { Lexer } = (await import(pathToFileURL(createRequire(piTuiEntry).resolve("marked")).href));
export { CONTENT_COLUMN };
// The code rail sits in the marker column, like a tool's `◆`.
const CODE_RAIL_COLUMN = 3;
// Languages whose label says nothing; a bare fence gets none either.
const UNLABELLED = new Set(["", "text", "txt", "plain", "plaintext"]);
/** Top-level tokens, consecutive prose merged. Only top-level code blocks and tables split: one inside a
 * list item or a quote stays with it, or the list's numbering and indentation would break. */
export function splitMarkdownSegments(source) {
    const segments = [];
    let prose = "";
    for (const token of Lexer.lex(source)) {
        if (token.type === "code" || token.type === "table") {
            if (prose !== "")
                segments.push({ kind: "prose", source: prose });
            prose = "";
            segments.push({ kind: token.type, source: token.raw });
        }
        else {
            prose += token.raw;
        }
    }
    if (prose !== "")
        segments.push({ kind: "prose", source: prose });
    return segments;
}
/** The fenced code a segment holds, or undefined when it is anything else (a transformer can turn a
 * code segment into other markdown). */
function codeToken(source) {
    const tokens = Lexer.lex(source).filter((token) => token.type !== "space");
    return tokens.length === 1 && tokens[0]?.type === "code" ? tokens[0] : undefined;
}
/** Pi's trimPartialClosingFences (pi-tui markdown.js), for the code block a reply is still streaming:
 * a half-typed closing fence (`` `` ``) would show as a code row and then vanish. */
function trimPartialClosingFence(token) {
    const text = token.text ?? "";
    const marker = /^(`{3,}|~{3,})/.exec(token.raw)?.[1];
    const lastLine = token.raw.split("\n").pop();
    if (!marker || !lastLine || lastLine.length >= marker.length || lastLine !== marker[0].repeat(lastLine.length))
        return text;
    return text.slice(0, -lastLine.length).replace(/\n$/, "");
}
/** A code block's language: the first word of its info string. */
function codeLanguage(token) {
    return (token.lang ?? "").trim().split(/\s/)[0] ?? "";
}
/** Whether a code block's closing fence has arrived; one still streaming has none yet. A closing
 * fence by CommonMark's rule (§4.5): at most three spaces of indentation, the opening fence's
 * character at least as many times, then only spaces or tabs -- the rule marked applies, so a row
 * it keeps as code (four spaces, a no-break space) never counts as closing. */
function fenceClosed(token) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(token.raw)?.[1];
    const lines = token.raw.replace(/\n+$/, "").split("\n");
    if (!marker || lines.length < 2)
        return false;
    const closing = /^ {0,3}(`+|~+)[ \t]*$/.exec(lines[lines.length - 1])?.[1];
    return closing !== undefined && closing[0] === marker[0] && closing.length >= marker.length;
}
const ANSI = /\x1b\[[0-9;]*m|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
function isBlank(line) {
    return line.replace(ANSI, "").trim() === "";
}
/** `rows` without blank rows at either end. */
function trimBlankRows(rows) {
    let start = 0;
    let end = rows.length;
    while (start < end && isBlank(rows[start]))
        start += 1;
    while (end > start && isBlank(rows[end - 1]))
        end -= 1;
    return rows.slice(start, end);
}
/** Pi's markdown theme with fences and bullets toned down: a fence row Pi still draws (a code block
 * nested in a list) is blank or just its language, and `-` bullets read `•` (R5). The returned fence
 * text is short on purpose -- Pi wraps that row like any other, so a long one would spill onto the
 * next (pi-internals row `markdown-codeblock-border`). */
function proseTheme() {
    const base = getMarkdownTheme();
    return {
        ...base,
        codeBlockBorder: (fence) => {
            const lang = fence.replace(/^(`{3,}|~{3,})/, "").trim().split(/\s/)[0] ?? "";
            return UNLABELLED.has(lang) ? "" : base.codeBlockBorder(lang);
        },
        listBullet: (marker) => base.listBullet(marker.replace(/^[-*+] /, "• ")),
    };
}
/**
 * One text part of an assistant reply. `transform` is the reply's markdown transformers (Pi's
 * createMarkdownTransform); it runs per segment, so a transformer sees a fragment of the reply -- a
 * code block on its own, at the code's width -- rather than the whole text. `measure` is the most
 * columns of body text per row (Infinity: no limit).
 */
export class MeasuredMarkdown {
    theme;
    transform;
    measure;
    segments;
    markdownTheme = proseTheme();
    prose = new Map();
    cache;
    constructor(theme, text, transform, measure = DEFAULT_MEASURE) {
        this.theme = theme;
        this.transform = transform;
        this.measure = measure;
        this.segments = splitMarkdownSegments(text.replace(/\t/g, "   "));
    }
    invalidate() {
        this.cache = undefined;
        for (const { markdown } of this.prose.values())
            markdown.invalidate();
    }
    render(width) {
        if (this.cache?.width === width)
            return this.cache.rows;
        const rows = [];
        this.segments.forEach((segment, index) => {
            const segmentRows = trimBlankRows(this.renderSegment(segment, index, width));
            if (segmentRows.length === 0)
                return;
            // One blank row between segments, as between any two blocks (R4).
            if (rows.length > 0)
                rows.push("");
            rows.push(...segmentRows);
        });
        this.cache = { width, rows };
        return rows;
    }
    renderSegment(segment, index, width) {
        if (segment.kind === "prose")
            return this.markdown(index, segment.source).render(Math.min(width, this.measure + 2 * CONTENT_COLUMN));
        if (segment.kind === "table")
            return this.markdown(index, segment.source).render(width);
        const codeWidth = Math.max(1, width - CONTENT_COLUMN);
        const transformed = this.transform(segment.source, codeWidth);
        const token = codeToken(transformed);
        // A transformer turned the code into something else (a diagram, say): draw that as markdown.
        if (token === undefined)
            return this.markdown(index, transformed, false).render(width);
        const isLast = index === this.segments.length - 1;
        // A mermaid block is drawn once its closing fence is in (docs/mermaid-design.md §4.4): half a
        // diagram would jump about while it streams.
        if (codeLanguage(token).toLowerCase() === "mermaid" && fenceClosed(token))
            return this.mermaidRows(token, codeWidth);
        return this.codeRows(token, isLast ? trimPartialClosingFence(token) : (token.text ?? ""), codeWidth);
    }
    /** A mermaid block as box art behind the code rail, under a dim `mermaid` label; its source, with
     * the label saying why, when it can't be drawn or doesn't fit (docs/mermaid-design.md §4.3). */
    mermaidRows(token, codeWidth) {
        const drawn = renderMermaid(this.theme, token.text ?? "", codeWidth);
        const note = drawn.note === undefined ? "" : ` · ${drawn.note}`;
        if (drawn.kind === "source")
            return this.codeRows(token, token.text ?? "", codeWidth, `mermaid${note}`);
        return [this.rail() + piTui.truncateToWidth(this.theme.fg("mdCodeBlockBorder", `mermaid${note}`), codeWidth), ...drawn.rows.map((row) => this.rail() + row)];
    }
    rail() {
        return `${" ".repeat(CODE_RAIL_COLUMN)}${this.theme.fg("borderMuted", "│")}${" ".repeat(CONTENT_COLUMN - CODE_RAIL_COLUMN - 1)}`;
    }
    /** The segment's Pi `Markdown`, kept across renders so its own per-width cache is reused. A code
     * segment a transformer rewrote passes its new text each render (it may differ per width). */
    markdown(index, source, transform = true) {
        const kept = this.prose.get(index);
        if (kept !== undefined) {
            if (kept.source !== source) {
                kept.markdown.setText(source);
                kept.source = source;
            }
            return kept.markdown;
        }
        const markdown = new piTui.Markdown(source, CONTENT_COLUMN, 0, this.markdownTheme, undefined, transform ? { transform: this.transform } : {});
        this.prose.set(index, { markdown, source });
        return markdown;
    }
    /** A code block without its fence rows: an optional dim language label, then the code, every row
     * behind a `│` rail in the marker column and wrapped (not cut) at the full width. */
    codeRows(token, code, codeWidth, label) {
        const lang = codeLanguage(token);
        const rail = this.rail();
        const highlighted = this.markdownTheme.highlightCode?.(code, lang || undefined) ?? code.split("\n").map((line) => this.markdownTheme.codeBlock(line));
        const shown = label ?? (UNLABELLED.has(lang) ? undefined : lang);
        const rows = shown === undefined ? [] : [rail + piTui.truncateToWidth(this.theme.fg("mdCodeBlockBorder", shown), codeWidth)];
        for (const line of highlighted) {
            for (const piece of piTui.wrapTextWithAnsi(line, codeWidth))
                rows.push(rail + piece);
        }
        return rows;
    }
}
//# sourceMappingURL=markdown-layout.js.map