#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { injectWarning } from "../lib/codexWarning.mjs";

try {
  const input = readFileSync(0, "utf8");
  const payload = JSON.parse(input);
  const result =
    String(payload.source || "") === "compact"
      ? injectWarning(payload, "SessionStart")
      : { continue: true };
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch {
  // A warning hook must never break a session: any failure lets it continue.
  process.stdout.write('{"continue":true}\n');
}
