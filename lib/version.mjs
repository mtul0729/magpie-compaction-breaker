import { readFileSync } from "node:fs";

let cached;

export function pluginVersion() {
  if (cached) return cached;
  try {
    const file = new URL("../package.json", import.meta.url);
    const pkg = JSON.parse(readFileSync(file, "utf8"));
    const version = typeof pkg.version === "string" ? pkg.version.trim() : "";
    cached = version || "unknown";
  } catch {
    cached = "unknown";
  }
  return cached;
}
