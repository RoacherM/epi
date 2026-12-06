import type { ResolvedAssembly } from "./assembly.js";
import type {
  DiscoveredSkillProvenance,
  ResolvedDisabledExtension,
  ResolvedInlineExtension,
  ResolvedResource,
} from "./manifest.js";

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
     * Entries actually loaded from them are tagged `discovered` in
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

function copyResource(resource: ResolvedResource): PacoRuntimeResource {
  return {
    kind: resource.kind,
    value: resource.value,
    source: resource.source,
    declaredIn: resource.declaredIn,
    ...(resource.discovered === undefined ? {} : { discovered: resource.discovered }),
  };
}

export function createPacoRuntimeIdentity(options: {
  pacoVersion: string;
  pacoHome: string;
  assembly: ResolvedAssembly;
}): PacoRuntimeIdentity {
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

export function normalizeLoadedSkills(
  skills: readonly LoadedSkillLike[] | undefined,
): PacoLoadedSkill[] {
  return (skills ?? []).map((skill) => ({
    name: skill.name,
    description: skill.description,
    filePath: skill.filePath,
    modelInvocable: !skill.disableModelInvocation,
  }));
}

export function createPacoRuntimeReport(
  identity: PacoRuntimeIdentity,
  loadedSkills: readonly PacoLoadedSkill[],
): PacoRuntimeIdentity & { loadedSkills: PacoLoadedSkill[] } {
  return {
    ...identity,
    loadedSkills: loadedSkills.map((skill) => ({ ...skill })),
  };
}

export type PacoPromptAudience = "interactive-root" | "headless-root" | "subagent";

const BASH_CONTRACT_LINE =
  "In `bash`, `timeout` is in seconds, never milliseconds. Unbounded streaming commands (`tail -f`, `watch`), interactive terminal programs, and self-detached processes (`nohup`, trailing `&`) are blocked; use bounded snapshots or the managed alternatives the `bash` and `monitor` tools describe.";

const HEADLESS_AUTONOMY_PARAGRAPH =
  "This run is non-interactive: nobody can answer questions or approve steps while it runs. Carry the request through to completion on your own judgment, state any assumption you made in the final message, and stop early only when the work is truly blocked.";

export function renderPacoRuntimePrompt(
  identity: PacoRuntimeIdentity,
  loadedSkills: readonly PacoLoadedSkill[],
  audience: PacoPromptAudience = "interactive-root",
): string {
  if (audience === "subagent") {
    return [
      "# Paco Subagent Contract",
      "You are a subagent run by Paco for a parent agent; no human reads your output. Finish the task on your own and end with a final report for the parent; do not ask questions or wait for confirmation.",
      BASH_CONTRACT_LINE,
    ].join("\n\n");
  }
  const promptInventory = {
    ...identity,
    loadedSkills: loadedSkills.map(({ name, modelInvocable }) => ({ name, modelInvocable })),
  };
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
    JSON.stringify(promptInventory, null, 2),
    "</paco_runtime_inventory>",
  ].join("\n\n");
}
