export declare const BUILT_IN_EXTENSIONS: Readonly<Record<BuiltInExtensionName, true>>;
/** Built-in capabilities in the order they load when no Manifest names them (decision H3/K4: on
 * by default, turned off with `"disable"`). */
export declare const BUILT_IN_EXTENSION_NAMES: readonly BuiltInExtensionName[];
export type ResourceSource = "global" | "project";
/** `"default"`: a built-in no Manifest lists in `"extensions"`, on because built-ins are on by
 * default; it has no `declaredIn`. */
export type InlineExtensionSource = ResourceSource | "default";
export type ResourceKind = "rule" | "skill" | "extension";
export type BuiltInExtensionName = "paco:task" | "paco:mcp" | "paco:hooks" | "paco:web";
/** Which fixed auto-discovery directory a skill root came from (docs/decisions.md S1); undefined
 * for a skill declared explicitly in a Manifest. */
export type DiscoveredSkillProvenance = "agents" | "paco" | "project";
export interface PacoManifestV1 {
    version: 1;
    rules?: string[];
    skills?: string[];
    extensions?: string[];
    disable?: string[];
}
export interface ResolvedResource {
    kind: ResourceKind;
    value: string;
    source: ResourceSource;
    declaredIn: string;
    /** Set only when `scopeAssemblyForTask` preloads a single skill: `value` is then the skill's own
     * SKILL.md path, so the name the model sees has to travel beside it. */
    name?: string;
    /** Set only for an auto-discovered skill root (never for one declared in a Manifest). */
    discovered?: DiscoveredSkillProvenance;
}
export interface ResolvedInlineExtension {
    name: BuiltInExtensionName;
    source: InlineExtensionSource;
    /** Absent for `source: "default"`. */
    declaredIn?: string;
}
/** A built-in turned off by a Manifest's `"disable"` list. */
export interface ResolvedDisabledExtension {
    name: BuiltInExtensionName;
    source: ResourceSource;
    declaredIn: string;
}
export interface ResolvedManifest {
    path: string;
    loaded: boolean;
    rules: ResolvedResource[];
    skills: ResolvedResource[];
    inlineExtensions: ResolvedInlineExtension[];
    externalExtensions: ResolvedResource[];
    disabledExtensions: ResolvedDisabledExtension[];
}
/** Whether this Manifest's `"disable"` lists `name`. Reads the file only: a command that asks just
 * this (`paco mcp list`) is not stopped by a declared path that does not exist. */
export declare function manifestDisables(manifestPath: string, name: BuiltInExtensionName): boolean;
export declare function resolveManifest(manifestPath: string, source: ResourceSource): ResolvedManifest;
//# sourceMappingURL=manifest.d.ts.map