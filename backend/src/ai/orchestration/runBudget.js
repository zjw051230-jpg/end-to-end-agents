const DEFAULT_RUN_BUDGETS = Object.freeze({
  maxTurns: 20,
  maxExploreTurns: 6,
  maxToolCalls: 40,
  maxRepairRounds: 3,
  maxDurationMs: 300000,
});

function createRunBudget(overrides = {}) {
  const options = { ...DEFAULT_RUN_BUDGETS, ...(overrides || {}) };
  for (const key of Object.keys(DEFAULT_RUN_BUDGETS)) {
    if (!Number.isFinite(options[key]) || options[key] < 0) throw new TypeError(`${key} must be a non-negative number`);
  }
  const nowImpl = typeof overrides?.nowImpl === "function" ? overrides.nowImpl : Date.now;
  const state = { turns: 0, exploreTurns: 0, toolCalls: 0, repairRounds: 0, startedAt: nowImpl(), nowImpl };

  function recordTurn(phase = "coding") {
    state.turns += 1;
    if (phase === "explore") state.exploreTurns += 1;
    return snapshot();
  }
  function recordToolCall() { state.toolCalls += 1; return snapshot(); }
  function recordRepairRound() { state.repairRounds += 1; return snapshot(); }
  function snapshot() {
    return {
      turns: state.turns,
      exploreTurns: state.exploreTurns,
      toolCalls: state.toolCalls,
      repairRounds: state.repairRounds,
      startedAt: state.startedAt,
      elapsedMs: Math.max(0, nowImpl() - state.startedAt),
    };
  }
  function check(phase = "coding") {
    const current = snapshot();
    let reason = null;
    if (current.elapsedMs >= options.maxDurationMs) reason = `Run duration exceeded ${options.maxDurationMs} ms`;
    else if (current.turns >= options.maxTurns) reason = `Run turn budget exceeded (${options.maxTurns})`;
    else if (phase === "explore" && current.exploreTurns >= options.maxExploreTurns) reason = `Explore turn budget exceeded (${options.maxExploreTurns})`;
    else if (current.toolCalls >= options.maxToolCalls) reason = `Tool call budget exceeded (${options.maxToolCalls})`;
    else if (current.repairRounds > options.maxRepairRounds) reason = `Repair round budget exceeded (${options.maxRepairRounds})`;
    return {
      ok: reason === null,
      exhausted: reason !== null,
      code: reason ? "BUDGET_EXHAUSTED" : null,
      reason,
      snapshot: current,
    };
  }

  return { recordTurn, recordToolCall, recordRepairRound, check, snapshot, limits: options };
}

module.exports = { DEFAULT_RUN_BUDGETS, createRunBudget };
