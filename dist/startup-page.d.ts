import type { Theme } from "@earendil-works/pi-coding-agent";
import type { PacoRuntimeIdentity } from "./runtime-identity.js";
import { type MotionTheme } from "./tui/motion.js";
export type PacoStartupTheme = Pick<Theme, "bold" | "fg" | "italic">;
export interface PacoStartupPageOptions {
    modelName?: string;
    modelProvider?: string;
    modelId?: string;
}
/** How strongly the welcome page animates `elapsedMs` after it was first drawn; 0 once settled. */
export declare function welcomeMotionStrength(elapsedMs: number): number;
/** The static welcome page: the same layout as every animated frame, with nothing lit. */
export declare function renderPacoStartupPage(identity: PacoRuntimeIdentity, theme: PacoStartupTheme, terminalWidth: number, options?: PacoStartupPageOptions): string[];
/** One animated frame at `t` seconds: the logo shimmers and the section rules pulse, scaled by
 * `strength` (see welcomeMotionStrength). */
export declare function renderAnimatedPacoStartupPage(identity: PacoRuntimeIdentity, theme: PacoStartupTheme & MotionTheme, terminalWidth: number, options: PacoStartupPageOptions, t: number, strength?: number): string[];
//# sourceMappingURL=startup-page.d.ts.map