export class PacoPreflightError extends Error {
    exitCode = 2;
}
export class PacoArgumentError extends PacoPreflightError {
    constructor(message) {
        super(message);
        this.name = "PacoArgumentError";
    }
}
export class PacoConfigError extends PacoPreflightError {
    constructor(message) {
        super(message);
        this.name = "PacoConfigError";
    }
}
/** Writes a failure that ended the run to stderr, as `paco: <message>`, and returns its exit code.
 * `rewrite` swaps SDK wording for Paco's (src/pi-output.ts `rewritePiDiagnostics`); passed in by the
 * callers because this module loads before src/pi-env.ts has isolated the SDK's environment, so it
 * must not import anything that loads the SDK. */
export function reportRunFailure(error, rewrite) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`paco: ${rewrite(message)}\n`);
    return error instanceof PacoPreflightError ? error.exitCode : 1;
}
//# sourceMappingURL=errors.js.map