export interface PacoPaths {
    pacoHome: string;
    agentDir: string;
    globalManifest: string;
}
/** The one home-directory resolution Paco uses everywhere it needs `~` (this file's own `~/.paco`
 * default and skill-discovery.ts's fixed `~/.agents/skills` root): `environment.HOME` when set,
 * otherwise the real `os.homedir()`. A test that injects a fake HOME (never the real user's) then
 * gets a consistent `~/.paco` default and `~/.agents/skills` root, not one real and one fake. In
 * production `environment` is `process.env`, where this is identical to calling `homedir()`
 * directly (it already reads `process.env.HOME` on POSIX). */
export declare function resolveHomeDir(environment: NodeJS.ProcessEnv): string;
/** Where Paco keeps its runtime state under `pacoHome`: auth, settings, model catalog, sessions,
 * project trust, keybindings and MCP credentials/log. The SDK reads it as its agent directory
 * (src/pi-env.ts points the SDK at it); nothing else lives there. */
export declare function pacoStateDir(pacoHome: string): string;
export declare function resolvePacoPaths(environment?: NodeJS.ProcessEnv): PacoPaths;
//# sourceMappingURL=paths.d.ts.map