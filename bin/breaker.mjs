#!/usr/bin/env bun
import { runCheckpoints } from "../lib/cli/checkpoints.mjs";
import { createContext } from "../lib/cli/context.mjs";
import { runDoctor } from "../lib/cli/doctor.mjs";
import { runEvents } from "../lib/cli/events.mjs";
import { runPath } from "../lib/cli/path.mjs";
import { runReset } from "../lib/cli/reset.mjs";
import { runShow } from "../lib/cli/show.mjs";
import { runStatus } from "../lib/cli/status.mjs";

const [command = "status", ...args] = process.argv.slice(2);

const commands = {
  status: runStatus,
  checkpoints: runCheckpoints,
  events: runEvents,
  show: runShow,
  doctor: runDoctor,
  path: runPath,
  reset: runReset
};
const run = commands[command];

if (!run) {
  console.error(
    "usage: breaker [status|checkpoints|events|show|doctor|path|reset <session|--all>]"
  );
  process.exit(2);
}

const code = run(createContext(), args);
if (code) process.exitCode = code;
