// Paco's dispatch worker bootstrap (`DispatchHostAdapter.workerBootstrapModule`): the worker's
// session goes through the same resolveAssembly -> scopeAssemblyForTask -> buildInlineExtensions
// pipeline as every Paco entry point, with Magpie and the dispatch worker slice mounted. Trust is
// the parent's decision, passed down in the capsule; a child never re-decides it.
import { dirname, join } from "node:path";
import { readPreloadedSkills, resolveAssembly, scopeAssemblyForTask } from "./assembly.js";
import { resolveWorkerTools } from "./extensions/dispatch/protocol.js";
import { DISPATCH_DEPTH_ENV } from "./extensions/dispatch/types.js";
import { buildInlineExtensions } from "./extensions/index.js";
import { childProjectTrust } from "./project.js";
import { notRunningWarnings, settleRegisteredProviders } from "./provider-startup.js";
import { createMagpieInlineExtension } from "./providers/magpie-extension.js";
import { createPacoRuntimeIdentity } from "./runtime-identity.js";
import { PACO_PREAMBLE } from "./system-prompt.js";
import { PACO_VERSION } from "./version.js";
function workerOptions(capsule) {
    const options = capsule.bootstrapOptions;
    if (typeof options?.pacoHome !== "string")
        throw new Error("Paco dispatch worker needs bootstrapOptions.pacoHome");
    return { ...options, pacoHome: options.pacoHome, projectTrusted: options.projectTrusted === true };
}
function workerAssembly(capsule, options) {
    const globalManifestPath = join(options.pacoHome, "paco.json");
    const assemblyCwd = typeof options.originCwd === "string" ? options.originCwd : capsule.cwd;
    return scopeAssemblyForTask(resolveAssembly({
        agentDir: capsule.agentDir, globalManifestPath, pacoHome: options.pacoHome, cwd: assemblyCwd, noProject: false,
        projectTrustOverride: childProjectTrust(options.projectRoot, options.projectTrusted, assemblyCwd, globalManifestPath),
        environment: process.env,
    }), options);
}
/** A worker has no human to run /compact: keep its own window compactable (in memory only). */
function applyCompaction(manager, model) {
    const cap = (value, fraction) => (model?.contextWindow === undefined ? value : Math.min(value, Math.floor(model.contextWindow * fraction)));
    const reserveTokens = cap(manager.getCompactionReserveTokens(model), 0.25);
    const keepRecentTokens = cap(manager.getCompactionKeepRecentTokens(model), 0.4);
    manager.applyOverrides({
        compaction: {
            enabled: true, reserveTokens, keepRecentTokens,
            ...(model === undefined ? {} : { modelOverrides: { [`${model.provider}/${model.id}`]: { reserveTokens, keepRecentTokens } } }),
        },
    });
}
function systemPromptParts(capsule, preloaded) {
    return [
        ...(capsule.systemPrompt.trim().length > 0 ? [capsule.systemPrompt] : []),
        ...preloaded.map((skill) => `# Skill: ${skill.name}\n\n${skill.text}`),
    ];
}
function assertWorkerModelAvailable(session, notRunning) {
    if ((session.model === undefined || session.model.provider === "unknown") && notRunning !== "") {
        throw new Error(`No model available${notRunning}`);
    }
}
function buildWorkerFactories(assembly, options, extensions) {
    const identity = createPacoRuntimeIdentity({ pacoVersion: PACO_VERSION, pacoHome: options.pacoHome, assembly });
    return [
        createMagpieInlineExtension(),
        ...extensions.map((factory, index) => ({ name: `dispatch:worker-${index}`, factory })),
        ...buildInlineExtensions(assembly, options.pacoHome, identity, () => assembly, undefined, false, {
            child: true, ...(Array.isArray(options.mcp) ? { mcpServerFilter: options.mcp } : {}),
        }),
    ];
}
export const createWorkerSession = async (capsule, extensions, sdk) => {
    // Commands this worker runs inherit the worker host's depth marker under Paco's name too: paco's
    // entry keeps only PACO_DISPATCH_DEPTH (src/pi-env.ts DISPATCH_ENV_RULES), and a paco started from
    // a worker must still be unable to delegate (docs/dispatch-design.md §2.2).
    const depth = process.env[DISPATCH_DEPTH_ENV];
    if (depth !== undefined)
        process.env.PACO_DISPATCH_DEPTH = depth;
    const options = workerOptions(capsule);
    const assembly = workerAssembly(capsule, options);
    const preloaded = Array.isArray(options.skills) ? readPreloadedSkills(assembly) : [];
    const settingsManager = sdk.SettingsManager.create(capsule.cwd, capsule.agentDir, { projectTrusted: false });
    const factories = buildWorkerFactories(assembly, options, extensions);
    const { modelRuntime, resourceLoader, diagnostics } = await sdk.createAgentSessionServices({
        cwd: capsule.cwd, agentDir: capsule.agentDir, settingsManager,
        resourceLoaderOptions: {
            noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
            systemPrompt: "", appendSystemPrompt: [], systemPromptOverride: () => PACO_PREAMBLE,
            appendSystemPromptOverride: () => systemPromptParts(capsule, preloaded),
            additionalExtensionPaths: assembly.externalExtensions.map((extension) => extension.value),
            extensionFactories: factories,
        },
    });
    const errors = diagnostics.filter((diagnostic) => diagnostic.type === "error");
    if (errors.length > 0)
        throw new Error(errors.map((diagnostic) => diagnostic.message).join("; "));
    const providers = await settleRegisteredProviders(modelRuntime);
    for (const warning of providers.warnings)
        process.stderr.write(`Warning: ${warning.message}\n`);
    const resolved = capsule.model === undefined ? undefined : sdk.resolveCliModel({ cliModel: capsule.model, modelRuntime });
    const notRunning = notRunningWarnings(providers, {
        defaultProvider: resolved?.model === undefined ? settingsManager.getDefaultProvider() : undefined,
        noModel: true,
    }).map((warning) => `; ${warning.message}`).join("");
    if (resolved?.error !== undefined)
        throw new Error(`${resolved.error}${notRunning}`);
    const tools = resolveWorkerTools(capsule);
    const { session } = await sdk.createAgentSession({
        cwd: capsule.cwd, agentDir: capsule.agentDir, modelRuntime, resourceLoader, settingsManager,
        sessionManager: sdk.SessionManager.open(capsule.sessionPath, dirname(capsule.sessionPath), capsule.cwd),
        ...(resolved?.model === undefined ? {} : { model: resolved.model }),
        ...(resolved?.thinkingLevel === undefined ? {} : { thinkingLevel: resolved.thinkingLevel }),
        ...(tools === undefined ? {} : { tools }),
        ...(capsule.excludeTools === undefined ? {} : { excludeTools: capsule.excludeTools }),
    });
    await session.bindExtensions({ mode: "print" });
    assertWorkerModelAvailable(session, notRunning);
    applyCompaction(settingsManager, session.model);
    return session;
};
//# sourceMappingURL=dispatch-paco-worker.js.map