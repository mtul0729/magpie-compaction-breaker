import { listCheckpoints } from "../store.mjs";

export function runCheckpoints({ dir }) {
  for (const file of listCheckpoints(dir)) console.log(file);
  return 0;
}
