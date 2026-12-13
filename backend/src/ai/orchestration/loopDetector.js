function createLoopDetector({ repeatThreshold = 3, errorCycleThreshold = 3 } = {}) {
  const callCounts = new Map();
  const errorCounts = new Map();
  const detectionCounts = new Map();
  const patchHashes = [];

  function detect(key, kind, detail, directive) {
    const count = (detectionCounts.get(key) || 0) + 1;
    detectionCounts.set(key, count);
    return {
      status: count === 1 ? "warn" : "stall",
      kind,
      detail,
      ...(count === 1 ? { directive } : {}),
    };
  }

  function recordToolCall({ toolName, args, canonicalArgsJson, workspaceVersion = 0, result } = {}) {
    const canonical = canonicalArgsJson || canonicalize(args || {});
    const key = `${toolName}\n${canonical}\n${workspaceVersion}`;
    const count = (callCounts.get(key) || 0) + 1;
    callCounts.set(key, count);
    if (count >= repeatThreshold) {
      const detection = detect(`call:${key}`, "repeated_call", `${toolName} was called ${count} times with identical arguments and workspace version ${workspaceVersion}.`, "Change approach, arguments, or make a real workspace change before repeating this call.");
      if (detection.status === "stall") return detection;
      return detection;
    }
    if (result && result.ok === false) return recordError(result, { workspaceVersion });
    return null;
  }

  function recordError(error, { workspaceVersion = 0 } = {}) {
    const signature = normalizeFailure(error);
    if (!signature) return null;
    const progress = patchHashes.at(-1) || `workspace-version:${workspaceVersion}`;
    const key = `${signature}\n${progress}`;
    const count = (errorCounts.get(key) || 0) + 1;
    errorCounts.set(key, count);
    if (count < errorCycleThreshold) return null;
    return detect(`error:${key}`, "error_cycle", `The same failure repeated ${count} times without patch progress: ${signature}.`, "Use the latest error details to choose a different fix, then verify the change.");
  }

  function recordVerification(receipt, { workspaceVersion = 0 } = {}) {
    if (!receipt || receipt.passed) return null;
    return recordError({
      errorCode: receipt.failureReason || "VERIFICATION_FAILED",
      message: `${receipt.profileId || "verification"}: ${receipt.testsFailed || 0} failing test(s)`,
    }, { workspaceVersion });
  }

  function recordPatchHash(patchHash) {
    if (typeof patchHash !== "string" || !patchHash) return null;
    patchHashes.push(patchHash);
    if (patchHashes.length < 4) return null;
    const recent = patchHashes.slice(-4);
    if (recent[0] !== recent[2] || recent[1] !== recent[3] || recent[0] === recent[1]) return null;
    const pair = [recent[0], recent[1]].sort().join("|");
    return detect(`oscillation:${pair}`, "diff_oscillation", "Workspace patch state is alternating between two earlier states.", "Break the edit cycle by inspecting the current diff and making a different, stable change.");
  }

  return { recordToolCall, recordError, recordVerification, recordPatchHash };
}

function canonicalize(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  if (!value || typeof value !== "object") return JSON.stringify(value);
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`).join(",")}}`;
}

function normalizeFailure(error) {
  if (!error || typeof error !== "object") return "";
  const code = String(error.errorCode || error.code || error.failureReason || "").toUpperCase().replace(/[^A-Z0-9_]+/g, "_");
  const message = String(error.message || "").toLowerCase().replace(/\b\d+\b/g, "#").replace(/\s+/g, " ").trim().slice(0, 180);
  return code || message ? `${code}:${message}` : "";
}

module.exports = { createLoopDetector };
