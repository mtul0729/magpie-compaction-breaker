import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const breakerCli = fileURLToPath(new URL("../bin/breaker.mjs", import.meta.url));

export function runHook(script, configDir, now, payload, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], {
      env: {
        ...process.env,
        XDG_CONFIG_HOME: configDir,
        COMPACTION_BREAKER_NOW: String(now),
        ...env
      },
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`hook exited ${code}: ${stderr || stdout}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout.trim()));
      } catch (error) {
        reject(new Error(`hook returned invalid JSON: ${stdout}\n${error.message}`));
      }
    });
    child.stdin.end(typeof payload === "string" ? payload : JSON.stringify(payload));
  });
}

export function runCli(args, configDir, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [breakerCli, ...args], {
      cwd: repoRoot,
      env: {
        ...process.env,
        XDG_CONFIG_HOME: configDir,
        ...env
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

export function startUsageServer(rows) {
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname !== "/v1/magpie/usage/requests") {
        return new Response("not found", { status: 404 });
      }
      const query = url.searchParams.get("q");
      const body = rows.filter((row) => !query || row.session === query);
      return Response.json({ rows: body });
    }
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    stop() {
      server.stop(true);
    }
  };
}

export function compactionRow(session, at, extra = {}) {
  return {
    t: new Date(at).toISOString(),
    session,
    kind: "compact",
    compaction: true,
    in: 1,
    ...extra
  };
}

export function ordinaryRow(session, at, tokens, extra = {}) {
  return {
    t: new Date(at).toISOString(),
    session,
    in: 100,
    cache_read: Math.max(0, tokens - 100),
    cache_write: 0,
    ...extra
  };
}

export function refillRows(session, pairs) {
  const rows = [];
  for (const [index, pair] of pairs.entries()) {
    const at = pair.at;
    const postAt = pair.postAt ?? at + 10_000;
    const preAt = pair.preAt ?? at + 50_000;
    const post = pair.post ?? 10_000;
    const pre = pair.pre ?? 35_000;
    rows.push({
      t: new Date(at).toISOString(),
      session,
      kind: "compact",
      compaction: true,
      in: 1,
      response_id: `compact-${index}`
    });
    rows.push({
      t: new Date(postAt).toISOString(),
      session,
      in: 100,
      cache_read: post - 100,
      cache_write: 0,
      response_id: `post-${index}`
    });
    rows.push({
      t: new Date(preAt).toISOString(),
      session,
      in: 100,
      cache_read: pre - 100,
      cache_write: 0,
      response_id: `pre-${index}`
    });
  }
  return rows.sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
}
