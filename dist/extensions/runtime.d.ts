import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import type { ResolvedAssembly } from "../assembly.js";
import { type PacoRuntimeIdentity } from "../runtime-identity.js";
export interface UpdateCheckOptions {
    pacoHome: string;
    currentVersion: string;
    disabled: boolean;
}
export interface PacoRuntimeExtensions {
    /** Identity, Skill roots, `/paco`, startup page; first in the inline list. */
    runtime: InlineExtension;
    /** Appends Rules and the runtime contract in before_agent_start; must be last in the inline list. */
    systemPrompt: InlineExtension;
}
export interface PacoRuntimeExtensionOptions {
    updateCheck?: UpdateCheckOptions | undefined;
    verbose?: boolean | undefined;
    role?: "root" | "subagent" | undefined;
}
export declare function createPacoRuntimeExtensions(initialIdentity: PacoRuntimeIdentity, initialAssembly: ResolvedAssembly, resolveAssembly?: () => ResolvedAssembly, options?: PacoRuntimeExtensionOptions): PacoRuntimeExtensions;
//# sourceMappingURL=runtime.d.ts.map