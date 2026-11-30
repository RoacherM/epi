export class PacoPreflightError extends Error {
  readonly exitCode = 2;
}

export class PacoArgumentError extends PacoPreflightError {
  constructor(message: string) {
    super(message);
    this.name = "PacoArgumentError";
  }
}

export class PacoConfigError extends PacoPreflightError {
  constructor(message: string) {
    super(message);
    this.name = "PacoConfigError";
  }
}

/** Writes a failure that ended the run to stderr, as `paco: <message>`, and returns its exit code. */
export function reportRunFailure(error: unknown): number {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`paco: ${message}\n`);
  return error instanceof PacoPreflightError ? error.exitCode : 1;
}
