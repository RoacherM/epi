export declare class PacoPreflightError extends Error {
    readonly exitCode = 2;
}
export declare class PacoArgumentError extends PacoPreflightError {
    constructor(message: string);
}
export declare class PacoConfigError extends PacoPreflightError {
    constructor(message: string);
}
/** Writes a failure that ended the run to stderr, as `paco: <message>`, and returns its exit code.
 * `rewrite` swaps SDK wording for Paco's (src/pi-output.ts `rewritePiDiagnostics`); passed in by the
 * callers because this module loads before src/pi-env.ts has isolated the SDK's environment, so it
 * must not import anything that loads the SDK. */
export declare function reportRunFailure(error: unknown, rewrite: (text: string) => string): number;
//# sourceMappingURL=errors.d.ts.map