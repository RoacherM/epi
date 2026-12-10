import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  createCodemodeExtension,
  getDocsPath,
  type ExtensionAPI,
  type ExtensionFactory,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";

/**
 * The `codemode` tool, with its `models` helper on, pointing the model at Paco's own reference
 * (decision NM5). The SDK's description ends with
 * "When a script does not work as described: <SDK package>/docs/codemode.md.": a path inside
 * node_modules to a document written for the SDK's own harness. Paco ships its own copy
 * (docs/model/codemode.md, packed into the release bundle by scripts/release.mjs) and swaps the path
 * in the registered definition. Since Pi 1.9 the description is the same in every session:
 * `prepareLoadout` no longer rebuilds it (extensions/codemode/tool.js).
 */

/** Paco's reference, resolved from this module: dist/extensions/ -> <package root>/docs/model/. */
export const PACO_CODEMODE_DOCS = fileURLToPath(new URL("../../docs/model/codemode.md", import.meta.url));

/** The SDK's sentence, exactly (extensions/codemode/tool.js `describeScripts`). Pinned by
 * test/pi-internals.test.mjs (`codemode-docs-pointer`), so a reworded sentence fails there instead of
 * slipping through to the model. */
const SDK_DOCS_SENTENCE = `When a script does not work as described: ${join(getDocsPath(), "codemode.md")}.`;
const PACO_DOCS_SENTENCE = `When a script does not work as described: ${PACO_CODEMODE_DOCS}.`;

export function pacoCodemodeDescription(description: string): string {
  return description.replaceAll(SDK_DOCS_SENTENCE, PACO_DOCS_SENTENCE);
}

export function createPacoCodemodeExtension(): ExtensionFactory {
  const sdkFactory = createCodemodeExtension();
  return (pi) => {
    // Every other API member passes through, bound to the real one; only registerTool is wrapped.
    const api = new Proxy(pi, {
      get(target, property) {
        if (property === "registerTool") {
          return (definition: ToolDefinition) =>
            target.registerTool({ ...definition, description: pacoCodemodeDescription(definition.description) });
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as ExtensionAPI;
    return sdkFactory(api);
  };
}
