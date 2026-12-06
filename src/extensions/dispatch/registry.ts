// The unified `bg_*` / `job_*` / `tm_*` registry: `task_status`, `task_wait` and `task_cancel`
// route by id prefix (or task name) to whichever provider owns the item.
import { randomBytes } from "node:crypto";

import type { DispatchItemKind, DispatchItemProvider, DispatchItemSummary } from "./types.js";

/** `bg_1a2b3c4d`: short enough to copy back, random enough to stay unique for a process. */
export function newItemId(kind: DispatchItemKind): string {
  return `${kind}_${randomBytes(4).toString("hex")}`;
}

/** Exact id, or a unique prefix of at least `kind_` + 4 characters; ambiguity is an error. */
export function resolvePrefix(ids: Iterable<string>, ref: string): string | undefined {
  const all = [...ids];
  if (all.includes(ref)) return ref;
  const underscore = ref.indexOf("_");
  if (underscore < 0 || ref.length - underscore - 1 < 4) return undefined;
  const matches = all.filter((id) => id.startsWith(ref));
  if (matches.length > 1) throw new Error(`ambiguous id ${ref}; matches ${matches.join(", ")}`);
  return matches[0];
}

export class DispatchRegistry {
  private readonly providers: DispatchItemProvider[] = [];

  register(provider: DispatchItemProvider): void {
    if (!this.providers.includes(provider)) this.providers.push(provider);
  }

  resolve(ref: string): { provider: DispatchItemProvider; id: string } {
    const trimmed = ref.trim();
    for (const provider of this.providers) {
      const id = provider.resolve(trimmed);
      if (id !== undefined) return { provider, id };
    }
    throw new Error(`unknown dispatch item ${JSON.stringify(ref)}; use task_status({}) to list bg_*, job_* (or task names) and tm_* items`);
  }

  list(): DispatchItemSummary[] {
    return this.providers.flatMap((provider) => provider.list());
  }

  /** Items belonging to `sessionId` (or items with no recorded owner when `sessionId` is undefined).
   * Prevents cross-session leakage across `/reload` and session switches. */
  listForSession(sessionId: string | undefined): DispatchItemSummary[] {
    return this.list().filter((item) => item.sessionId === sessionId);
  }

  /** `In flight: 2 bg_*, 1 job_*` -- the one line a post-compaction wake starts with. */
  activeSummary(sessionId?: string | undefined, scoped = false): string | undefined {
    const items = scoped ? this.listForSession(sessionId) : this.list();
    const counts = new Map<DispatchItemKind, string[]>();
    for (const item of items) {
      if (!item.active) continue;
      counts.set(item.kind, [...(counts.get(item.kind) ?? []), item.name ?? item.id]);
    }
    if (counts.size === 0) return undefined;
    const parts = [...counts].map(([kind, ids]) => `${ids.length} ${kind}_* (${ids.slice(0, 6).join(", ")}${ids.length > 6 ? ", ..." : ""})`);
    return `[dispatch] In flight after compaction: ${parts.join("; ")}. task_status({}) lists them.`;
  }

  /** Compact structured snapshot of this session's active items for immediate post-compaction recall.
   * Prioritizes active subagent jobs and finite bg commands ahead of timers/daemons. */
  inFlightSnapshot(sessionId: string | undefined, now = Date.now()): string | undefined {
    const priority = (item: DispatchItemSummary): number => (
      item.kind === "job" ? 0 : item.kind === "bg" && item.finite ? 1 : item.kind === "bg" ? 2 : 3
    );
    const active = this.listForSession(sessionId)
      .filter((item) => item.active)
      .sort((a, b) => priority(a) - priority(b) || a.startedAt - b.startedAt);
    if (active.length === 0) return undefined;
    const lines = active.slice(0, 12).map((item) => {
      const handle = item.name !== undefined ? `${item.id} (@${item.name})` : item.id;
      const elapsedSec = Math.max(0, Math.round((now - item.startedAt) / 1000));
      return `- ${handle} [${item.status}, ${elapsedSec}s]: ${item.label}`;
    });
    const extra = active.length > 12 ? `\n- ... and ${active.length - 12} more` : "";
    const scope = sessionId === undefined ? "" : ` (session ${sessionId})`;
    return `[dispatch] Active background items preserved across compaction${scope}:\n${lines.join("\n")}${extra}\nUse task_status({}) in this session to inspect full details or task_cancel({ id }) to stop any stuck item.`;
  }
}
