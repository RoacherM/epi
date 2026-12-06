// grok-style renderers for Pi's built-in tools. Pi's own are not exported.
import { mutatingRenderers } from "./mutating.js";
import { readOnlyRenderers } from "./read-only.js";
import type { ToolRenderers } from "./types.js";

export const builtInToolRenderers: Record<string, ToolRenderers> = { ...readOnlyRenderers, ...mutatingRenderers };
