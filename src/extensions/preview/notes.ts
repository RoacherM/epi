// Version-bound review annotations: a note records which side of the
// comparison it is on, the content hashes of both sides at the time, and the quoted text, so a
// later refresh can tell whether the line it was written on is still the same code. A note whose
// anchor cannot be relocated is marked stale instead of being silently pinned to another line.
import { displayLines } from "./diff.js";
import type { ReviewFile, ReviewSourceKind } from "./source.js";

export type NoteState = "draft" | "stale" | "delivered";

export interface ReviewNote {
  id: string;
  sessionId: string;
  /** The branch identity the note was written against (leaf id at the time). */
  branchAnchor: string;
  source: ReviewSourceKind;
  path: string;
  oldPath?: string;
  side: "old" | "new";
  startLine: number;
  endLine: number;
  /** The exact text quoted on the selected side. */
  quote: string;
  text: string;
  oldHash: string;
  newHash: string;
  state: NoteState;
  createdAt: number;
}

export interface NewNote {
  sessionId: string;
  branchAnchor: string;
  source: ReviewSourceKind;
  path: string;
  oldPath?: string;
  side: "old" | "new";
  startLine: number;
  endLine: number;
  quote: string;
  text: string;
  file: ReviewFile;
}

let counter = 0;

/** Custom session entry type for a persisted review note. */
export const REVIEW_NOTE_ENTRY = "paco.review.note.v1";

/** The same entry as written by Epi (Paco's name up to 0.2.10, decision NM4). A session carried over
 * from Epi (docs/guide/install.md) keeps its notes, so they are read too; new notes are always
 * written as REVIEW_NOTE_ENTRY. */
const LEGACY_REVIEW_NOTE_ENTRY = "epi.review.note.v1";

/** Whether a custom session entry of this type holds a review note. */
export function isReviewNoteEntryType(customType: string): boolean {
  return customType === REVIEW_NOTE_ENTRY || customType === LEGACY_REVIEW_NOTE_ENTRY;
}

/** Structural check for a note read back from a session entry; unknown shapes are ignored. */
export function isReviewNote(value: unknown): value is ReviewNote {
  if (typeof value !== "object" || value === null) return false;
  const note = value as Record<string, unknown>;
  return typeof note["id"] === "string"
    && typeof note["path"] === "string"
    && typeof note["text"] === "string"
    && (note["side"] === "old" || note["side"] === "new")
    && typeof note["startLine"] === "number"
    && typeof note["endLine"] === "number"
    && typeof note["oldHash"] === "string"
    && typeof note["newHash"] === "string";
}

export class ReviewNoteStore {
  private readonly notes: ReviewNote[] = [];

  /** Put back a note read from a session entry; later entries with the same id update earlier state. */
  restore(note: ReviewNote): void {
    const index = this.notes.findIndex((candidate) => candidate.id === note.id);
    if (index >= 0) this.notes[index] = { ...note };
    else this.notes.push({ ...note });
  }

  all(): readonly ReviewNote[] {
    return this.notes;
  }

  forPath(source: ReviewSourceKind, path: string): ReviewNote[] {
    return this.notes.filter((note) => note.source === source && (note.path === path || note.oldPath === path));
  }

  count(source?: ReviewSourceKind): number {
    return source === undefined ? this.notes.length : this.notes.filter((note) => note.source === source).length;
  }

  staleCount(source?: ReviewSourceKind): number {
    return this.notes.filter((note) => note.state === "stale" && (source === undefined || note.source === source)).length;
  }

  add(input: NewNote): ReviewNote {
    counter += 1;
    const note: ReviewNote = {
      id: `note-${Date.now().toString(36)}-${counter}`,
      sessionId: input.sessionId,
      branchAnchor: input.branchAnchor,
      source: input.source,
      path: input.path,
      ...(input.oldPath === undefined ? {} : { oldPath: input.oldPath }),
      side: input.side,
      startLine: input.startLine,
      endLine: input.endLine,
      quote: input.quote,
      text: input.text,
      oldHash: input.file.oldHash,
      newHash: input.file.newHash,
      state: "draft",
      createdAt: Date.now(),
    };
    this.notes.push(note);
    return note;
  }

  remove(id: string): boolean {
    const index = this.notes.findIndex((note) => note.id === id);
    if (index < 0) return false;
    this.notes.splice(index, 1);
    return true;
  }

