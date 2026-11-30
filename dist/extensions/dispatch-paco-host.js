// Paco's thin host adapter for the portable dispatch extension (docs/dispatch-design.md §2.1): the
// Paco state dir, `.paco/agents` presets, PacoConfigError, Pi-text rewriting, the task hook bridge,
// the Paco worker bootstrap (Manifest scope + Magpie), Paco's grok TUI renderers, and `todo`.
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PacoConfigError } from "../errors.js";
import { pacoStateDir } from "../paths.js";
import { emitTaskHook } from "../hook-events.js";
import { rewritePiText } from "../pi-output.js";
import { createPacoUiAdapter, createTodoTool, SessionTodoStore } from "./dispatch-paco-ui.js";
import { loadAgents } from "./dispatch/agents.js";
import { DispatchRuntime } from "./dispatch/runtime.js";
/** Terminal multiplexers this Paco user runs subagents inside; never reaped as orphans. */
export const PACO_SHARED_DAEMON_NAMES = ["hc", "herdr-core", "herdr-app"];
export function pacoWorkerBootstrapUrl() {
    return pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "dispatch-paco-worker.js")).href;
}
function resolveProjectRoot(options) {
    if (options.projectRoot !== undefined)
        return options.projectRoot;
    return options.projectAgentsDir === undefined ? undefined : dirname(dirname(options.projectAgentsDir));
}
/** The adapter, with the hook bridge reading whichever `pi.events` is mounted now. */
export function createPacoDispatchHost(options, events, getRuntime) {
    const projectRoot = resolveProjectRoot(options);
    return {
        stateDir: join(options.pacoHome, "runtime", "dispatch"),
        agentDir: pacoStateDir(options.pacoHome),
        agentsDirs: { global: join(options.pacoHome, "agents"), project: options.projectAgentsDir },
        createConfigError: (message) => new PacoConfigError(message),
        rewriteOutputText: rewritePiText,
        sharedDaemonNames: PACO_SHARED_DAEMON_NAMES,
        usageEntryType: "paco:task-usage",
        // src/pi-env.ts bridges it to the dispatch extension's own variable at paco's entry.
        inboxHint: "set PACO_DISPATCH_INBOX when starting paco",
        workerBootstrapModule: pacoWorkerBootstrapUrl(),
        workerBootstrapOptions: (request) => ({
            ...request,
            pacoHome: options.pacoHome,
            projectTrusted: options.projectTrusted,
            ...(projectRoot === undefined ? {} : { projectRoot }),
        }),
        onTaskLifecycleEvent: async (event, ctx) => {
            const bus = events();
            if (bus === undefined)
                return { action: "continue" };
            return emitTaskHook(bus, event, ctx);
        },
        ui: createPacoUiAdapter(getRuntime ?? (() => undefined), options.bridge),
        ...(options.bridge === undefined ? {} : { settleSources: () => options.bridge.settleSources() }),
        ...(options.workerPath === undefined ? {} : { workerPath: options.workerPath }),
        ...(options.killGraceMs === undefined ? {} : { killGraceMs: options.killGraceMs }),
        ...(options.syncWindowMs === undefined ? {} : { syncWindowMs: options.syncWindowMs }),
        ...(options.foregroundBudgetSeconds === undefined ? {} : { foregroundBudgetSeconds: options.foregroundBudgetSeconds }),
    };
}
export function createPacoDispatchExtension(options) {
    let events;
    let runtime;
    const host = createPacoDispatchHost(options, () => events, () => runtime);
    loadAgents(host.agentsDirs, host.createConfigError);
    return {
        name: "paco:task",
        factory(pi) {
            events = pi.events;
            if (runtime === undefined) {
                runtime = new DispatchRuntime(host, "root");
                options.bridge?.registerTaskProvider({
                    hasJob: (idOrPrefix) => {
                        try {
                            return runtime.registry.resolve(idOrPrefix) !== undefined;
                        }
                        catch {
                            return false;
                        }
                    },
                });
            }
            runtime.mount(pi);
            pi.registerTool(createTodoTool(new SessionTodoStore()));
        },
    };
}
//# sourceMappingURL=dispatch-paco-host.js.map