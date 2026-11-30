import type { ResolvedAssembly } from "./assembly.js";
import type { DiscoveredSkillProvenance, ResolvedDisabledExtension, ResolvedInlineExtension, ResolvedResource } from "./manifest.js";
export interface PacoRuntimeResource {
    kind: ResolvedResource["kind"];
    value: string;
    source: ResolvedResource["source"];
    declaredIn: string;
    /** Set only for an auto-discovered skill root; absent for anything declared in a Manifest. */
    discovered?: DiscoveredSkillProvenance;
}
export interface PacoRuntimeExtension {
    name: string;
    source: ResolvedInlineExtension["source"];
    /** Absent for a built-in that is on by default (`source: "default"`). */
    declaredIn?: string;
}
export interface PacoRuntimeDisabledExtension {
    name: string;
    source: ResolvedDisabledExtension["source"];
    declaredIn: string;
}
export interface PacoLoadedSkill {
    name: string;
    description: string;
    filePath: string;
    modelInvocable: boolean;
}
export interface PacoRuntimeIdentity {
    runtime: {
        name: "Paco";
        version: string;
    };
    paths: {
        pacoHome: string;
        /** `<pacoHome>/state`: auth, settings, sessions and model catalog (src/paths.ts). */
        stateDir: string;
    };
    manifests: {
        global: {
            path: string;
            loaded: boolean;
        };
        project: {
            discovery: ResolvedAssembly["projectDiscovery"];
            path: string | null;
            trusted: boolean | null;
            loaded: boolean;
        };
    };
    resourcePolicy: {
        discovery: "manifest-and-fixed-skill-roots";
        relativePaths: "declaring-manifest-directory";
        /** The only three directories skills are auto-discovered from beyond the Manifest
         * (docs/decisions.md S1); entries actually loaded from them are tagged `discovered` in
         * `skillRoots` below. Never a project's .agents/skills, and never a root inside or containing
         * the state dir (`<pacoHome>/state`: auth, sessions, model catalog, settings). */
        fixedSkillRoots: readonly [string, string, string];
    };
    declaredResources: {
        rules: PacoRuntimeResource[];
        skillRoots: PacoRuntimeResource[];
        inlineExtensions: PacoRuntimeExtension[];
        externalExtensions: PacoRuntimeResource[];
        /** Built-ins turned off by a Manifest's `"disable"`; omitted when none are, so a run that
         * disables nothing shows the model the same inventory as before the field existed. */
        disabledExtensions?: PacoRuntimeDisabledExtension[];
    };
}
interface LoadedSkillLike {
    name: string;
    description: string;
    filePath: string;
    disableModelInvocation: boolean;
}
export declare function createPacoRuntimeIdentity(options: {
    pacoVersion: string;
    pacoHome: string;
    assembly: ResolvedAssembly;
}): PacoRuntimeIdentity;
export declare function normalizeLoadedSkills(skills: readonly LoadedSkillLike[] | undefined): PacoLoadedSkill[];
export declare function createPacoRuntimeReport(identity: PacoRuntimeIdentity, loadedSkills: readonly PacoLoadedSkill[]): PacoRuntimeIdentity & {
    loadedSkills: PacoLoadedSkill[];
};
export type PacoPromptAudience = "interactive-root" | "headless-root" | "subagent";
export declare function renderPacoRuntimePrompt(identity: PacoRuntimeIdentity, loadedSkills: readonly PacoLoadedSkill[], audience?: PacoPromptAudience): string;
export {};
//# sourceMappingURL=runtime-identity.d.ts.map