  markDelivered(source?: ReviewSourceKind): ReviewNote[] {
    const updated: ReviewNote[] = [];
    for (const note of this.notes) {
      if (source !== undefined && note.source !== source) continue;
      if (note.state !== "stale" && note.state !== "delivered") {
        note.state = "delivered";
        updated.push(note);
      }
    }
    return updated;
  }

  /** Re-check notes for the loaded source against a fresh load. Notes belonging to other sources
   * (or already delivered) are left untouched (F32). A note relocates only when its quote appears
   * exactly once on the recorded side now; otherwise it is stale. */
  recheck(files: readonly ReviewFile[], source?: ReviewSourceKind): { kept: number; stale: number } {
    let kept = 0;
    let stale = 0;
    const loadedSources = source !== undefined
      ? new Set<ReviewSourceKind>([source])
      : files.length > 0
        ? new Set(files.map((file) => file.source))
        : undefined;
    for (const note of this.notes) {
      if (note.state === "delivered") continue;
      if (loadedSources !== undefined && !loadedSources.has(note.source)) continue;
      const file = files.find((candidate) => candidate.source === note.source && candidate.path === note.path)
        ?? files.find((candidate) => candidate.source === note.source && note.oldPath !== undefined && candidate.path === note.oldPath);
      if (file === undefined) {
        note.state = "stale";
        stale += 1;
        continue;
      }
      // The stored range must match the quote's own line count, or the anchor cannot be trusted
      // even while the version is unchanged.
      if (note.quote.split("\n").length !== note.endLine - note.startLine + 1) {
        note.state = "stale";
        stale += 1;
        continue;
      }
      // Same version on both sides: the note is safe as it stands.
      if (file.oldHash === note.oldHash && file.newHash === note.newHash) {
        if (note.state === "stale") note.state = "draft";
        kept += 1;
        continue;
      }
      const relocated = relocate(note, file);
      if (relocated === undefined) {
        note.state = "stale";
        stale += 1;
      } else {
        note.startLine = relocated.startLine;
        note.endLine = relocated.endLine;
        note.oldHash = file.oldHash;
        note.newHash = file.newHash;
        note.state = "draft";
        kept += 1;
      }
    }
    return { kept, stale };
  }

  /** The notes as a draft to put in the composer. Delivered notes are excluded (F32). */
  toDraft(source: ReviewSourceKind): string {
    const notes = this.notes.filter((note) => note.source === source && note.state !== "delivered");
    if (notes.length === 0) return "";
    const lines = [`Review notes (${notes.length}) — source: ${source}`];
    for (const note of notes) {
      const where = `${note.path}:${note.startLine}${note.endLine > note.startLine ? `-${note.endLine}` : ""} (${note.side})`;
      lines.push(`- ${where}${note.state === "stale" ? " [STALE: the code changed since this note]" : ""}`);
      if (note.quote !== "") lines.push(`  > ${note.quote.replace(/\n/g, " ")}`);
      lines.push(`  ${note.text}`);
    }
    return lines.join("\n");
  }
}

function relocate(note: ReviewNote, file: ReviewFile): { startLine: number; endLine: number } | undefined {
  const text = note.side === "old" ? file.oldText : file.newText;
  if (text === undefined || note.quote === "") return undefined;
  // Both sides are compared as drawn (tabs and line endings normalised), because the quote came
  // from the rendered diff row, not from the raw bytes.
  const lines = displayLines(text);
  // Match the whole quote as a block, so a multi-line note is never split across occurrences.
  const quoteLines = displayLines(note.quote);
  const matches: number[] = [];
  for (let index = 0; index + quoteLines.length <= lines.length; index += 1) {
    let equal = true;
    for (let offset = 0; offset < quoteLines.length; offset += 1) {
      if (lines[index + offset] !== quoteLines[offset]) {
        equal = false;
        break;
      }
    }
    if (equal) matches.push(index + 1);
  }
  if (matches.length !== 1) return undefined;
  const start = matches[0]!;
  // The quote's own line count is the range: a note whose stored range disagrees is not trusted.
  if (quoteLines.length !== note.endLine - note.startLine + 1) return undefined;
  return { startLine: start, endLine: start + quoteLines.length - 1 };
}
