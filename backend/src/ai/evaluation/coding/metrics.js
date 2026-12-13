function aggregateEvalMetrics({ results = [], mode = "scripted", model = "unknown" } = {}) {
  if (!Array.isArray(results)) throw new TypeError("results must be an array");
  if (mode !== "scripted" && mode !== "live") throw new TypeError('mode must be "scripted" or "live"');

  const taskCount = results.length;
  const verifiedCount = results.filter(isVerified).length;
  const acceptedCount = results.filter(isAccepted).length;
  const regressionFailureCount = results.filter((result) => hasRegressionResult(result) && !isRegressionPassed(result)).length;
  const passedCount = results.filter((result) => isVerified(result) && isAccepted(result) && isRegressionPassed(result)).length;
  const firstPatchPassCount = results.filter((result) => isTaskPassed(result) && repairRounds(result) === 0).length;
  const repairTriggeredCount = results.filter((result) => repairRounds(result) > 0).length;
  const repairSuccessCount = results.filter((result) => repairRounds(result) > 0 && isTaskPassed(result)).length;
  const latencies = results.map(resultLatency).filter(Number.isFinite).sort((left, right) => left - right);
  const totalLatencyMs = latencies.reduce((sum, latency) => sum + latency, 0);
  const usage = results.map((result) => result?.usage || {});
  const totalTokens = usage.reduce((sum, item) => sum + number(item.totalTokens ?? item.total_tokens), 0);
  const cachedTokens = usage.reduce((sum, item) => sum + number(item.cachedTokens ?? item.cached_tokens), 0);
  const totalTurns = usage.reduce((sum, item) => sum + number(item.turns), 0);
  const totalToolCalls = usage.reduce((sum, item) => sum + number(item.toolCalls ?? item.tool_calls), 0);
  const passAt1 = {
    ratio: taskCount === 0 ? 0 : passedCount / taskCount,
    numerator: passedCount,
    denominator: taskCount,
  };

  return {
    mode,
    model: String(model || "unknown"),
    taskCount,
    verifiedCount,
    acceptedCount,
    passedCount,
    passAt1,
    firstPatchPassCount,
    repairTriggeredCount,
    repairSuccessCount,
    regressionFailureCount,
    medianLatencyMs: median(latencies),
    totalLatencyMs,
    totalTokens,
    cachedTokens,
    tokensPerSuccess: passedCount === 0 ? 0 : totalTokens / passedCount,
    avgTurns: taskCount === 0 ? 0 : totalTurns / taskCount,
    avgToolCalls: taskCount === 0 ? 0 : totalToolCalls / taskCount,
  };
}

function isVerified(result) {
  return result?.verified === true || result?.status === "verified";
}

function isAccepted(result) {
  return result?.accepted === true || result?.hiddenAcceptance?.passed === true;
}

function hasRegressionResult(result) {
  return result?.publicRegression !== undefined
    || result?.publicVerification !== undefined
    || result?.regressionPassed !== undefined;
}

function isRegressionPassed(result) {
  if (result?.publicRegression && typeof result.publicRegression.passed === "boolean") return result.publicRegression.passed;
  if (result?.publicVerification && typeof result.publicVerification.passed === "boolean") return result.publicVerification.passed;
  return result?.regressionPassed === true;
}

function isTaskPassed(result) {
  return isVerified(result) && isAccepted(result) && isRegressionPassed(result);
}

function repairRounds(result) {
  return number(result?.repairRounds);
}

function resultLatency(result) {
  const latency = Number(result?.durationMs ?? result?.usage?.latencyMs);
  return Number.isFinite(latency) && latency >= 0 ? latency : 0;
}

function median(values) {
  if (values.length === 0) return 0;
  const middle = Math.floor(values.length / 2);
  return values.length % 2 === 1 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

function number(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

module.exports = { aggregateEvalMetrics };
