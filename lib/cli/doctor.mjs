import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readEvents } from "../store.mjs";
import { parseArgs } from "./args.mjs";
import { sessions } from "./context.mjs";

const USAGE = "usage: breaker doctor [--json]";
const PLUGIN_NAME = "magpie-compaction-breaker";
const HOOK_FILES = ["codex-precompact.cmd", "codex-sessionstart.cmd", "codex-promptsubmit.cmd"];

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function configHome() {
  return process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
}

function codexHome() {
  return process.env.CODEX_HOME || join(homedir(), ".codex");
}

function hookCommands(document) {
  const commands = [];
  for (const groups of Object.values(document?.hooks || {})) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      for (const hook of group?.hooks || []) {
        if (typeof hook?.command === "string") commands.push(hook.command);
      }
    }
  }
  return commands;
}

function addCheck(checks, id, status, message) {
  checks.push({ id, status, message });
}

export function runDoctor({ dir, state, stateFile, version }, argv = []) {
  const parsed = parseArgs(argv, { flags: ["json"] });
  if (parsed.error || parsed.positional.length) {
    console.error(parsed.error || USAGE);
    return 2;
  }

  const checks = [];
  const sessionRows = sessions(state);
  const events = readEvents(dir);
  addCheck(checks, "cli-version", "ok", `CLI version ${version}`);
  addCheck(
    checks,
    "state",
    existsSync(stateFile) ? "ok" : "warn",
    existsSync(stateFile)
      ? `${stateFile} (${sessionRows.length} sessions, ${events.length} events)`
      : `${stateFile} does not exist yet`
  );

  const libraryRoot = join(configHome(), "magpie", "library", "plugins", PLUGIN_NAME);
  const libraryPackage = readJson(join(libraryRoot, "package.json"));
  const libraryManifest = readJson(join(libraryRoot, ".codex-plugin", "plugin.json"));
  if (!libraryPackage) {
    addCheck(checks, "library", "warn", `library copy not installed at ${libraryRoot}`);
  } else {
    const problems = [];
    if (libraryPackage.version !== version) {
      problems.push(`package ${libraryPackage.version} != CLI ${version}`);
    }
    if (!libraryManifest) {
      problems.push("plugin manifest missing");
    } else if (libraryManifest.version !== libraryPackage.version) {
      problems.push(`manifest ${libraryManifest.version} != package ${libraryPackage.version}`);
    }
    addCheck(
      checks,
      "library",
      problems.length ? "error" : "ok",
      problems.length ? problems.join("; ") : `library copy ${libraryPackage.version} matches`
    );
  }

  const hooksFile = join(codexHome(), "hooks.json");
  if (!existsSync(hooksFile)) {
    addCheck(checks, "codex-hooks", "warn", `${hooksFile} does not exist`);
  } else {
    const document = readJson(hooksFile);
    if (!document) {
      addCheck(checks, "codex-hooks", "error", `${hooksFile} is not valid JSON`);
    } else {
      const commands = hookCommands(document);
      const missing = HOOK_FILES.filter(
        (name) => !commands.some((command) => command.includes(name))
      );
      addCheck(
        checks,
        "codex-hooks",
        missing.length ? "warn" : "ok",
        missing.length ? `missing ${missing.join(", ")}` : "all codex hooks installed"
      );
    }
  }

  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const stale = sessionRows.filter(([, session]) => !session.lastSeenAt || session.lastSeenAt < cutoff);
  addCheck(
    checks,
    "stale-sessions",
    stale.length ? "warn" : "ok",
    stale.length ? `${stale.length} sessions older than 7 days` : "no stale sessions"
  );

  const errors = checks.filter((check) => check.status === "error").length;
  const warnings = checks.filter((check) => check.status === "warn").length;
  const result = {
    ok: errors === 0,
    dataDir: dir,
    version,
    errors,
    warnings,
    checks
  };
  if (parsed.options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    for (const check of checks) console.log(`[${check.status}] ${check.id}: ${check.message}`);
    console.log(`doctor: ${errors} error(s), ${warnings} warning(s)`);
  }
  return errors ? 1 : 0;
}
