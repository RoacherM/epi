export declare class PacoPreflightError extends Error {
    readonly exitCode = 2;
}
export declare class PacoArgumentError extends PacoPreflightError {
    constructor(message: string);
}
export declare class PacoConfigError extends PacoPreflightError {
    constructor(message: string);
}
/** Writes a failure that ended the run to stderr, as `paco: <message>`, and returns its exit code. */
export declare function reportRunFailure(error: unknown): number;
//# sourceMappingURL=errors.d.ts.map