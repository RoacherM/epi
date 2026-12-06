export declare const PACO_REPO = "RoacherM/paco";
export interface UpdateCache {
    checkedAt: string;
    latestVersion?: string;
    error?: string;
}
type FetchLike = (url: string, init: {
    signal: AbortSignal;
    headers: Record<string, string>;
}) => Promise<{
    ok: boolean;
    status: number;
    json(): Promise<unknown>;
    text(): Promise<string>;
}>;
export declare function isNewerVersion(candidate: string, current: string): boolean;
export declare function readUpdateCache(pacoHome: string): UpdateCache | undefined;
/** Checks at most once per day; a failed check is recorded in the cache instead of thrown. */
export declare function refreshUpdateCache(options: {
    pacoHome: string;
    now?: Date;
    fetchImpl?: FetchLike;
}): Promise<UpdateCache>;
/** Update checks never run for reproducible or offline runs. `environment` is the process
 * environment after src/pi-env.ts, where PI_OFFLINE can only come from PACO_OFFLINE. `--offline`
 * after a bare `--` is a message, not the flag (Pi's own parseArgs, cli/args.js, stops interpreting
 * flags at `--`; bug 9's passthroughHasFlag respects that same boundary). */
export declare function updateCheckDisabled(environment: NodeJS.ProcessEnv, piArguments: readonly string[]): boolean;
export declare function updateNotice(cache: UpdateCache | undefined, currentVersion: string): string | undefined;
/** Builds the env handed to `install.sh` during `paco update`: forwards the active launcher's
 * install location and Bun runtime (`PACO_LAUNCHER_*`) unless the caller explicitly overrode
 * `PACO_BIN_DIR` / `PACO_INSTALL_DIR` / `PACO_BUN`. */
export declare function resolveUpdateInstallerEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
/** `paco update`: runs the installer of the latest release, which verifies the package checksum. */
export declare function runPacoUpdate(options: {
    currentVersion: string;
    fetchImpl?: FetchLike;
    runInstaller?: (scriptPath: string) => number;
    write?: (text: string) => void;
}): Promise<number>;
export type UpdateTarget = "self" | "extensions" | "models" | "all";
export interface UpdateCommandArgs {
    target: UpdateTarget;
    source?: string;
}
/** Mirrors Pi's `printPackageCommandHelp("update")` (dist/package-manager-cli.js), in Paco's own
 * words: `--extensions`/`<source>` clears the Manifest's extension package cache instead of
 * updating settings.json entries, and there's no `--force` (Paco's own update always re-verifies
 * the installer's checksum; see docs/cli-design.md §3). */
export declare function renderUpdateHelp(): string;
/** `paco update [--self|--extensions|--models|--all] [<source>]` (docs/cli-design.md §3). A bare
 * `<source>` with no flag is the same as `--extensions <source>`: it does not scope the clear to
 * that one extension (there is no per-source cache to target -- see clearExtensionPackageCache's
 * doc comment), it just gets echoed in the printed message. */
export declare function parseUpdateArgs(rawArgv: readonly string[]): UpdateCommandArgs;
/**
 * Paco never persists npm:/git: extension sources into Pi's own settings.json (that would create a
 * second, project-`.pi/`-writing source of truth alongside the Manifest -- see the report). Instead
 * every manifest-declared external extension is fed to Pi as a one-off `--extension` CLI argument
 * (host.ts's buildPiArgs), which Pi's resource loader always resolves with "temporary" scope, cached
 * under `<agentDir>/tmp/extensions` (Pi's `getExtensionTempFolder`, not exported but a fixed,
 * one-line path convention). Git sources there already re-pull on every run; npm sources, once
 * cached, do not re-check for a newer published version on their own. `paco update --extensions`
 * clears that whole cache so every manifest-declared source (npm and git alike) is fetched fresh --
 * at the latest matching version -- the next time `paco` runs.
 */
export declare function clearExtensionPackageCache(agentDir: string): boolean;
/** `paco update` dispatcher: `--self`/bare (the pre-existing behaviour) updates Paco's own pinned
 * release; `--extensions`/`<source>` clears the extension package cache; `--models` refreshes the
 * model catalog; `--all` does all three. Returns the process exit code. */
export declare function runPacoUpdateCommand(argv: readonly string[], options: {
    currentVersion: string;
    agentDir: string;
    fetchImpl?: FetchLike;
    runInstaller?: (scriptPath: string) => number;
    write?: (text: string) => void;
}): Promise<number>;
export {};
//# sourceMappingURL=update.d.ts.map