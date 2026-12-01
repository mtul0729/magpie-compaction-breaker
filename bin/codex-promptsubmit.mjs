#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { injectWarning } from "../lib/codexWarning.mjs";

try {
  const input = readFileSync(0, "utf8");
  process.stdout.write(`${JSON.stringify(injectWarning(JSON.parse(input), "UserPromptSubmit"))}\n`);
} catch {
  // A warning hook must never break a session: any failure lets it continue.
  process.stdout.write('{"continue":true}\n');
}
