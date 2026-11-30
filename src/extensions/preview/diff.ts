// A line diff with line numbers and in-line emphasis, from Pi's own `diff` package (pi-internals
// row `pi-diff-package`: a dependency of pi-coding-agent, not of Paco, resolved from Pi's install).
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

import { printable } from "./files.js";

interface Hunk {
  oldStart: number;
  newStart: number;
  lines: string[];
}
interface WordPart {
  value: string;
  added?: boolean;
  removed?: boolean;
}

const piEntry = import.meta.resolve("@earendil-works/pi-coding-agent");
const { structuredPatch, diffWordsWithSpace } = (await import(
  pathToFileURL(createRequire(piEntry).resolve("diff")).href
)) as {
  structuredPatch(
    oldName: string, newName: string, oldText: string, newText: string, oldHeader: string, newHeader: string,
    options: { context: number; maxEditLength: number },
  ): { hunks: Hunk[] } | undefined;
  diffWordsWithSpace(oldText: string, newText: string): WordPart[];
};

/** Lines of context around each change. */
const CONTEXT = 3;
/** Above this many edits the diff is not computed: a full rewrite of a large file would block the
 * screen for seconds. The full file can still be shown. */
const MAX_EDIT_LENGTH = 5000;
/** Word emphasis is skipped for a pair of lines longer than this together: the word diff has no
 * limit of its own and grows with the square of the length (a 50 KB minified line took 3 s). */
const MAX_EMPHASIS_CHARS = 2000;

export interface DiffRow {
  kind: "add" | "remove" | "context" | "gap";
  oldNo?: number;
  newNo?: number;
  /** For "gap": how many unchanged lines are not shown. */
  text: string;
  /** For "gap": the 1-based line numbers the folded run starts at, so a reviewer can expand it. */
  oldStart?: number;
  newStart?: number;
  /** Character ranges of `text` that changed within the line. */
  emphasis?: Array<[number, number]>;
}

export interface FileDiff {
  rows: DiffRow[];
  added: number;
  removed: number;
  /** Row index of the first changed row of each hunk. */
  changeStarts: number[];
}

/** Text as it is drawn: one form for both sides, so the diff matches what the viewer shows. */
export function displayLines(text: string): string[] {
  if (text === "") return []; // an empty or absent file has no lines, not one empty line
  const lines = text.replace(/\r\n?/g, "\n").split("\n").map((line) => printable(line.replace(/\t/g, "    ")));
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Changed parts of a removed line and the added line paired with it; none when the lines have
 * too little in common for the emphasis to help. */
function emphasize(removed: DiffRow, added: DiffRow): void {
  if (removed.text.length + added.text.length > MAX_EMPHASIS_CHARS) return;
  const parts = diffWordsWithSpace(removed.text, added.text);
  const common = parts.filter((part) => !part.added && !part.removed).reduce((sum, part) => sum + part.value.length, 0);
  if (common * 3 < Math.max(removed.text.length, added.text.length)) return;
  const oldRanges: Array<[number, number]> = [];
  const newRanges: Array<[number, number]> = [];
  let oldAt = 0;
  let newAt = 0;
  for (const part of parts) {
    if (part.removed) oldRanges.push([oldAt, (oldAt += part.value.length)]);
    else if (part.added) newRanges.push([newAt, (newAt += part.value.length)]);
    else {
      oldAt += part.value.length;
      newAt += part.value.length;
    }
  }
  removed.emphasis = oldRanges;
  added.emphasis = newRanges;
}

/** Pairs each run of removed lines with the run of added lines right after it, line by line. */
function emphasizeRuns(rows: DiffRow[], from: number): void {
  for (let at = from; at < rows.length; ) {
    if (rows[at]!.kind !== "remove") {
      at += 1;
      continue;
    }
    const removedStart = at;
    while (at < rows.length && rows[at]!.kind === "remove") at += 1;
    const addedStart = at;
    while (at < rows.length && rows[at]!.kind === "add") at += 1;
    const pairs = Math.min(addedStart - removedStart, at - addedStart);
    for (let pair = 0; pair < pairs; pair += 1) emphasize(rows[removedStart + pair]!, rows[addedStart + pair]!);
  }
}

/** The diff from `before` to `after`, or undefined when there are too many changes to compute. */
export function diffTexts(before: string, after: string): FileDiff | undefined {
  const oldLines = displayLines(before);
  const newLines = displayLines(after);
  const asText = (lines: string[]) => (lines.length === 0 ? "" : `${lines.join("\n")}\n`);
  const patch = structuredPatch("", "", asText(oldLines), asText(newLines), "", "", {
    context: CONTEXT,
    maxEditLength: MAX_EDIT_LENGTH,
  });
  if (patch === undefined) return undefined;
  const diff: FileDiff = { rows: [], added: 0, removed: 0, changeStarts: [] };
  let previousOldEnd = 1;
  let previousNewEnd = 1;
  for (const hunk of patch.hunks) {
    const skipped = hunk.oldStart - previousOldEnd;
    if (skipped > 0) diff.rows.push({ kind: "gap", text: String(skipped), oldStart: previousOldEnd, newStart: previousNewEnd });
    const hunkStart = diff.rows.length;
    let oldNo = hunk.oldStart;
    let newNo = hunk.newStart;
    let inChange = false;
    for (const line of hunk.lines) {
      const sign = line[0];
      const text = line.slice(1);
      if (sign === "\\") continue; // "\ No newline at end of file"
      if (sign === " ") {
        diff.rows.push({ kind: "context", oldNo: oldNo++, newNo: newNo++, text });
        inChange = false;
        continue;
      }
      if (!inChange) diff.changeStarts.push(diff.rows.length);
      inChange = true;
      if (sign === "-") {
        diff.rows.push({ kind: "remove", oldNo: oldNo++, text });
        diff.removed += 1;
      } else {
        diff.rows.push({ kind: "add", newNo: newNo++, text });
        diff.added += 1;
      }
    }
    previousOldEnd = oldNo;
    previousNewEnd = newNo;
    emphasizeRuns(diff.rows, hunkStart);
  }
  const tail = oldLines.length + 1 - previousOldEnd;
  if (patch.hunks.length > 0 && tail > 0) diff.rows.push({ kind: "gap", text: String(tail), oldStart: previousOldEnd, newStart: previousNewEnd });
  return diff;
}
