import { isAbsolute, relative } from "node:path";

import {
  type AgentToolResult,
  getLanguageFromPath,
  highlightCode,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";

import { sanitizeTerminalLine } from "../../terminal-sanitize.js";
import { piTui } from "../pi-tui.js";
import { CallLine, createOrUpdateLines, failureRow, type Inspectable, isErrorResult, setCallSummary, textContent } from "./common.js";
import type { ToolRenderContext, ToolRenderers } from "./types.js";

function formatRelativePath(filePath: string | undefined, cwd: string): string {
  if (!filePath || filePath === ".") return ".";
  const normalized = filePath.replace(/\\/g, "/");
  if (isAbsolute(filePath)) {
    const rel = relative(cwd, filePath).replace(/\\/g, "/");
    if (!rel.startsWith("..") && !isAbsolute(rel)) {
      return sanitizeTerminalLine(rel || ".");
    }
    return sanitizeTerminalLine(normalized);
  }
  return sanitizeTerminalLine(normalized.replace(/^\.\//, "") || ".");
}

function replaceTabs(text: string): string {
  return text.replace(/\t/g, "   ");
}

function trimTrailingEmptyLines(lines: string[]): string[] {
  let end = lines.length;
  // highlightCode wraps even an empty line in color codes (e.g. "\x1B[...m\x1B[39m" for the blank
  // line a trailing "\n" produces), so a plain `=== ""` check misses it; compare visible width.
  while (end > 0 && piTui.visibleWidth(lines[end - 1] ?? "") === 0) {
    end--;
  }
  return lines.slice(0, end);
}

function parseEntryLines(output: string, emptyMarker: string): string[] {
  const trimmed = output.replace(/\r/g, "").trim();
  if (!trimmed || trimmed.startsWith(emptyMarker)) {
    return [];
  }
  return trimmed
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !(l.startsWith("[") && l.endsWith("]")));
}

function parseGrepOutput(output: string): {
  lines: string[];
  matchCount: number;
  fileCount: number;
} {
  const rawLines = output
    .replace(/\r/g, "")
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0 && !(l.startsWith("[") && l.endsWith("]")));

  if (rawLines.length === 0 || (rawLines.length === 1 && rawLines[0] === "No matches found")) {
    return { lines: [], matchCount: 0, fileCount: 0 };
  }

  const files = new Set<string>();
  let matchCount = 0;
  for (const line of rawLines) {
    const match = line.match(/^([^:\n]+):(\d+):/);
    if (match && match[1]) {
      matchCount++;
      files.add(match[1]);
    } else {
      const ctxMatch = line.match(/^([^-\n]+)-(\d+)-/);
      if (ctxMatch && ctxMatch[1]) {
        files.add(ctxMatch[1]);
      }
    }
  }

  if (matchCount === 0 && rawLines.length > 0) {
    matchCount = rawLines.length;
    files.add("1");
  }

  return { lines: rawLines, matchCount, fileCount: files.size };
}

/**
 * Error result shared by all four tools: `✗` and the first line collapsed, every line expanded,
 * each painted `error`. The call line above already names the file or pattern.
 */
function renderError(
  context: ToolRenderContext,
  theme: Theme,
  output: string,
  { fallback, expanded }: { fallback: string; expanded: boolean },
): Component {
  const [first = fallback, ...rest] = output ? output.split("\n") : [fallback];
  if (!expanded) return createOrUpdateLines(context, [failureRow(theme, first)], undefined, [0]);
  return createOrUpdateLines(context, [failureRow(theme, first), ...rest.map((line) => theme.fg("error", line))], undefined, [0]);
}

/** A built-in read-only tool's call line: `◆ <verb> <what>`, all in the tool-output tone. */
function callLine(theme: Theme, context: ToolRenderContext, verb: string, what: string): Component {
  return new CallLine("◆", theme, `${theme.fg("toolOutput", verb)} ${what}`, context);
}

/** Collapsed and successful: the count goes on the call line and the result takes no row. */
function collapsedSummary(context: ToolRenderContext, summary: string): Component {
  setCallSummary(context, summary);
  return createOrUpdateLines(context, []);
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

/** Expanded grep/find/ls listing: the first 10 rows, then a count of the rest, which opens every
 * row in the inspector (titled `title`). */
function firstTen(context: ToolRenderContext, lines: string[], theme: Theme, title: string): Component {
  const display = lines.slice(0, 10).map((line) => theme.fg("toolOutput", line));
  if (lines.length <= 10) return createOrUpdateLines(context, display);
  display.push(theme.fg("muted", `… ${lines.length - 10} more`));
  const target = {
    title,
    subtitle: `${lines.length} ${lines.length === 1 ? "line" : "lines"}`,
    lines: lines.map((line) => theme.fg("toolOutput", line)),
    firstLineNumber: 1,
    text: lines.join("\n"),
  };
  return createOrUpdateLines(context, display, { rows: [10], target });
}

/** `:offset-end` for a read call's range, "" when it read the whole file (also the call line's). */
function readRange(args: any): string {
  const start = args?.offset ?? 1;
  const end = args?.limit !== undefined ? start + args.limit - 1 : "";
  const hasRange = args?.offset !== undefined || args?.limit !== undefined;
  return hasRange ? `:${start}${end ? `-${end}` : ""}` : "";
}

// -----------------------------------------------------------------------------
// read renderer
// -----------------------------------------------------------------------------

function renderReadCall(args: any, theme: Theme, context: ToolRenderContext): Component {
  const rawPath = String(args?.path ?? args?.file_path ?? "");
  const relPath = formatRelativePath(rawPath, context.cwd);
  const rangeStr = readRange(args);
  return callLine(theme, context, "read", `${theme.fg("toolOutput", relPath)}${rangeStr ? theme.fg("muted", rangeStr) : ""}`);
}

function renderReadResult(
  result: AgentToolResult<any>,
  options: { expanded: boolean; isPartial: boolean },
  theme: Theme,
  context: ToolRenderContext,
): Component {
  const rawPath = String(context.args?.path ?? context.args?.file_path ?? "");
  const relPath = formatRelativePath(rawPath, context.cwd);
  const output = textContent(result).replace(/\r/g, "");

  if (isErrorResult(result, context)) {
    return renderError(context, theme, output, { fallback: "Error reading file", expanded: options.expanded });
  }

  const lines = highlightRead(output, rawPath, theme);
  const totalLines = result.details?.truncation?.totalLines ?? lines.length;
  // grok content rule: the line count is always stated, on the call line (W3).
  if (!options.expanded) return collapsedSummary(context, theme.fg("dim", plural(totalLines, "line")));
  setCallSummary(context, theme.fg("dim", plural(totalLines, "line")));

  if (lines.length <= 8) {
    return createOrUpdateLines(context, lines);
  }

  const head = lines.slice(0, 5);
  const tail = lines.slice(-3);
  const omitted = lines.length - 8;
  const omittedLine = theme.fg("muted", `… ${omitted} more lines`);
  return createOrUpdateLines(context, [...head, omittedLine, ...tail], readInspectable(context, relPath, output, theme));
}

// Pi's read tool (core/tools/read.js) ends a cut-off result with one of these after a blank line:
// `[Showing lines A-B of N. Use offset=…]`, the same with ` (50.0KB limit)`, or `[N more lines in
// file. Use offset=…]` (the call's own `limit`). Registered in docs/pi-internals.md.
const READ_NOTICE = /\n\n\[(Showing lines (\d+)-(\d+) of (\d+)(?: \(([^)]+) limit\))?|(\d+) more lines in file)\. Use offset=\d+ to continue\.\]\n*$/;

/** A read result split into the file's own lines and Pi's "there is more" notice, as a short
 * label (`lines 1–955 of 1098 · 50.0KB limit`, `142 more lines in file`); exported for
 * test/pi-internals.test.mjs's `read-continuation-notice` check. */
export function splitReadNotice(output: string): { content: string; notice: string | undefined } {
  const match = READ_NOTICE.exec(output);
  if (match === null) return { content: output, notice: undefined };
  const content = output.slice(0, match.index);
  if (match[6] !== undefined) return { content, notice: `${match[6]} more lines in file` };
  const limit = match[5] === undefined ? "" : ` · ${match[5]} limit`;
  return { content, notice: `lines ${match[2]}–${match[3]} of ${match[4]}${limit}` };
}

/** The `… N more lines` row of an expanded read opens every line it returned, numbered from the
 * call's offset. Pi's continuation notice is not a file line: it moves to the subtitle. */
function readInspectable(context: ToolRenderContext, relPath: string, output: string, theme: Theme): Inspectable {
  const rawPath = String(context.args?.path ?? context.args?.file_path ?? "");
  const language = rawPath ? getLanguageFromPath(rawPath) : undefined;
  const offset = Number(context.args?.offset ?? 1);
  const { content, notice } = splitReadNotice(output);
  const lines = highlightRead(content, rawPath, theme);
  const parts = [notice ?? `${lines.length} lines`, ...(language === undefined ? [] : [language])];
  return {
    rows: [5],
    target: {
      title: `read ${relPath}${readRange(context.args)}`,
      subtitle: parts.join(" · "),
      lines,
      firstLineNumber: Number.isInteger(offset) && offset > 0 ? offset : 1,
      text: content.replace(/\n+$/, ""),
    },
  };
}

/** Highlighted lines of read output, trailing blank lines dropped. */
function highlightRead(output: string, rawPath: string, theme: Theme): string[] {
  let renderedLines: string[];
  try {
    const lang = rawPath ? getLanguageFromPath(rawPath) : undefined;
    renderedLines = highlightCode(replaceTabs(output), lang);
  } catch {
    renderedLines = output.split("\n").map((line) => theme.fg("toolOutput", replaceTabs(line)));
  }
  return trimTrailingEmptyLines(renderedLines);
}

export const readRenderers: ToolRenderers = {
  renderCall: renderReadCall,
  renderResult: renderReadResult,
};

// -----------------------------------------------------------------------------
// grep renderer
// -----------------------------------------------------------------------------

function renderGrepCall(args: any, theme: Theme, context: ToolRenderContext): Component {
  const pattern = args?.pattern ? `/${sanitizeTerminalLine(String(args.pattern))}/` : "[missing pattern]";
  let what = theme.fg("toolOutput", pattern);
  if (args?.path) {
    what += theme.fg("toolOutput", ` in ${formatRelativePath(args.path, context.cwd)}`);
  }
  if (args?.glob) {
    what += ` ${theme.fg("muted", `(${sanitizeTerminalLine(String(args.glob))})`)}`;
  }
  return callLine(theme, context, "grep", what);
}

function renderGrepResult(
  result: AgentToolResult<any>,
  options: { expanded: boolean; isPartial: boolean },
  theme: Theme,
  context: ToolRenderContext,
): Component {
  const output = textContent(result);

  if (isErrorResult(result, context)) {
    return renderError(context, theme, output, { fallback: "Error executing grep", expanded: options.expanded });
  }

  const pattern = context.args?.pattern ? `/${context.args.pattern}/` : "[missing pattern]";
  const { lines, matchCount, fileCount } = parseGrepOutput(output);
  const summary = theme.fg("dim", `${plural(matchCount, "match", "matches")} in ${plural(fileCount, "file")}`);
  if (!options.expanded) return collapsedSummary(context, summary);
  setCallSummary(context, summary);

  if (lines.length === 0) {
    return createOrUpdateLines(context, [theme.fg("muted", "No matches found")]);
  }

  return firstTen(context, lines, theme, `grep ${pattern}`);
}

export const grepRenderers: ToolRenderers = {
  renderCall: renderGrepCall,
  renderResult: renderGrepResult,
};

// -----------------------------------------------------------------------------
// find and ls renderers
// -----------------------------------------------------------------------------

/**
 * find and ls results: collapsed is `<label> (N entries)`, expanded lists the entries, and Pi's
 * empty-result message comes back as the muted `emptyMarker`.
 */
function entryListResult(
  toolName: string,
  emptyMarker: string,
  labelOf: (context: ToolRenderContext) => string,
): NonNullable<ToolRenderers["renderResult"]> {
  return (result, options, theme, context) => {
    const output = textContent(result);

    if (isErrorResult(result, context)) {
      return renderError(context, theme, output, { fallback: `Error executing ${toolName}`, expanded: options.expanded });
    }

    const entries = parseEntryLines(output, emptyMarker);
    const summary = theme.fg("dim", plural(entries.length, "entry", "entries"));
    if (!options.expanded) return collapsedSummary(context, summary);
    setCallSummary(context, summary);

    if (entries.length === 0) {
      return createOrUpdateLines(context, [theme.fg("muted", emptyMarker)]);
    }
    return firstTen(context, entries, theme, `${toolName} ${labelOf(context)}`);
  };
}

function renderFindCall(args: any, theme: Theme, context: ToolRenderContext): Component {
  const pattern = sanitizeTerminalLine(String(args?.pattern ?? ""));
  const where = args?.path ? ` in ${formatRelativePath(args.path, context.cwd)}` : "";
  return callLine(theme, context, "find", theme.fg("toolOutput", `${pattern}${where}`));
}

export const findRenderers: ToolRenderers = {
  renderCall: renderFindCall,
  renderResult: entryListResult("find", "No files found matching pattern", (context) => context.args?.pattern ?? ""),
};

function renderLsCall(args: any, theme: Theme, context: ToolRenderContext): Component {
  const relPath = formatRelativePath(args?.path ?? ".", context.cwd);
  return callLine(theme, context, "ls", theme.fg("toolOutput", relPath));
}

export const lsRenderers: ToolRenderers = {
  renderCall: renderLsCall,
  renderResult: entryListResult("ls", "(empty directory)", (context) => formatRelativePath(context.args?.path ?? ".", context.cwd)),
};

// -----------------------------------------------------------------------------
// Combined map keyed by tool name
// -----------------------------------------------------------------------------

export const readOnlyRenderers: Record<string, ToolRenderers> = {
  read: readRenderers,
  grep: grepRenderers,
  find: findRenderers,
  ls: lsRenderers,
};

