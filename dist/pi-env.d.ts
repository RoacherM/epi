/**
 * Pi's own `PI_*` environment variables, isolated from the user's Pi environment (dogfood D63,
 * docs/cli-design.md §2.1). A value a user set for their Pi install must never change paco (no shared
 * config, docs/dev-workflow.md §5): every `PI_*` name Pi reads is cleared at startup, and the
 * user-facing ones are re-set from Paco's own `PACO_*` name.
 *
 * The table covers every `PI_*` name Pi's runtime code mentions; test/pi-internals.test.mjs
 * (`pi-env-reads`) fails when a Pi upgrade adds or drops one, so a new knob gets classified here
 * instead of leaking through.
 */
export type PiEnvRule = 
/** User-facing knob: Pi's variable is set from Paco's own name, same value and semantics. */
{
    kind: "bridged";
    paco: string;
}
/** Paco sets the variable itself later (agent dir, version-check opt-out). */
 | {
    kind: "paco-owned";
}
/** Not reachable in paco, or a Pi debug switch: only cleared, no Paco name. */
 | {
    kind: "cleared";
};
export declare const PI_ENV_RULES: Readonly<Record<string, PiEnvRule>>;
/**
 * The built-in dispatch extension's own `PI_DISPATCH_*` settings (src/extensions/dispatch/types.ts,
 * runtime.ts), isolated the same way at paco's entry (issue #18): a value left in the user's shell
 * must not change which tools the model gets (`PI_DISPATCH_DEPTH` removes `task`,
 * `PI_DISPATCH_INBOX` adds `outbox`) or which extensions a worker loads. Dispatch's process
 * bookkeeping (pgid ledgers, cookie, chained BASH_ENV: src/extensions/dispatch/reaper.ts) is a
 * parent-to-child protocol, not configuration, and passes through so a parent still reaps a nested
 * paco's children. `PI_DISPATCH_DEPTH` is part of that protocol when it comes with the cookie every
 * worker's environment carries (worker-host.ts `prepareExecutionGuard`): a `paco` started inside a
 * worker, Paco's or a standalone dispatch one, keeps it and still cannot delegate
 * (docs/dispatch-design.md §2.2). Without a cookie it is a leftover and is cleared.
 */
export declare const DISPATCH_ENV_RULES: Readonly<Record<string, PiEnvRule>>;
/**
 * `PI_*` names that appear in Pi's code but are not inputs Pi reads: Pi writes them for child
 * processes, or the name is not an environment variable at all. Listed so the pin test can tell
 * them apart from an unclassified read.
 */
export declare const PI_ENV_NOT_READ: readonly string[];
/**
 * Clears every `PI_*` variable in PI_ENV_RULES, then copies each bridged `PACO_*` variable that is
 * set (even to "") onto Pi's name, so Pi applies its own semantics to Paco's value. Must run before
 * any Pi module is evaluated: some read their variable at import time (`PI_PACKAGE_DIR` in
 * config.js, `PI_TIMING` in timings.js, `PI_OAUTH_CALLBACK_HOST` in two OAuth flows). Child
 * processes spawned with `process.env` (task workers, hooks, tools) inherit the result.
 *
 * `PI_CODING_AGENT_DIR` is set to Paco's own agent dir here too, not only later before each run:
 * Pi's utils/tools-manager.js fixes its managed fd/rg directory (`getBinDir()`) at import time, so
 * without this it would be `~/.pi/agent/bin`. An invalid PACO_HOME leaves it unset; the run then
 * fails on that error before any tool runs, while --help/--version still work.
 */
export declare function isolatePiEnvironment(env: NodeJS.ProcessEnv): void;
//# sourceMappingURL=pi-env.d.ts.map