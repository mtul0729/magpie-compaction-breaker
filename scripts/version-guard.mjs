#!/usr/bin/env bun
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const RUNTIME_PATHS = [
  "package.json",
  ".codex-plugin/plugin.json",
  "codex-hooks.json",
  "breaker.hooks.mjs",
  "breaker.middleware.js",
  "lib",
  "bin"
];

function git(root, args) {
  return execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"]
  }).trim();
}

function tryGit(root, args) {
  try {
    return git(root, args);
  } catch {
    return "";
  }
}

export function findRepoRoot(cwd = process.cwd()) {
  return tryGit(cwd, ["rev-parse", "--show-toplevel"]);
}

export function isRuntimePath(file) {
  return RUNTIME_PATHS.some((path) => file === path || file.startsWith(`${path}/`));
}

function resolveBase(root) {
  for (const ref of ["origin/main", "HEAD~1"]) {
    if (tryGit(root, ["rev-parse", "--verify", "--quiet", ref])) return ref;
  }
  return "";
}

function changedFiles(root, base, committedOnly) {
  const files = new Set();
  const mergeBase = tryGit(root, ["merge-base", base, "HEAD"]) || (base === "HEAD" ? "HEAD" : "");
  if (mergeBase) {
    for (const line of tryGit(root, ["diff", "--name-only", mergeBase, "HEAD"]).split("\n")) {
      if (line) files.add(line);
    }
  }
  if (!committedOnly) {
    for (const args of [["diff", "--name-only"], ["diff", "--cached", "--name-only"]]) {
      for (const line of tryGit(root, args).split("\n")) {
        if (line) files.add(line);
      }
    }
    for (const line of tryGit(root, ["ls-files", "--others", "--exclude-standard"]).split("\n")) {
      if (line) files.add(line);
    }
  }
  return [...files];
}

function versionAt(root, ref) {
  const raw = tryGit(root, ["show", `${ref}:package.json`]);
  if (!raw) return "";
  try {
    return String(JSON.parse(raw).version || "");
  } catch {
    return "";
  }
}

function currentVersion(root) {
  try {
    return String(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version || "");
  } catch {
    return "";
  }
}

function versionParts(version) {
  return String(version)
    .split(/[.+-]/)
    .slice(0, 3)
    .map((part) => Number.parseInt(part, 10) || 0);
}

export function isNewerVersion(current, previous) {
  const a = versionParts(current);
  const b = versionParts(previous);
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

export function checkVersionBump({
  cwd = process.cwd(),
  env = process.env,
  committedOnly = false
} = {}) {
  const root = findRepoRoot(cwd);
  if (!root) return { ok: true, skipped: "not a git repository" };

  const base = resolveBase(root);
  const runtime = changedFiles(root, base, committedOnly).filter(isRuntimePath).sort();
  if (runtime.length === 0) return { ok: true, root, base, runtime };

  const current = committedOnly ? versionAt(root, "HEAD") : currentVersion(root);
  const previous = versionAt(root, base);
  if (!current || !previous) {
    return { ok: true, skipped: "package.json missing at HEAD or base", root, base, runtime };
  }
  if (isNewerVersion(current, previous)) {
    return { ok: true, root, base, current, previous, runtime };
  }
  if (env.COMPACTION_BREAKER_SKIP_VERSION_BUMP === "1") {
    return {
      ok: true,
      skipped: "COMPACTION_BREAKER_SKIP_VERSION_BUMP=1",
      root,
      base,
      current,
      previous,
      runtime
    };
  }
  return { ok: false, root, base, current, previous, runtime };
}

function main() {
  const result = checkVersionBump({ committedOnly: process.argv.includes("--committed") });
  if (result.skipped) {
    console.log(`version guard: skipped (${result.skipped})`);
    return;
  }
  if (result.ok) {
    if (result.runtime.length > 0) {
      console.log(`version guard: ok (${result.previous} -> ${result.current})`);
    }
    return;
  }
  console.error(
    `version guard: ${result.runtime.length} runtime file(s) changed since ${result.base}, but package.json is still ${result.current}`
  );
  for (const file of result.runtime) console.error(`  ${file}`);
  console.error("");
  console.error("Bump package.json and .codex-plugin/plugin.json, then rerun.");
  process.exitCode = 1;
}

if (import.meta.main) main();
