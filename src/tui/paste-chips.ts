// Paste chips and image attachments ("粘贴标签和预览浮窗" table).
//
// Pi's own `Editor` (pi-tui components/editor.ts) already folds a big paste into an atomic
// `[paste #N +N lines]` marker (see `handlePaste`, `segmentWithMarkers`, `handleBackspace`,
// `expandPasteMarkers`), but every one of those methods -- and the `pastes`/`pasteCounter` fields
// backing them -- is declared `private` in pi-tui's shipped .d.ts, and `Editor` has no constructor
// hook to change the threshold or label. A subclass can't override a private member (tsc rejects
// it), so this wraps an `Editor` instance instead of extending it, reimplementing just the paste
// interception, chip bookkeeping and atomic delete/expand on top of `Editor`'s public API
// (`getText`, `getCursor`, `insertTextAtCursor`, `setText`, `handleInput`, `render`, `handleMouse`)
// plus one private field, `state` (see "Chip registry" below).
//
// Because the wrapper's chip marker text (`[Pasted: N lines]`, `[Image #N]`) is inserted verbatim
// into the inner editor's buffer, `render()` needs no translation step: what's stored is exactly
// what's displayed, and Pi's own word-wrap/cursor-highlight code runs unmodified over it.
//
// Chip registry. A `[Pasted: N lines]` label carries no id, so its content is found by position:
// `slots[i]` belongs to the i-th text-chip label in the document, and is a content id (a key into
// `textContents`) or `null` for label-shaped text that has no content (typed by hand, yanked back
// from the kill ring, part of an expanded paste). Invariant, checked after every edit: `slots` has
// exactly one entry per text-chip label, in document order, and a non-null entry's content was
// pasted under that very label -- so no label ever resolves to another chip's content.
// `[Image #N]` labels carry their id; image data stays in `imageChips` until the draft is sent,
// and ids are never reused within a draft (a new id is above every id the draft has seen), so a
// label deleted and brought back by undo resolves to its own image. A label whose id has no data
// (typed, or recalled from history) is not a chip: drawn unattached, edited as plain text.
//
// How `slots` follows edits:
// - Undo and history. pi-tui's `pushUndoSnapshot()` structuredClones `Editor.state` onto its undo
//   stack, `undo()` Object.assigns the popped clone back onto `state`, and `navigateHistory()`
//   clones `state` into `historyDraft` on the way into history and reinstalls it with
//   `this.state = draft` on the way out. `slots` is stored on that same object
//   (`state.pacoTextChips`), so every one of those paths restores the registry exactly as it was
//   for that text, with no bookkeeping of our own. `sync()` recognises a restore by the array's
//   identity (Pi's copy is a clone, never the array we last wrote).
// - Every other edit (typing, Pi's deletes and kills, yank, setText): `carryOver()` diffs the
//   previous text against the new one around the caret; a label wholly outside the changed range
//   keeps its slot, one inside it is gone, and a new one is contentless. A recalled history entry
//   replaces the draft, so every label in it is contentless.
// - A delete key that removes only part of a label (Backspace at a chip's end, Ctrl+W after
//   "[A] ", Alt+D before " [A]") would leave a fragment like "[Pasted: 4 lines";
//   `removeChipFragments()` deletes the rest, so a partially covered chip is fully deleted. The
//   snapshots its synthetic keystrokes push are dropped from Pi's undo stack, so one Ctrl+-
//   restores the whole chip (the same for expanding a chip).
//
// Pi's own per-grapheme atomicity lives in the private `segment()` override, unreachable from
// here, so arrow keys, word/Home/End jumps and a single click all move the caret with no idea a
// chip is meant to be one unit. `snapOutOfChipSpan` corrects that after every such move: if the
// caret landed strictly inside a span, it's stepped the rest of the way to whichever boundary the
// move was heading toward, so typing never lands mid-label.
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { ImageContent } from "@earendil-works/pi-ai";
import type { AutocompleteProvider, Editor, EditorOptions, EditorTheme, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";

import { resolveHomeDir } from "../paths.js";
import { piTui } from "./pi-tui.js";

// Pi's magic-number sniffer (utils/mime.js) isn't part of the public API; loaded the same way
// key-handlers.ts loads Pi's clipboard readers. Used synchronously inside handlePaste, so it's
// resolved once at module load rather than per paste.
const piDist = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
const { detectSupportedImageMimeType } = (await import(pathToFileURL(join(piDist, "utils", "mime.js")).href)) as {
  detectSupportedImageMimeType(buffer: Buffer): string | null;
};

const MIN_PASTE_LINES = 4;
/** Characters above which even a one-line paste folds: a few long paragraphs otherwise fill the
 * prompt with wrapped rows (Pi's own Editor folds above 1000 characters too). */
const MAX_PASTE_CHARS = 1000;

const TEXT_CHIP_SOURCE = String.raw`\[Pasted: (?:\d+ lines|\d+(?:\.\d+)? KB)\]`;
const IMAGE_CHIP_SOURCE = String.raw`\[Image #(\d+)\]`;
const CHIP_REGEX_G = new RegExp(`${TEXT_CHIP_SOURCE}|${IMAGE_CHIP_SOURCE}`, "g");
const TEXT_CHIP_REGEX_G = new RegExp(TEXT_CHIP_SOURCE, "g");
const IMAGE_CHIP_SINGLE = new RegExp(`^${IMAGE_CHIP_SOURCE}$`);
/** Every `[Image #N]` label in a text; group 1 is N. For `replace`/`matchAll` only (it's global). */
const IMAGE_LABEL_G = new RegExp(IMAGE_CHIP_SOURCE, "g");

/** The numbers of the `[Image #N]` labels in `text`, in order. */
export function imageLabelNumbers(text: string): number[] {
  return [...text.matchAll(IMAGE_LABEL_G)].map((match) => Number(match[1]));
}

// The label each image was sent under (set when a draft is resolved for sending). The tag rides on
// the image object itself, which Pi hands through its steering/follow-up queue unchanged, so a
// restored draft gets each image back under its own label, whatever else the text holds.
const sentLabels = new WeakMap<ImageContent, number>();

/** Images from a stored user message (/fork, /tree), tagged with the labels they were sent under,
 * or none when that can't be known. The editor attaches an image once per label that had data, in
 * the order the labels first appear, and Pi keeps that order; so when the text has exactly as many
 * distinct labels as the message has images, no label went out without data and no image was
 * dropped, and the i-th label is the i-th image's own. With no labels at all (the `@image` startup
 * message, an extension's image) nothing can be mislabelled: the images come back untagged, as new
 * chips. Otherwise (a label typed without an image, an image Pi omitted) the pairing is unknown and
 * the labels stay without data. */
export function labelStoredImages(text: string, images: readonly ImageContent[]): ImageContent[] {
  if (images.every((image) => sentLabels.has(image))) return [...images];
  const labels = [...new Set(imageLabelNumbers(text))];
  if (labels.length === 0) return [...images];
  if (labels.length !== images.length) return [];
  images.forEach((image, index) => sentLabels.set(image, labels[index]!));
  return [...images];
}

/** The labels in `text` that none of `images` was sent under: they go out as text only. */
export function unattachedImageLabels(text: string, images: readonly ImageContent[]): number[] {
  const attached = new Set(images.map((image) => sentLabels.get(image)));
  return [...new Set(imageLabelNumbers(text))].filter((id) => !attached.has(id));
}

// A label with no image data behind it is drawn dim and struck through, so it never looks like an
// attached image (it isn't a chip either: no preview, not deleted as a unit).
const UNATTACHED_ON = "\x1b[2;9m";
const UNATTACHED_OFF = "\x1b[22;29m";
// Escapes the Editor draws inside a line: SGR styling and the caret (Pi's `\x1b_pi:c\x07` marker,
// then an inverted character ending in a reset).
const DRAWN_ESCAPE = String.raw`(?:\x1b\[[0-9;]*m|\x1b_[^\x07]*\x07)`;
const DRAWN_ESCAPES = `${DRAWN_ESCAPE}*`;
const DRAWN_ESCAPE_G = new RegExp(DRAWN_ESCAPE, "g");
/** An `[Image #N]` label as drawn in the rendered lines joined with "\n": the caret's escapes can sit
 * between any two characters, and a soft wrap can break it at its space (padding spaces, then the
 * next line; with the caret on that space, its reset before the padding). Group 1 is N, possibly
 * with escapes in it. */
const DRAWN_IMAGE_LABEL_G = new RegExp(
  [..."[Image"].map((char) => char.replace("[", "\\[")).join(DRAWN_ESCAPES) +
    `${DRAWN_ESCAPES}(?: |(?: |${DRAWN_ESCAPE})*\\n *)${DRAWN_ESCAPES}#${DRAWN_ESCAPES}((?:\\d|${DRAWN_ESCAPE})+)\\]`,
  "g",
);
/** Text that isn't a label but can be drawn like a wrapped one: `[Image` and `#N]` split by a hard
 * newline, or by any run of spaces but one (group 1 is N). Only the draft's text tells these apart
 * from a label a soft wrap splits at its space: padding makes them look the same once drawn. */
const IMAGE_LABEL_NEAR_MISS_G = /\[Image(?! #)(?: *\n *| *)#(\d+)\]/g;

/** Styles a drawn label as unattached: dim and struck through from `[` to `]`, again after any
 * styling inside it (the caret's reset), and not over the padding at a soft wrap. */
function drawUnattached(label: string): string {
  const restyled = label
    .replace(DRAWN_ESCAPE_G, (escape) => (escape.endsWith("m") ? `${escape}${UNATTACHED_ON}` : escape))
    .replace(/( *\n *)/, `${UNATTACHED_OFF}$1${UNATTACHED_ON}`);
  return `${UNATTACHED_ON}${restyled}${UNATTACHED_OFF}`;
}

const LEFT_ARROW = "\x1b[D";
const RIGHT_ARROW = "\x1b[C";
const BACKSPACE = "\x7f";
const FORWARD_DELETE = "\x1b[3~";
/** Pi's keys that delete text; any of them can cut a chip label in two. */
const DELETE_ACTIONS = [
  "tui.editor.deleteCharBackward",
  "tui.editor.deleteCharForward",
  "tui.editor.deleteWordBackward",
  "tui.editor.deleteWordForward",
  "tui.editor.deleteToLineStart",
  "tui.editor.deleteToLineEnd",
] as const;
/** The DELETE_ACTIONS after which Pi's Editor itself re-checks whether to open autocomplete
 * (handleBackspace/handleForwardDelete); the word and line deletes never do. */
const CHAR_DELETE_ACTIONS = ["tui.editor.deleteCharBackward", "tui.editor.deleteCharForward"] as const;
/** Pi's keys that can swap the draft for a history entry (Editor.navigateHistory). */
const HISTORY_ACTIONS = ["tui.editor.cursorUp", "tui.editor.cursorDown", "tui.editor.historyPrevious", "tui.editor.historyNext"] as const;

export interface ImageChipMeta {
  id: number;
  mimeType: string;
  base64: string;
  byteLength: number;
  width: number | undefined;
  height: number | undefined;
}

export type ChipInfo =
  | { kind: "text"; label: string; start: number; end: number; justPasted: boolean; content: string; offset: number }
  | { kind: "image"; label: string; start: number; end: number; justPasted: boolean; image: ImageChipMeta };

/** A content id into `textContents`, or null for a text-chip label with no content. */
type TextChipSlot = number | null;

/** The private `Editor.state` object (pi-tui's components/editor.js, see package.json for the
 * pinned version), plus the registry we
 * store on it -- a string key, because structuredClone drops symbol-keyed properties. */
interface EditorStateWithChips {
  lines: string[];
  cursorLine: number;
  cursorCol: number;
  pacoTextChips?: TextChipSlot[];
}

interface ChipMatch {
  text: string;
  start: number;
  end: number;
}

/** A single trailing newline is the terminator of the pasted text's last line, not an extra empty
 * line after it -- grok's own line count agrees (a paste ending in "\n" with 40 real lines shows
 * "40 lines", not 41). Used both for the chip label's count and the preview popup's line list, so
 * the two never disagree. Only ONE trailing newline is dropped; a genuine blank line before it
 * (two or more trailing newlines) still counts. */
export function dropTrailingNewline(text: string): string {
  return text.endsWith("\n") ? text.slice(0, -1) : text;
}

/** A paste triggers a chip at >=4 lines OR >1000 characters; lines wins
 * the label when both are true, matching grok's own priority. */
export function decidePasteChip(text: string): { label: string; lines: number; bytes: number } | undefined {
  const lines = dropTrailingNewline(text).split("\n").length;
  const bytes = Buffer.byteLength(text, "utf8");
  if (lines < MIN_PASTE_LINES && text.length <= MAX_PASTE_CHARS) return undefined;
  const kb = bytes / 1024;
  const label = lines >= MIN_PASTE_LINES ? `[Pasted: ${lines} lines]` : `[Pasted: ${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB]`;
  return { label, lines, bytes };
}

const PASTED_IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|svg|tiff?|heic|heif|avif)$/i;

function expandPastedPath(candidate: string, cwd: string): string | undefined {
  if (candidate === "" || candidate.includes("\n")) return undefined;
  const expanded = candidate === "~" || candidate.startsWith("~/")
    ? join(resolveHomeDir(process.env), candidate.slice(1))
    : candidate;
  return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}

/** Resolves a single-line pasted string to an existing image file's absolute path, or undefined
 * (not a path, or the file doesn't exist) -- mirrors file-arguments.ts's own `~`/relative handling. */
export function resolveImagePath(candidate: string, cwd: string): string | undefined {
  const absolute = expandPastedPath(candidate, cwd);
  if (absolute === undefined) return undefined;
  try {
    return existsSync(absolute) && statSync(absolute).isFile() ? absolute : undefined;
  } catch {
    return undefined;
  }
}

const IMAGE_SNIFF_BYTES = 4100;
const MAX_PASTED_IMAGE_BYTES = 25 * 1024 * 1024;

/** Read only the leading header bytes first so pasting a huge non-image path never loads the whole
 * file into memory (F11). Only reads the full file when magic bytes match a supported image and
 * the file is within `MAX_PASTED_IMAGE_BYTES`. */
function readSniffedImage(absolute: string): { bytes: Buffer; mimeType: string } | undefined {
  const stats = statSync(absolute);
  if (!stats.isFile()) return undefined;
  const header = Buffer.allocUnsafe(Math.min(IMAGE_SNIFF_BYTES, Math.max(0, stats.size)));
  let bytesRead = 0;
  if (header.length > 0) {
    const fd = openSync(absolute, "r");
    try {
      bytesRead = readSync(fd, header, 0, header.length, 0);
    } finally {
      closeSync(fd);
    }
  }
  const mimeType = detectSupportedImageMimeType(header.subarray(0, bytesRead));
  if (!mimeType || stats.size > MAX_PASTED_IMAGE_BYTES) return undefined;
  return { bytes: readFileSync(absolute), mimeType };
}

/** Sniffs a file's first bytes for a supported image format; undefined if it isn't one or cannot be read. */
export function sniffImageFile(path: string): { bytes: Buffer; mimeType: string } | undefined {
  try {
    return readSniffedImage(path);
  } catch {
    return undefined;
  }
}

export type PastedImageFileResult =
  | { kind: "image"; bytes: Buffer; mimeType: string }
  | { kind: "unreadable"; path: string; error: NodeJS.ErrnoException }
  | { kind: "none" };

/** Resolves and sniffs a single-line pasted image path, distinguishing permission errors on image-named
 * paths (e.g. macOS container sandbox EPERM on WeChat's RWTemp image path when pasting via Cmd+V) from
 * ordinary non-image paths or plain words in an unsearchable directory. */
export function readPastedImageFile(candidate: string, cwd: string): PastedImageFileResult {
  const absolute = expandPastedPath(candidate, cwd);
  if (absolute === undefined) return { kind: "none" };
  try {
    const sniffed = readSniffedImage(absolute);
    return sniffed ? { kind: "image", bytes: sniffed.bytes, mimeType: sniffed.mimeType } : { kind: "none" };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if ((code === "EPERM" || code === "EACCES") && PASTED_IMAGE_EXT_RE.test(absolute)) {
      return { kind: "unreadable", path: absolute, error: error as NodeJS.ErrnoException };
    }
    return { kind: "none" };
  }
}

function chipMatches(text: string, regex: RegExp): ChipMatch[] {
  return [...text.matchAll(regex)].map((match) => {
    const start = match.index ?? 0;
    return { text: match[0], start, end: start + match[0].length };
  });
}

function cursorOffset(text: string, cursor: { line: number; col: number }): number {
  const lines = text.split("\n");
  let offset = 0;
  for (let line = 0; line < cursor.line; line += 1) offset += (lines[line]?.length ?? 0) + 1;
  return offset + cursor.col;
}

/** Aligns `before` and `after` as one contiguous edit: `prefix` characters at the start and
 * `suffix` at the end are unchanged. When that split is ambiguous (deleting one of two identical
 * labels "[A][A]" -> "[A]"), the prefix is cut at the caret, where the edit happened. */
function alignEdit(before: string, beforeCursor: number, after: string, afterCursor: number): { prefix: number; suffix: number } {
  const shorter = Math.min(before.length, after.length);
  let maxPrefix = 0;
  while (maxPrefix < shorter && before[maxPrefix] === after[maxPrefix]) maxPrefix += 1;
  let maxSuffix = 0;
  while (maxSuffix < shorter && before[before.length - 1 - maxSuffix] === after[after.length - 1 - maxSuffix]) maxSuffix += 1;
  if (maxPrefix + maxSuffix <= shorter) return { prefix: maxPrefix, suffix: maxSuffix };
  const prefix = Math.max(shorter - maxSuffix, Math.min(maxPrefix, beforeCursor, afterCursor));
  return { prefix, suffix: shorter - prefix };
}

interface ChipEditorOptions extends EditorOptions {
  /** Read live so an image path pasted after /resume resolves against the new session's cwd. */
  getCwd: () => string;
  /** The highest `[Image #N]` label in the session's user messages (Transcript.highestImageNumber):
   * a new chip is numbered above it and above every label in the draft. The label stays in the
   * sent text, so the transcript shows the chip's own number. Read live; without it the editor
   * keeps counting up from its own last chip. */
  getHighestImageNumber?: () => number;
  /** Called when a single-line paste resolves to a file path that threw EPERM/EACCES on open/stat
   * (such as a WeChat sandboxed image path on macOS Cmd+V); lets the host fall back to clipboard
   * image bytes or surface a notice instead of crashing. */
  onUnreadableImagePath?: (path: string, rawText: string, error: NodeJS.ErrnoException) => void;
}

/**
 * Wraps pi-tui's `Editor`, adding atomic paste/image chips on top of its public API. See the
 * module comment for why this wraps instead of extending `Editor`, and how the chip registry works.
 */
export class ChipEditor {
  private readonly inner: Editor;
  private readonly getCwd: () => string;
  private readonly getHighestImageNumber: () => number;
  private readonly onUnreadableImagePath: ((path: string, rawText: string, error: NodeJS.ErrnoException) => void) | undefined;
  private lastImageId = 0;
  /** Content of every text chip pasted into this draft, by content id; see the module comment. */
  private textContents = new Map<number, { label: string; content: string }>();
  private textContentCounter = 0;
  private imageChips = new Map<number, ImageChipMeta>();
  /** The text, caret offset and slots as of the last `sync()`. */
  private synced: { text: string; cursor: number; slots: TextChipSlot[] } = { text: "", cursor: 0, slots: [] };
  /** Cursor position immediately after the most recent paste-created chip, for the "paste again to
   * expand" gesture; cleared once consumed or once another chip-aware edit happens. */
  private lastPastedChip: { line: number; col: number } | undefined;
  private isInPaste = false;
  private pasteBuffer = "";
  private autocompleteProvider: AutocompleteProvider | undefined;

  onChange?: (text: string) => void;
  /** Fired on Enter with the message expanded to full text and image chips extracted, in place of
   * Editor's own `onSubmit` (which only ever sees a single text string). */
  onSubmitImages?: (text: string, images: ImageContent[]) => void;

  constructor(tui: TUI, theme: EditorTheme, options: ChipEditorOptions) {
    this.getCwd = options.getCwd;
    this.getHighestImageNumber = options.getHighestImageNumber ?? (() => this.lastImageId);
    this.onUnreadableImagePath = options.onUnreadableImagePath;
    this.inner = new piTui.Editor(tui, theme, options);
    this.inner.onChange = (text) => this.onChange?.(text);
    this.inner.onSubmit = (text) => this.deliverSubmit(text);
    this.sync();
  }

  get focused(): boolean {
    return this.inner.focused;
  }

  set focused(value: boolean) {
    this.inner.focused = value;
  }

  get borderColor(): (text: string) => string {
    return this.inner.borderColor;
  }

  set borderColor(value: (text: string) => string) {
    this.inner.borderColor = value;
  }

  render(width: number): string[] {
    const lines = this.inner.render(width);
    // A drawn label split across lines may be a near miss instead; when the draft has one with the
    // same number, such a label is left plain, even if a real one could also be wrapped there.
    const nearMisses = new Set([...this.getText().matchAll(IMAGE_LABEL_NEAR_MISS_G)].map((match) => Number(match[1])));
    const drawn = lines.join("\n").replace(DRAWN_IMAGE_LABEL_G, (label, id: string) => {
      const number = Number(id.replace(DRAWN_ESCAPE_G, ""));
      if (this.imageChips.has(number) || (label.includes("\n") && nearMisses.has(number))) return label;
      return drawUnattached(label);
    });
    return drawn.split("\n");
  }

  invalidate(): void {
    this.inner.invalidate();
  }

  getText(): string {
    return this.inner.getText();
  }

  getCursor(): { line: number; col: number } {
    return this.inner.getCursor();
  }

  addToHistory(text: string): void {
    this.inner.addToHistory(text);
  }

  setAutocompleteProvider(provider: AutocompleteProvider): void {
    this.autocompleteProvider = provider;
    this.inner.setAutocompleteProvider(provider);
  }

  setAutocompleteMaxVisible(maxVisible: number): void {
    this.inner.setAutocompleteMaxVisible(maxVisible);
  }

  isShowingAutocomplete(): boolean {
    return this.inner.isShowingAutocomplete();
  }

  /** Replaces the whole draft. Chips in the part of the text that didn't change keep their content
   * -- restoring a queued message ahead of the current draft on Esc/Ctrl+C/Alt+Up (keys.ts,
   * session-tree-commands.ts) or the /fork editor-slot restore prepends to the raw, unexpanded text
   * (`getText`, not `getExpandedText`), so every chip already in it survives. Pi's `setText` pushes
   * an undo snapshot, so Ctrl+- after /new or Ctrl+G brings back the old draft with its chips. */
  /** Empties the editor for a message that was just sent some way other than Enter (Alt+Enter,
   * a submit from app.ts): like Enter, the new draft starts without the old chips' data. */
  clearDraft(): void {
    this.setText("");
    this.resetChips();
  }

  /** Text that was sent, back into a draft (a prompt that failed, Esc/Alt+Up queue restore, /fork,
   * /tree): each image comes back under the label it was sent under (`sentLabels`), whatever
   * the position of that label in the text. An image with no label in the text (an extension's
   * queued message) is added as a new chip at the end. Labels left without an image stay as
   * text, drawn as unattached. Returns the text to put in the editor. */
  restoreDraftImages(text: string, images: readonly ImageContent[]): string {
    const labels = new Set(imageLabelNumbers(text));
    const restored = new Map<number, string>();
    const extra: string[] = [];
    for (const image of images) {
      const id = sentLabels.get(image);
      const bytes = Buffer.from(image.data, "base64");
      if (id === undefined || !labels.has(id)) extra.push(this.registerImage(bytes, image.mimeType));
      else if (!restored.has(id)) restored.set(id, this.registerImage(bytes, image.mimeType, id));
    }
    const relabelled = text.replace(IMAGE_LABEL_G, (label, id: string) => restored.get(Number(id)) ?? label);
    return [relabelled, ...extra].filter((part) => part !== "").join(" ");
  }

  setText(text: string): void {
    this.inner.setText(text);
    this.sync();
    // A restored queued message prepended ahead of a fresh chip shifts its line/column, so the old
    // `{line, col}` no longer points at the chip's end and must not be trusted by chipForPopup.
    this.lastPastedChip = undefined;
  }

  insertTextAtCursor(text: string): void {
    this.inner.insertTextAtCursor(text);
    this.sync();
  }

  /** Ctrl+V with text on the clipboard: goes through the same fold-or-not decision as a terminal
   * bracketed paste, unlike `insertTextAtCursor` (used for programmatic,
   * not-a-paste insertions, e.g. an extension's `pasteToEditor`), which never folds. */
  pasteText(text: string): void {
    this.handlePaste(text);
  }

  /** Text chips expanded to their full content; image chips keep their `[Image #N]` label in the
   * text and their data goes out as attachments (发送 row, D11). Non-destructive: safe to
   * call more than once before the caller decides what to do with the result (e.g. keys.ts reads
   * this and `getImageAttachments()` separately for Alt+Enter). */
  getExpandedText(): string {
    return this.resolveForSubmit(this.inner.getText(), this.synced.slots).text;
  }

  getImageAttachments(): ImageContent[] {
    return this.resolveForSubmit(this.inner.getText(), this.synced.slots).images;
  }

  /** Registers an image's data without inserting anything -- for a caller building the marker into
   * arbitrary text itself (restoreDraftImages) ahead of one `setText()` call, rather than at the
   * current cursor. Returns the `[Image #N]` label to place in that text. `preferredId` (the
   * number the image was sent under) is used unless the draft holds a different image under it. */
  registerImage(bytes: Uint8Array, mimeType: string, preferredId?: number): string {
    const base64 = Buffer.from(bytes).toString("base64");
    const usable = preferredId !== undefined && (this.imageChips.get(preferredId) === undefined || this.imageChips.get(preferredId)?.base64 === base64);
    const id = usable ? preferredId : Math.max(this.getHighestImageNumber(), ...this.imageChips.keys(), ...imageLabelNumbers(this.inner.getText())) + 1;
    this.lastImageId = id;
    const dimensions = piTui.getImageDimensions(base64, mimeType);
    this.imageChips.set(id, {
      id,
      mimeType,
      base64,
      byteLength: bytes.byteLength,
      width: dimensions?.widthPx,
      height: dimensions?.heightPx,
    });
    return `[Image #${id}]`;
  }

  /** Ctrl+V with an image on the clipboard, or an `@image`-equivalent drop: adds an `[Image #N]`
   * chip at the cursor. `bytes` are kept as-is; AgentSession resizes for the model at send time
   * (agent-session.js's `_normalizePromptImages`), so there's no need to do it here too. */
  insertImageChip(bytes: Uint8Array, mimeType: string): void {
    const label = this.registerImage(bytes, mimeType);
    this.lastPastedChip = undefined;
    this.insertTextAtCursor(label);
  }

  /** The chip the caret sits *on*. Two passes, so two adjacent chips (`A.end === B.start`, no
   * character between them) resolve consistently to the second one at their shared boundary instead
   * of getting stuck on the first: (1) a chip that strictly contains the caret (`start <= col <
   * end`) always wins, checked in document order, so at a shared boundary this finds B (the first
   * chip for which the boundary column is strictly `< end`) rather than A (for which it's `===
   * end`, no longer "in" it -- see below); (2) only if nothing does, an image chip's own `end` still
   * counts (no Enter-conflict, they never expand, so there's nothing to protect there) -- but never
   * a text chip's, whose `end` right after a fresh paste is deliberately not "on the chip" (item 2,
   *): Enter there must send like grok, not expand. Drives Enter-to-expand,
   * the footer's `Enter:expand` shortcut, and double-click. */
  chipAtCursor(): ChipInfo | undefined {
    const cursor = this.inner.getCursor();
    const inside = this.findChip(cursor.line, (start, end) => cursor.col >= start && cursor.col < end);
    if (inside !== undefined) return this.chipInfo(cursor.line, inside);
    const atEnd = this.findChip(cursor.line, (_start, end) => cursor.col === end);
    if (atEnd !== undefined && IMAGE_CHIP_SINGLE.test(atEnd.text)) return this.chipInfo(cursor.line, atEnd);
    return undefined;
  }

  /** `chipAtCursor()`, or -- if the caret is still exactly where the most recent paste left it --
   * the chip that paste just created. For the preview popup (still shown right after pasting, per
   * the spec table) and the "paste again to expand" gesture, both of which must keep working even
   * though `chipAtCursor()` alone no longer counts that position as "on the chip". */
  chipForPopup(): ChipInfo | undefined {
    const strict = this.chipAtCursor();
    if (strict !== undefined) return strict;
    const cursor = this.inner.getCursor();
    if (this.lastPastedChip?.line !== cursor.line || this.lastPastedChip.col !== cursor.col) return undefined;
    const match = this.findChip(cursor.line, (_start, end) => cursor.col === end);
    return match && this.chipInfo(cursor.line, match);
  }

  handleInput(data: string): void {
    if (this.isInPaste || data.includes("\x1b[200~")) {
      this.bufferPaste(data);
      return;
    }
    // Any key other than a fresh paste ends the "just pasted" window: pasting again right after
    // expands that chip, but arrowing away and back to the same column
    // is "cursor landed on it later", not "still fresh from the paste" -- a different popup hint.
    this.lastPastedChip = undefined;
    if (this.interceptChipKey(data)) return;
    const kb = piTui.getKeybindings();
    const before = { ...this.synced, lineCol: this.inner.getCursor() };
    // A recalled history entry is unrelated text: a label in it has no content, even where it
    // happens to line up with a chip in the draft.
    const recallsHistory = HISTORY_ACTIONS.some((action) => kb.matches(data, action));
    this.innerInput(data, recallsHistory ? "replace" : "edit");
    // Pi's Editor treats Shift+Backspace as a character deletion independently of keybindings.
    const deletesChar = CHAR_DELETE_ACTIONS.some((action) => kb.matches(data, action)) || piTui.matchesKey(data, "shift+backspace");
    if (deletesChar || DELETE_ACTIONS.some((action) => kb.matches(data, action))) {
      this.removeChipFragments(before, deletesChar);
    }
    this.snapOutOfChipSpan(before.lineCol);
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    // Same rule as handleInput: a deliberate interaction other than a fresh paste ends the "just
    // pasted" window (the "paste again to expand" gesture and its popup hint), so a plain click
    // that lands on a chip reads as "the caret landed on it" (spec table), not "still fresh from
    // the paste". Only "press" counts as that: wheel/move events reach this handler too (the
    // pointer merely being over the prompt while scrolling the transcript, say), and clearing on
    // those would make a paste-again gesture insert a second chip instead of expanding, right after
    // nothing more than an incidental mouse movement.
    if (event.type === "press") {
      this.lastPastedChip = undefined;
      // The autocomplete dropdown (Editor.handleMouse's own top check, which runs for every event
      // type, not just clicks) gets first refusal; if it claims the press, that result stands.
      const autocomplete = this.innerMouse(event);
      if (autocomplete !== undefined) return autocomplete;
      if (event.button !== "left") return undefined;
      // Editor.handleMouse otherwise declines every press outright (it only positions the caret on
      // a "click", i.e. press+release with no movement in between) so there is no way to ask it
      // "would this land on a chip" without actually positioning the caret. Probe by feeding it a
      // synthetic click at the same coordinates -- a pure, idempotent function of (line, col), so
      // the real click that follows (whether delivered here via a capture, or via the alt-screen's
      // own unclaimed-press-then-synthesized-click path) recomputes the identical position.
      const before = this.inner.getCursor();
      this.innerMouse({ ...event, type: "click", clickCount: 1 });
      const onChip = this.chipAtCursor() !== undefined;
      if (!onChip) {
        // Not claiming this press: put the caret back where it was (same line only -- there's no
        // cheap way to move it back across lines without simulating arrow keys, word-wrap and all,
        // so a vertical probe is an accepted, narrower version of the same gap already documented
        // for snapOutOfChipSpan). Before this, an ordinary press on plain text silently moved the
        // caret and could exit Editor's own history-browsing (both are its private click-handling
        // side effects, not something this probe can undo) even though the gesture goes on to be
        // unclaimed and handled as drag-select/plain-click by the alt-screen instead.
        if (this.inner.getCursor().line === before.line) this.moveCursorToColumn(before.line, before.col);
        return undefined; // let the alt-screen's native drag-select run instead
      }
      this.snapOutOfChipSpan(before, true);
      // Claim the whole gesture (Editor's own "just focus" pattern) so a second click here is
      // delivered to us as a real clickCount, instead of the screen's own
      // double-click-selects-the-word-under-the-cursor behavior claiming it first -- but only when
      // the press actually lands on a chip, so ordinary prompt text keeps its drag-select.
      return { handled: true, focus: true, capture: true };
    }
    const before = this.inner.getCursor();
    const result = this.innerMouse(event);
    if (event.type === "click" && (event.clickCount ?? 1) >= 2) {
      const chip = this.chipAtCursor();
      if (chip?.kind === "text") {
        this.expandTextChip(chip);
        return { ...result, handled: true, render: true };
      }
    }
    // A genuine click always snaps to the chip's start, not "whichever boundary it was heading
    // toward" -- a click has no direction of its own (only `handleInput`'s arrow/word-jump moves
    // do), and `before` here can itself be a leftover from the press branch's own probe-and-snap
    // rather than where the caret truly was before this gesture, which would otherwise sometimes
    // read as "moving forward" and land at `end` -- exactly the position chipAtCursor() (item 2)
    // no longer treats as "on" a text chip, silently hiding the popup and Enter:expand after a
    // perfectly ordinary single click.
    this.snapOutOfChipSpan(before, event.type === "click");
    return result;
  }

  /** Editor's own cursor movement (arrows, word/Home/End jumps, a single click) has no idea our
   * chip markers are meant to be one atomic unit, so it can land the caret strictly inside one --
   * and typing there would break the label. After any such move, if the caret ended up inside a
   * span, step it the rest of the way to whichever boundary it was heading toward (nearer one) --
   * or, when `toStart` is set (every mouse-driven call site: a click has no direction), always to
   * the start. */
  private snapOutOfChipSpan(before: { line: number; col: number }, toStart = false): void {
    const after = this.inner.getCursor();
    if (after.line !== before.line) return; // a vertical move onto a chip on another line: rare, accepted gap
    const match = this.findChip(after.line, (start, end) => after.col > start && after.col < end);
    if (!match) return;
    const target = toStart ? match.start : after.col >= before.col ? match.end : match.start;
    this.moveCursorToColumn(after.line, target);
  }

  // ── paste interception ──────────────────────────────────────────────────

  /** Buffers a bracketed-paste sequence ourselves (mirroring Editor's own, private, buffering) so
   * we can decide chip-or-not *before* the inner editor ever applies its own (different) fold. */
  private bufferPaste(data: string): void {
    if (data.includes("\x1b[200~")) {
      this.isInPaste = true;
      this.pasteBuffer = "";
      data = data.slice(data.indexOf("\x1b[200~") + 6);
    }
    this.pasteBuffer += data;
    const endIndex = this.pasteBuffer.indexOf("\x1b[201~");
    if (endIndex === -1) return;
    const content = this.pasteBuffer.slice(0, endIndex);
    const rest = this.pasteBuffer.slice(endIndex + 6);
    this.isInPaste = false;
    this.pasteBuffer = "";
    if (content.length > 0) this.handlePaste(content);
    if (rest.length > 0) this.handleInput(rest);
  }

  private handlePaste(pastedText: string): void {
    // Some terminals re-encode control bytes inside bracketed paste as CSI-u sequences; decode
    // them back (same fix as Editor's own handlePaste) so this doesn't leak "[106;5u" as text.
    const decoded = pastedText.replace(/\x1b\[(\d+);5u/g, (match: string, code: string) => {
      const cp = Number(code);
      if (cp >= 97 && cp <= 122) return String.fromCharCode(cp - 96);
      if (cp >= 65 && cp <= 90) return String.fromCharCode(cp - 64);
      return match;
    });
    const normalized = decoded.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\t/g, "    ");
    const filtered = [...normalized].filter((ch) => ch === "\n" || ch.charCodeAt(0) >= 32).join("");

    // "paste again while the just-pasted popup is shown" expands that chip instead of pasting a
    // second one; consumed either way so a third paste behaves normally.
    const cursor = this.inner.getCursor();
    const justPasted = this.lastPastedChip;
    this.lastPastedChip = undefined;
    if (justPasted && justPasted.line === cursor.line && justPasted.col === cursor.col) {
      // The caret sits right at the chip's end here (that's what "just pasted" means), which
      // chipAtCursor alone no longer treats as "on the chip" for text -- match inclusively instead. Can't reuse chipForPopup(): it reads
      // this.lastPastedChip, which was just cleared above (`justPasted` is the local copy).
      const match = this.findChip(cursor.line, (_start, end) => cursor.col === end);
      const chip = match && this.chipInfo(cursor.line, match);
      if (chip?.kind === "text") {
        this.expandTextChip(chip);
        return;
      }
    }

    if (this.tryPasteImagePath(filtered)) return;

    const decision = decidePasteChip(filtered);
    if (decision === undefined) {
      this.insertTextAtCursor(filtered);
      return;
    }
    const start = cursorOffset(this.inner.getText(), cursor);
    this.insertTextAtCursor(decision.label);
    this.attachContent(decision.label, filtered, start);
    const after = this.inner.getCursor();
    this.lastPastedChip = { line: after.line, col: after.col };
  }

  private tryPasteImagePath(filtered: string): boolean {
    if (filtered.includes("\n")) return false;
    const pasted = readPastedImageFile(filtered.trim(), this.getCwd());
    if (pasted.kind === "image") {
      this.insertImageChip(pasted.bytes, pasted.mimeType);
      return true;
    }
    if (pasted.kind === "unreadable" && this.onUnreadableImagePath) {
      this.onUnreadableImagePath(pasted.path, filtered, pasted.error);
      return true;
    }
    return false;
  }

  /** The last edit's sync() saw a new, contentless `label` at `start`; give it its content. */
  private attachContent(label: string, content: string, start: number): void {
    this.textContentCounter += 1;
    const id = this.textContentCounter;
    this.textContents.set(id, { label, content });
    const index = chipMatches(this.inner.getText(), TEXT_CHIP_REGEX_G).findIndex((match) => match.start === start);
    if (index === -1) throw new Error(`ChipEditor: label ${label} not found at offset ${start}`);
    this.synced.slots[index] = id;
  }

  /** Replaces a text chip's content with `content` (edited in the viewer), as one undo step. The
   * new content folds again when it is still long enough, else it goes in as plain text. False when
   * the draft no longer holds `chip` (it changed while the editor was open): nothing is changed. */
  replaceTextChip(chip: Extract<ChipInfo, { kind: "text" }>, content: string): boolean {
    const text = this.inner.getText();
    const index = chipMatches(text, TEXT_CHIP_REGEX_G).findIndex((match) => match.start === chip.offset && match.text === chip.label);
    if (index === -1 || this.textContent(this.synced.slots[index], chip.label) !== chip.content) return false;
    const decision = decidePasteChip(content);
    const before = text.slice(0, chip.offset);
    const after = text.slice(chip.offset + chip.label.length);
    // Two steps, so the old label always leaves (its slot with it) and the new one always arrives
    // contentless, even when both read the same (`[Pasted: 6 lines]` edited to 6 other lines): a
    // single setText of equal text would push no undo step and keep the old slot. Merged into one
    // undo step, like expanding a chip.
    const undoDepth = this.undoStack().length + 1;
    this.setText(before + after);
    this.setText(before + (decision?.label ?? content) + after);
    this.dropUndoSnapshotsAbove(undoDepth);
    if (decision !== undefined) this.attachContent(decision.label, content, chip.offset);
    return true;
  }

  // ── chip-aware keys ─────────────────────────────────────────────────────

  private interceptChipKey(data: string): boolean {
    if (!piTui.getKeybindings().matches(data, "tui.input.submit")) return false;
    const chip = this.chipAtCursor();
    if (chip?.kind !== "text") return false; // idle cursor, or on an image chip: Enter submits as usual
    this.expandTextChip(chip);
    return true;
  }

  /** Deletes what's left of a chip label that the edit from `before` to now only partly removed
   * (Backspace at its end, Delete at its start, Ctrl+W/Alt+D/Ctrl+U/Ctrl+K reaching into it), so a
   * partially covered chip is fully deleted. Only for a pure deletion with the caret at its start,
   * which is where every Pi delete leaves it.
   *
   * The half-deleted label must not leave autocomplete behind: after Backspace, `see [Image #1`
   * matches Pi's `#` trigger, and the 20 ms debounced request it schedules isn't cancelled by the
   * later keystrokes whose text no longer matches, so it fires on the final `see ` and opens path
   * completion there (dogfood D18). With no dropdown open, pending requests are dropped so the
   * result is what the user's key alone would give on the final text: Backspace/Delete
   * (`checksAutocomplete`) get Pi's own post-delete check from the last synthetic keystroke, the
   * word and line deletes get none, as in Pi. With a dropdown open, Pi's updateAutocomplete
   * already re-requests on the final text. */
  private removeChipFragments(before: { text: string; cursor: number }, checksAutocomplete: boolean): void {
    const { text, cursor } = this.synced;
    if (text.length >= before.text.length) return;
    const { prefix, suffix } = alignEdit(before.text, before.cursor, text, cursor);
    if (prefix + suffix !== text.length || cursor !== prefix) return;
    const deletedEnd = before.text.length - suffix;
    const chips = this.atomicChips(before.text);
    const cutAtStart = chips.find((chip) => chip.start < prefix && prefix < chip.end);
    const cutAtEnd = chips.find((chip) => chip.start < deletedEnd && deletedEnd < chip.end);
    const keys: string[] = [];
    if (cutAtStart) for (let i = cutAtStart.start; i < prefix; i += 1) keys.push(BACKSPACE);
    if (cutAtEnd) for (let i = deletedEnd; i < cutAtEnd.end; i += 1) keys.push(FORWARD_DELETE);
    const settle = keys.length > 0 && !this.inner.isShowingAutocomplete();
    // The user's own key already pushed the snapshot with the whole chip; the synthetic ones would
    // make Ctrl+- bring the label back one character at a time (dogfood D27).
    const undoDepth = this.undoStack().length;
    keys.forEach((key, i) => {
      if (settle && checksAutocomplete && i === keys.length - 1) this.cancelAutocompleteRequests();
      this.innerInput(key);
    });
    this.dropUndoSnapshotsAbove(undoDepth);
    if (settle && !checksAutocomplete) this.cancelAutocompleteRequests();
  }

  /** pi-tui's private `Editor.undoStack` (docs/pi-internals.md `editor-undo-stack`). Pi groups
   * undo steps only for typed words, and has no public way to make several keystrokes one step. */
  private undoStack(): { length: number; pop(): unknown } {
    const stack = (this.inner as unknown as { undoStack?: { length: number; pop(): unknown } }).undoStack;
    if (!stack || typeof stack.length !== "number" || typeof stack.pop !== "function") {
      throw new Error("ChipEditor: pi-tui's Editor no longer has a private `undoStack` {length, pop}; chip deletion depends on it (see src/tui/paste-chips.ts)");
    }
    return stack;
  }

  /** Makes everything pushed since the stack was `depth` deep part of the step below it. */
  private dropUndoSnapshotsAbove(depth: number): void {
    const stack = this.undoStack();
    while (stack.length > depth) stack.pop();
  }

  /** Pi's Editor has no public cancel; setAutocompleteProvider() starts with cancelAutocomplete()
   * (docs/pi-internals.md `editor-autocomplete-cancel`). */
  private cancelAutocompleteRequests(): void {
    if (this.autocompleteProvider) this.inner.setAutocompleteProvider(this.autocompleteProvider);
  }

  private expandTextChip(chip: Extract<ChipInfo, { kind: "text" }>): void {
    const cursor = this.inner.getCursor();
    this.moveCursorToColumn(cursor.line, chip.end);
    // One undo step, like a paste: keep only the first Backspace's snapshot (the chip still whole).
    const undoDepth = this.undoStack().length + 1;
    for (let i = chip.start; i < chip.end; i += 1) this.innerInput(BACKSPACE);
    this.insertTextAtCursor(chip.content);
    this.dropUndoSnapshotsAbove(undoDepth);
    this.lastPastedChip = undefined;
  }

  /** Steps the caret to `col` on the current line via synthetic arrow keys -- the only way to
   * reposition it without `setText()`'s side effect of jumping to the end of the whole buffer. */
  private moveCursorToColumn(line: number, col: number): void {
    const current = this.inner.getCursor();
    if (current.line !== line) return;
    const key = col > current.col ? RIGHT_ARROW : LEFT_ARROW;
    for (let i = 0; i < Math.abs(col - current.col); i += 1) this.innerInput(key);
  }

  // ── chip registry ───────────────────────────────────────────────────────

  /** Every call into the inner editor goes through these two, so `slots` is correct between any
   * two of Pi's undo snapshots, including between the synthetic keystrokes of one chip deletion. */
  private innerInput(data: string, change: "edit" | "replace" = "edit"): void {
    this.inner.handleInput(data);
    this.sync(change);
  }

  private innerMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const result = this.inner.handleMouse(event);
    this.sync();
    return result;
  }

  private editorState(): EditorStateWithChips {
    const state = (this.inner as unknown as { state?: EditorStateWithChips }).state;
    if (!state || !Array.isArray(state.lines) || typeof state.cursorLine !== "number" || typeof state.cursorCol !== "number") {
      throw new Error("ChipEditor: pi-tui's Editor no longer has a private `state` {lines, cursorLine, cursorCol}; the chip registry depends on it (see src/tui/paste-chips.ts)");
    }
    return state;
  }

  /** Brings `slots` up to date with the editor's text; see the module comment. `change` says
   * whether a text change (other than Pi restoring an earlier state) was an edit of the draft or
   * a replacement of it by unrelated text. */
  private sync(change: "edit" | "replace" = "edit"): void {
    const state = this.editorState();
    const text = this.inner.getText();
    const cursor = cursorOffset(text, this.inner.getCursor());
    const stored = state.pacoTextChips;
    let slots: TextChipSlot[];
    if (stored !== undefined && stored !== this.synced.slots) {
      slots = this.restoredSlots(text, stored) ?? this.carryOver(text, cursor);
    } else if (text === this.synced.text) {
      slots = this.synced.slots;
    } else if (change === "replace") {
      slots = chipMatches(text, TEXT_CHIP_REGEX_G).map(() => null);
    } else {
      slots = this.carryOver(text, cursor);
    }
    state.pacoTextChips = slots;
    this.synced = { text, cursor, slots };
  }

  /** Slots Pi put back with an earlier state (undo, leaving history). Checked chip by chip; only
   * a count mismatch, which Pi's exact restore can't produce, falls back to `carryOver`. */
  private restoredSlots(text: string, stored: TextChipSlot[]): TextChipSlot[] | undefined {
    const labels = chipMatches(text, TEXT_CHIP_REGEX_G);
    if (labels.length !== stored.length) return undefined;
    return stored.map((id, index) => (id !== null && this.textContents.get(id)?.label === labels[index]?.text ? id : null));
  }

  /** Slots for `text` after an ordinary edit from `this.synced.text`: a label wholly in the
   * unchanged prefix or suffix keeps its slot; any other label in `text` has no content. */
  private carryOver(text: string, cursor: number): TextChipSlot[] {
    const before = this.synced;
    const { prefix, suffix } = alignEdit(before.text, before.cursor, text, cursor);
    const shift = text.length - before.text.length;
    const kept = new Map<number, { label: string; slot: TextChipSlot }>();
    chipMatches(before.text, TEXT_CHIP_REGEX_G).forEach((match, index) => {
      const slot = before.slots[index] ?? null;
      if (match.end <= prefix) kept.set(match.start, { label: match.text, slot });
      else if (match.start >= before.text.length - suffix) kept.set(match.start + shift, { label: match.text, slot });
    });
    return chipMatches(text, TEXT_CHIP_REGEX_G).map((match) => {
      const survivor = kept.get(match.start);
      return survivor?.label === match.text ? survivor.slot : null;
    });
  }

  // ── chip lookup ─────────────────────────────────────────────────────────

  /** Matches against `line`'s own text only; `contains` is fed `(start, end)` columns within that
   * line, matching `inner.getCursor().col`/`moveCursorToColumn`'s coordinate space. */
  private findChip(line: number, contains: (start: number, end: number) => boolean): ChipMatch | undefined {
    const text = this.inner.getText().split("\n")[line] ?? "";
    return this.atomicChips(text).find((match) => contains(match.start, match.end));
  }

  /** The chip labels in `text` that act as one unit: every text chip, and image labels that have
   * data. A label without an image is plain text: the caret can enter it and a delete cuts it. */
  private atomicChips(text: string): ChipMatch[] {
    return chipMatches(text, CHIP_REGEX_G).filter((match) => {
      const imageId = IMAGE_CHIP_SINGLE.exec(match.text)?.[1];
      return imageId === undefined || this.imageChips.has(Number(imageId));
    });
  }

  private chipInfo(line: number, match: ChipMatch): ChipInfo | undefined {
    const imageId = IMAGE_CHIP_SINGLE.exec(match.text)?.[1];
    if (imageId !== undefined) {
      const image = this.imageChips.get(Number(imageId));
      if (!image) return undefined;
      return { kind: "image", label: match.text, start: match.start, end: match.end, justPasted: false, image };
    }
    const offset = cursorOffset(this.inner.getText(), { line, col: match.start });
    const index = chipMatches(this.inner.getText().slice(0, offset), TEXT_CHIP_REGEX_G).length;
    const content = this.textContent(this.synced.slots[index], match.text) ?? match.text;
    const justPasted = this.lastPastedChip?.line === line && this.lastPastedChip.col === match.end;
    return { kind: "text", label: match.text, start: match.start, end: match.end, justPasted, content, offset };
  }

  /** The content pasted under `label`, or undefined for a contentless slot. Checking the label
   * again here is a last safety net: a slot never resolves to content pasted under another label. */
  private textContent(slot: TextChipSlot | undefined, label: string): string | undefined {
    const entry = slot === null || slot === undefined ? undefined : this.textContents.get(slot);
    return entry?.label === label ? entry.content : undefined;
  }

  /** The text to send and its images: one per distinct label with data, in the order the labels
   * first appear, however often the text names it ("[Image #1] … the corner of [Image #1]"). */
  private resolveForSubmit(rawText: string, slots: TextChipSlot[]): { text: string; images: ImageContent[] } {
    const images: ImageContent[] = [];
    const attached = new Set<number>();
    let textIndex = 0;
    const text = rawText.replace(CHIP_REGEX_G, (match: string, imageId: string | undefined) => {
      if (imageId !== undefined) {
        const id = Number(imageId);
        const meta = this.imageChips.get(id);
        if (!meta || attached.has(id)) return match;
        const image: ImageContent = { type: "image", data: meta.base64, mimeType: meta.mimeType };
        sentLabels.set(image, id);
        attached.add(id);
        images.push(image);
        return match;
      }
      const content = this.textContent(slots[textIndex], match);
      textIndex += 1;
      return content ?? match;
    });
    return { text, images };
  }

  /** Called from inside Pi's submitValue, before `innerInput` gets to sync(): `this.synced.slots`
   * still describes the text being sent (Pi only trims it, which never removes a label). */
  private deliverSubmit(rawText: string): void {
    const { text, images } = this.resolveForSubmit(rawText, this.synced.slots);
    this.resetChips();
    this.onSubmitImages?.(text, images);
  }

  /** Submit starts a new draft, and Pi clears its undo stack, so nothing can bring these back. */
  private resetChips(): void {
    this.textContents.clear();
    this.imageChips.clear();
    this.synced = { text: "", cursor: 0, slots: [] };
    this.lastPastedChip = undefined;
  }
}
