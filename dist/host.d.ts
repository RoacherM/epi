import { type ResolvedAssembly } from "./assembly.js";
import { type PacoArgs } from "./args.js";
import { type PacoRuntimeIdentity } from "./runtime-identity.js";
import type { ResolvedResource } from "./manifest.js";
import { PACO_VERSION } from "./version.js";
export { PACO_VERSION };
export declare const BASE_PI_RESOURCE_ARGS: readonly ["--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--system-prompt", "", "--append-system-prompt", "", "--no-approve"];
export interface PiArgumentResources {
    externalExtensions: readonly ResolvedResource[];
}
export declare function buildPiArgs(resources: PiArgumentResources, passthrough: readonly string[]): string[];
export interface PreparedPacoRun {
    args: PacoArgs;
    pacoHome: string;
    agentDir: string;
    assembly: ResolvedAssembly;
    runtimeIdentity: PacoRuntimeIdentity;
    resolveAssembly: () => ResolvedAssembly;
    piArgs: string[];
}
export declare function preparePacoRun(argv: readonly string[], environment?: NodeJS.ProcessEnv, cwd?: string): PreparedPacoRun;
export declare function runPaco(argv: readonly string[]): Promise<void>;
//# sourceMappingURL=host.d.ts.map