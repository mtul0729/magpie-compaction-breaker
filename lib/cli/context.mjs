import { loadState, resolveDataDir, statePath } from "../store.mjs";
import { pluginVersion } from "../version.mjs";

export function createContext() {
  const dir = resolveDataDir({});
  return {
    dir,
    state: loadState(dir),
    stateFile: statePath(dir),
    version: pluginVersion()
  };
}

export function sessions(state) {
  return Object.entries(state.sessions).sort(
    (a, b) => (b[1].lastSeenAt || 0) - (a[1].lastSeenAt || 0)
  );
}
