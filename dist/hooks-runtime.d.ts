import { type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HookEventName, ResolvedHook } from "./hooks-config.js";
import type { AgentDefinition } from "./extensions/dispatch/agents.js";
import type { HookDecision } from "./hook-events.js";
export type HookPayload = Record<string, unknown> & {
    type: HookEventName;
    cwd: string;
};
export interface HooksRuntimeOptions {
    hooks: readonly ResolvedHook[];
    agentDir: string;
    pacoHome: string;
    agents: readonly AgentDefinition[];
    workerPath: string;
    capsuleRoot: string;
    artifactRoot?: string;
    sessionRoot?: string;
    projectTrusted: boolean;
    /** The parent's trusted project root (`paco:hooks` passes the parent of `.paco/agents`). A child
     * whose cwd lies in another project resolves untrusted instead of re-reading `trust.json`. */
    projectRoot?: string | undefined;
}
export declare class HooksRuntime {
    private readonly hooks;
    private readonly agentDir;
    private readonly taskRuntime;
    private readonly activeControllers;
    private readonly sessionController;
    private modelRuntimePromise;
    private closed;
    constructor(options: HooksRuntimeOptions);
    abortActive(): void;
    close(): Promise<void>;
    run(payload: HookPayload, context: ExtensionContext, options?: {
        ignoreSessionAbort?: boolean;
    }): Promise<HookDecision>;
    private getModelRuntime;
    private runHandler;
    private executeHandler;
    private executeCommand;
    private executeHttp;
    private executePrompt;
    private executeAgent;
}
//# sourceMappingURL=hooks-runtime.d.ts.map