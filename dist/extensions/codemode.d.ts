import { type ExtensionFactory } from "@earendil-works/pi-coding-agent";
/**
 * The `codemode` tool, with its `models` helper on, pointing the model at Paco's own reference
 * (docs/mcp-design.md §2, decision NM5). The SDK's description ends its `models` line with
 * "Read <SDK package>/docs/codemode.md first.": a path inside node_modules to a document written
 * for the SDK's own harness. Paco ships its own copy (docs/model/codemode.md, packed into the
 * release bundle by scripts/release.mjs) and swaps the path in both places the description comes
 * from: the registered definition and every `prepareLoadout` rebuild (extensions/codemode/tool.js).
 */
/** Paco's reference, resolved from this module: dist/extensions/ -> <package root>/docs/model/. */
export declare const PACO_CODEMODE_DOCS: string;
export declare function pacoCodemodeDescription(description: string): string;
export declare function createPacoCodemodeExtension(): ExtensionFactory;
//# sourceMappingURL=codemode.d.ts.map