import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createCodemodeExtension, getDocsPath, } from "@earendil-works/pi-coding-agent";
/**
 * The `codemode` tool, with its `models` helper on, pointing the model at Paco's own reference
 * (docs/mcp-design.md §2, decision NM5). The SDK's description ends its `models` line with
 * "Read <SDK package>/docs/codemode.md first.": a path inside node_modules to a document written
 * for the SDK's own harness. Paco ships its own copy (docs/model/codemode.md, packed into the
 * release bundle by scripts/release.mjs) and swaps the path in both places the description comes
 * from: the registered definition and every `prepareLoadout` rebuild (extensions/codemode/tool.js).
 */
/** Paco's reference, resolved from this module: dist/extensions/ -> <package root>/docs/model/. */
export const PACO_CODEMODE_DOCS = fileURLToPath(new URL("../../docs/model/codemode.md", import.meta.url));
/** The SDK's sentence, exactly (extensions/codemode/tool.js `CODEMODE_DOCS_PATH`). Pinned by
 * test/pi-internals.test.mjs (`codemode-docs-pointer`), so a reworded sentence fails there instead of
 * slipping through to the model. */
const SDK_DOCS_SENTENCE = `Read ${join(getDocsPath(), "codemode.md")} first.`;
const PACO_DOCS_SENTENCE = `Read ${PACO_CODEMODE_DOCS} first.`;
export function pacoCodemodeDescription(description) {
    return description.replaceAll(SDK_DOCS_SENTENCE, PACO_DOCS_SENTENCE);
}
function withPacoDocs(definition) {
    const prepareLoadout = definition.prepareLoadout;
    return {
        ...definition,
        description: pacoCodemodeDescription(definition.description),
        ...(prepareLoadout === undefined
            ? {}
            : {
                prepareLoadout: (loadout) => {
                    const changes = prepareLoadout(loadout);
                    const descriptions = changes?.descriptions;
                    if (changes === undefined || descriptions === undefined)
                        return changes;
                    return {
                        ...changes,
                        descriptions: Object.fromEntries(Object.entries(descriptions).map(([name, text]) => [name, pacoCodemodeDescription(text)])),
                    };
                },
            }),
    };
}
export function createPacoCodemodeExtension() {
    const sdkFactory = createCodemodeExtension();
    return (pi) => {
        // Every other API member passes through, bound to the real one; only registerTool is wrapped.
        const api = new Proxy(pi, {
            get(target, property) {
                if (property === "registerTool") {
                    return (definition) => target.registerTool(withPacoDocs(definition));
                }
                const value = Reflect.get(target, property, target);
                return typeof value === "function" ? value.bind(target) : value;
            },
        });
        return sdkFactory(api);
    };
}
//# sourceMappingURL=codemode.js.map