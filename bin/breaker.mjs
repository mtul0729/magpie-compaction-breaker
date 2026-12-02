#!/usr/bin/env bun
import { runCheckpoints } from "../lib/cli/checkpoints.mjs";
import { createContext } from "../lib/cli/context.mjs";
import { runPath } from "../lib/cli/path.mjs";
import { runReset } from "../lib/cli/reset.mjs";
import { runStatus } from "../lib/cli/status.mjs";

const [command = "status", argument] = process.argv.slice(2);

const commands = {
  status: runStatus,
  checkpoints: runCheckpoints,
  path: runPath,
  reset: runReset
};
const run = commands[command];

if (!run) {
  console.error("usage: breaker [status|checkpoints|path|reset <session|--all>]");
  process.exit(2);
}

const code = run(createContext(), argument);
if (code) process.exitCode = code;
