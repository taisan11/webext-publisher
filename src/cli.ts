#!/usr/bin/env node
import { runCli } from './app';

runCli(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.stderr.write(`予期しないエラー: ${detail}\n`);
    process.exitCode = 1;
  });
