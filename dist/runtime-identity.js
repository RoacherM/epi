function copyResource(resource) {
    return {
        kind: resource.kind,
        value: resource.value,
        source: resource.source,
        declaredIn: resource.declaredIn,
        ...(resource.discovered === undefined ? {} : { discovered: resource.discovered }),
    };
}
export function createPacoRuntimeIdentity(options) {
    const project = options.assembly.projectManifest;
    return {
        runtime: {
            name: "Paco",
            version: options.pacoVersion,
        },
        paths: {
            pacoHome: options.pacoHome,
            stateDir: options.assembly.agentDir,
        },
        manifests: {
            global: {
                path: options.assembly.globalManifest,
                loaded: options.assembly.globalManifestLoaded,
            },
            project: {
                discovery: options.assembly.projectDiscovery,
                path: project?.path ?? null,
                trusted: project?.trusted ?? null,
                loaded: project?.loaded ?? false,
            },
        },
        resourcePolicy: {
            discovery: "manifest-and-fixed-skill-roots",
            relativePaths: "declaring-manifest-directory",
            fixedSkillRoots: ["~/.agents/skills", "<pacoHome>/skills", "<trusted project>/.paco/skills"],
        },
        declaredResources: {
            rules: options.assembly.rules.map(copyResource),
            skillRoots: options.assembly.skills.map(copyResource),
            inlineExtensions: options.assembly.inlineExtensions.map((extension) => ({
                name: extension.name,
                source: extension.source,
                ...(extension.declaredIn === undefined ? {} : { declaredIn: extension.declaredIn }),
            })),
            externalExtensions: options.assembly.externalExtensions.map(copyResource),
            ...(options.assembly.disabledExtensions.length === 0
                ? {}
                : {
                    disabledExtensions: options.assembly.disabledExtensions.map((extension) => ({
                        name: extension.name,
                        source: extension.source,
                        declaredIn: extension.declaredIn,
                    })),
                }),
        },
    };
}
export function normalizeLoadedSkills(skills) {
    return (skills ?? []).map((skill) => ({
        name: skill.name,
        description: skill.description,
        filePath: skill.filePath,
        modelInvocable: !skill.disableModelInvocation,
    }));
}
export function createPacoRuntimeReport(identity, loadedSkills) {
    return {
        ...identity,
        loadedSkills: loadedSkills.map((skill) => ({ ...skill })),
    };
}
const BASH_CONTRACT_LINE = "In `bash`, `timeout` is in seconds, never milliseconds. Unbounded streaming commands (`tail -f`, `watch`), interactive terminal programs, and self-detached processes (`nohup`, trailing `&`) are blocked; use bounded snapshots or the managed alternatives the `bash` and `monitor` tools describe.";
const HEADLESS_AUTONOMY_PARAGRAPH = "This run is non-interactive: nobody can answer questions or approve steps while it runs. Carry the request through to completion on your own judgment, state any assumption you made in the final message, and stop early only when the work is truly blocked.";
export function renderPacoRuntimePrompt(identity, loadedSkills, audience = "interactive-root") {
    if (audience === "subagent") {
        return [
            "# Paco Subagent Contract",
            "You are a subagent run by Paco for a parent agent; no human reads your output. Finish the task on your own and end with a final report for the parent; do not ask questions or wait for confirmation.",
            BASH_CONTRACT_LINE,
        ].join("\n\n");
    }
    const report = createPacoRuntimeReport(identity, loadedSkills);
    return [
        "# Paco Runtime Contract",
        `You are running in Paco, a terminal coding agent. When asked which runtime, harness or agent you are, answer Paco. Paco is configured through paco.json Manifests (global: ${identity.manifests.global.path}; per project: .paco/paco.json, loaded only once the project is trusted) and the \`paco\` command (\`paco --help\`, \`paco config\`, \`paco mcp\`).`,
        "The inventory below is authoritative for this run. Only `loadedSkills` are loaded skills. A file or skill found elsewhere on disk is not a Paco-loaded capability unless it appears in this inventory.",
        "When asked which skills, rules, or extensions are available, answer from this inventory. Paco loads skills only from the Manifest and three fixed roots (tagged `discovered` in `skillRoots`). Do not scan other agents' directories (such as ~/.claude, ~/.codex, or project .agents) to infer loaded resources; ~/.agents/skills contents are loaded only if they appear in `loadedSkills`.",
        "If the user explicitly asks to inspect an arbitrary directory, you may inspect it, but describe discovered files as files—not as loaded Paco resources.",
        "Manifest-relative resource paths resolve from the directory containing the declaring paco.json. `paths.stateDir` holds Paco's auth, settings, sessions, and model catalog; it is not a skills root.",
        "The Manifest input schema is exactly `{ \"version\": 1, \"rules\": [], \"skills\": [], \"extensions\": [], \"disable\": [] }`; the built-ins paco:task, paco:mcp, paco:hooks and paco:web are on unless listed in `disable`. Inventory fields such as `skillRoots` and `declaredResources` are report-only and must not be written to paco.json.",
        "After Manifest edits, `/reload` re-resolves Rules and Skills. Extension selection or configuration changes require restarting Paco.",
        BASH_CONTRACT_LINE,
        ...(audience === "headless-root" ? [HEADLESS_AUTONOMY_PARAGRAPH] : []),
        "<paco_runtime_inventory>",
        JSON.stringify(report, null, 2),
        "</paco_runtime_inventory>",
    ].join("\n\n");
}
//# sourceMappingURL=runtime-identity.js.map