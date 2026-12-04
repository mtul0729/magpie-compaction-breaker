#!/usr/bin/env bun
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const PLUGIN = "magpie-compaction-breaker";
const flags = new Set(process.argv.slice(2));
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

function run(command, args) {
  console.log(`$ ${command} ${args.join(" ")}`);
  if (flags.has("--dry-run")) return;
  execFileSync(command, args, { stdio: "inherit" });
}

function git(args) {
  try {
    return execFileSync("git", args, { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

const dirty = git(["status", "--porcelain"]);
if (dirty === null) {
  console.warn("warning: not a git checkout; skipping release guard checks.");
} else {
  if (dirty) {
    console.warn("warning: working tree is dirty; the local copy will include uncommitted changes.");
  }
  if (git(["config", "--get", "core.hooksPath"]) !== ".githooks") {
    if (flags.has("--dry-run")) {
      console.log("$ git config core.hooksPath .githooks");
    } else {
      execFileSync("git", ["config", "core.hooksPath", ".githooks"]);
      console.log("configured core.hooksPath = .githooks");
    }
  }
}

if (!flags.has("--skip-gateway")) run("magpie", ["plugin", "update"]);
if (!flags.has("--skip-hooks")) run("magpie", ["library", "plugin", "update", PLUGIN]);
run("bun", ["bin/breaker.mjs", "doctor"]);

console.log("");
console.log(`Local ${PLUGIN} copy refreshed for version ${pkg.version}.`);
console.log("Existing Codex sessions: exit and run `codex resume <session-id>` for a deterministic reload.");
