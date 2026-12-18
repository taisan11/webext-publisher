export interface Logger {
  info(message: string): void;
  verbose(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface LoggerOptions {
  verbose?: boolean;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const verbose = options.verbose ?? false;
  const writeOut = options.stdout ?? ((chunk: string) => process.stdout.write(chunk));
  const writeErr = options.stderr ?? ((chunk: string) => process.stderr.write(chunk));

  return {
    info(message: string) {
      writeOut(`${message}\n`);
    },
    verbose(message: string) {
      if (verbose) writeOut(`${message}\n`);
    },
    warn(message: string) {
      writeErr(`${message}\n`);
    },
    error(message: string) {
      writeErr(`${message}\n`);
    },
  };
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
