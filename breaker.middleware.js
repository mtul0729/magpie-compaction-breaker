import { hasMarker, stripMarker } from "./lib/detect.mjs";

export function onRequest(body, ctx) {
  try {
    if (!hasMarker(body)) return body;

    const options = ctx && ctx.options && typeof ctx.options === "object" ? ctx.options : {};
    const mode = options.mode || "observe";

    if (mode === "enforce") {
      // The hook puts the marker on a compaction request only, in this same
      // request, so the marker is the signal. Re-detecting here would depend on
      // the injected note not disturbing the system prompt it matched on.
      if (typeof ctx.reject === "function") {
        const status = Number(options.rejectStatus) || 409;
        const threshold = Number(options.threshold) || 3;
        return ctx.reject(
          status,
          `compaction-breaker: ${threshold}+ fast compactions in a row. Stop this turn, write the checkpoint, and ask the user to resume. Do not retry compaction.`
        );
      }
    }

    stripMarker(body);
    return body;
  } catch (error) {
    console.log("compaction-breaker: fail-open:", error && error.message);
    return;
  }
}
