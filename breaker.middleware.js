import { hasMarker, stripMarker } from "./lib/detect.mjs";

export function onRequest(body, ctx) {
  try {
    if (!hasMarker(body)) return body;

    const options = ctx && ctx.options && typeof ctx.options === "object" ? ctx.options : {};
    const mode = options.mode || "enforce";

    if (mode === "enforce") {
      // The hook puts the marker on a compaction request only, in this same
      // request, so the marker is the signal. Re-detecting here would depend on
      // the injected note not disturbing the system prompt it matched on.
      if (typeof ctx.reject === "function") {
        const status = Number(options.rejectStatus) || 409;
        const warnThreshold = Number(options.warnThreshold ?? options.threshold) || 3;
        const blockThreshold = Number(options.blockThreshold) || 5;
        return ctx.reject(
          status,
          `compaction-breaker: ${warnThreshold} fast compactions triggered a warning, and this session reached ${blockThreshold} before recovering. Stop this turn, fill in the checkpoint, and ask the user to resume. Do not retry compaction.`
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
