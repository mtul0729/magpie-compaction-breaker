import { listCheckpoints } from "../store.mjs";
import { parseArgs } from "./args.mjs";

const USAGE = "usage: breaker checkpoints [--json]";

export function runCheckpoints({ dir }, argv = []) {
  const parsed = parseArgs(argv, { flags: ["json"] });
  if (parsed.error || parsed.positional.length) {
    console.error(parsed.error || USAGE);
    return 2;
  }
  const files = listCheckpoints(dir);
  if (parsed.options.json) {
    console.log(JSON.stringify(files, null, 2));
  } else {
    for (const file of files) console.log(file);
  }
  return 0;
}
