#!/usr/bin/env node
import { run } from "./run.js";

// Whatever escapes the runner is reported without its text, which can carry
// query parameters or a connection string.
process.on("uncaughtException", () => {
  process.stderr.write("olliefms: unexpected error\n");
  process.exit(1);
});

process.exitCode = await run(process.argv.slice(2), {
  env: process.env,
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
});
