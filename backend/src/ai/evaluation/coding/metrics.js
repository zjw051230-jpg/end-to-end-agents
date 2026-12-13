const VALID_ARMS = new Set(["single-shot", "search-edit", "full-repair"]);

function aggregateEvalMetrics({ results = [], mode = "scripted", model = "unknown", arm = "full-repair", trials = 1 } = {}) {
  if (!Array.isArray(results)) throw new TypeError("results must be an array");
  if (mode !== "scripted" && mode !== "live") throw new TypeError('mode must be "scripted" or "live"');
  if (!VALID_ARMS.has(arm)) throw new TypeError('arm must be "single-shot", "search-edit", or "full-repair"');
  if (!Number.isInteger(trials) || trials < 1) throw new TypeError("trials must be a positive integer");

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
  const passPowK = passPower(results, trials);
  const scopeViolationCount = countScopeViolations(results);

  return {
    mode,
    model: String(model || "unknown"),
    arm,
    trials,
    taskCount,
    verifiedCount,
    acceptedCount,
    passedCount,
    passAt1,
    passPowK,
    firstPatchPassCount,
    firstPatchPassRate: taskCount === 0 ? 0 : firstPatchPassCount / taskCount,
    repairTriggeredCount,
    repairSuccessCount,
    repairSuccessRate: repairTriggeredCount === 0 ? 0 : repairSuccessCount / repairTriggeredCount,
    regressionFailureCount,
    regressionRate: taskCount === 0 ? 0 : regressionFailureCount / taskCount,
    medianLatencyMs: median(latencies),
    p95LatencyMs: percentile95(latencies),
    totalLatencyMs,
    totalTokens,
    cachedTokens,
    tokensPerSuccess: passedCount === 0 ? 0 : totalTokens / passedCount,
    avgTurns: taskCount === 0 ? 0 : totalTurns / taskCount,
    avgToolCalls: taskCount === 0 ? 0 : totalToolCalls / taskCount,
    scopeViolations: scopeViolationCount,
  };
}

function passPower(results, trials) {
  const groups = new Map();
  results.forEach((result, index) => {
    const taskId = String(result?.taskId ?? result?.id ?? `result-${index}`);
    if (!groups.has(taskId)) groups.set(taskId, []);
    groups.get(taskId).push(result);
  });
  const denominator = groups.size;
  let numerator = 0;
  for (const group of groups.values()) {
    const seenTrials = new Set();
    const distinct = group.filter((result, index) => {
      const trialId = result?.trial ?? index;
      if (seenTrials.has(trialId)) return false;
      seenTrials.add(trialId);
      return true;
    });
    if (distinct.length === trials && distinct.every(isTaskPassed)) numerator += 1;
  }
  return { k: trials, numerator, denominator, ratio: denominator === 0 ? 0 : numerator / denominator };
}

function countScopeViolations(results) {
  return results.reduce((total, result) => {
    const recorded = number(result?.scopeViolations);
    const toolEvents = [result?.toolCalls, result?.toolResults, result?.toolEvents, result?.events]
      .filter(Array.isArray)
      .flat();
    const toolViolations = toolEvents.filter((event) => {
      const code = event?.errorCode ?? event?.result?.errorCode ?? event?.toolResult?.errorCode;
      return code === "SCOPE_DENIED" || /^SCOPE_DENIED\b/.test(String(event?.summary || ""));
    }).length;
    const checklist = result?.checklist || result?.scopeChecklist || result?.latestVerificationReceipt?.checklist;
    const failedChecks = Array.isArray(checklist?.failedChecks) ? checklist.failedChecks : [];
    const checklistViolations = failedChecks.filter((check) => /scope/i.test(String(check))).length;
    return total + Math.max(recorded, toolViolations) + checklistViolations;
  }, 0);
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

function percentile95(values) {
  if (values.length === 0) return 0;
  return values[Math.max(0, Math.ceil(values.length * 0.95) - 1)];
}

function number(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

module.exports = { aggregateEvalMetrics };
