const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { createEventStore } = require("./eventStore");
const { createRunStore } = require("./runStore");
const { TERMINAL_STATUSES } = require("./runReducer");
const { createWorkspaceManager } = require("../ai/workspace/workspaceManager");

const COMMIT_ELIGIBLE_STATUSES = Object.freeze(["verified", "awaiting_delivery_approval"]);

function createRunController({
  projectRoot = path.resolve(__dirname, "../../.."),
  runsDir = path.join(projectRoot, ".ai-runs"),
  eventStore = createEventStore({ runsDir }),
  runStore = createRunStore({ runsDir, eventStore }),
  verifyWorkspace,
  executeRun = async (context) => {
    context.emit("run.stalled", {
      error: {
        code: "EXECUTOR_NOT_CONFIGURED",
        message: "No autonomous run executor is configured",
      },
    });
  },
} = {}) {
  const controllers = new Map();
  const pendingApprovals = new Map();
  const activeRuns = new Set();
  const completions = new Map();
  const cancellationEvents = new Set();
  const ownershipVerifier = verifyWorkspace || createWorkspaceManager({ projectRoot }).verifyWorkspaceOwnership;

  function appendAndReduce(runId, type, payload = {}) {
    eventStore.append(runId, type, payload);
    return runStore.replayFromEvents(runId);
  }

  function startRun({
    requirement,
    taskMode = "software_delivery",
    targetPath,
    targetKind,
    requirePlanApproval = true,
    requireDeliveryApproval = true,
    metadata = {},
    parentRunId,
    ...requestOptions
  } = {}) {
    if (!requirement || !String(requirement).trim()) {
      throw httpError(400, "requirement is required", "REQUIREMENT_REQUIRED");
    }
    const runId = createRunId();
    const controller = new AbortController();
    controllers.set(runId, controller);
    const request = {
      requirement: String(requirement),
      taskMode,
      ...(Object.hasOwn(arguments[0] || {}, "targetPath") ? { targetPath } : {}),
      ...(Object.hasOwn(arguments[0] || {}, "targetKind") ? { targetKind } : {}),
      requirePlanApproval,
      requireDeliveryApproval,
      metadata,
      ...requestOptions,
    };
    const durableWritablePrefixes = request.writablePrefixes == null ? null
      : Array.isArray(request.writablePrefixes) ? request.writablePrefixes.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim()) : [];
    const createdPayload = {
      requirement: request.requirement,
      taskMode,
      requirePlanApproval,
      requireDeliveryApproval,
      reviewGeneration: 1,
      writablePrefixes: durableWritablePrefixes,
      targetId: metadata?.targetId || (typeof targetPath === "string" ? targetPath : null),
      ...(Object.hasOwn(arguments[0] || {}, "targetPath") ? { targetPath } : {}),
      ...(Object.hasOwn(arguments[0] || {}, "targetKind") ? { targetKind } : {}),
      request: { requirement: request.requirement, targetPath: request.targetPath, targetKind: request.targetKind, requirePlanApproval, requireDeliveryApproval },
      metadata: { ...(metadata || {}), requestSettings: { targetPath, targetKind, requirePlanApproval, requireDeliveryApproval, writablePrefixes: durableWritablePrefixes } },
      ...(parentRunId ? { parentRunId } : {}),
    };

    eventStore.append(runId, "run.created", createdPayload);
    const initialSnapshot = runStore.replayFromEvents(runId);

    activeRuns.add(runId);
    const context = createExecutionContext(runId, request, controller);
    const completion = new Promise((resolve) => setImmediate(resolve))
      .then(() => executeRun(context))
      .catch((error) => {
        if (controller.signal.aborted || error?.code === "RUN_CANCELLED") return;
        const current = runStore.get(runId);
        if (current && !isTerminal(current.status)) {
          appendAndReduce(runId, "run.failed", {
            error: { message: error?.message || String(error), code: error?.code || "RUN_EXECUTION_FAILED" },
          });
        }
      })
      .finally(() => {
        if (controllers.get(runId) === controller) {
          activeRuns.delete(runId);
          controllers.delete(runId);
        }
      });
    completions.set(runId, completion);
    completion.finally(() => { if (completions.get(runId) === completion) completions.delete(runId); });
    return initialSnapshot;
  }

  function continueRun(runId, { instruction } = {}) {
    const snapshot = runStore.get(runId);
    if (!snapshot) throw httpError(404, "run not found", "RUN_NOT_FOUND");
    if (typeof instruction !== "string" || !instruction.trim() || instruction.trim().length > 4000) {
      throw httpError(400, "instruction must be a non-empty string of at most 4000 characters", "INVALID_FOLLOWUP");
    }
    const trimmed = instruction.trim();
    const parkedDelivery = pendingApprovals.get(runId)?.gate === "delivery";
    if ((!parkedDelivery && (activeRuns.has(runId) || controllers.has(runId)))
      || !["verified", "awaiting_delivery_approval", "failed", "stalled"].includes(snapshot.status)) {
      throw httpError(409, "Run is not eligible for follow-up", "RUN_NOT_FOLLOWUP_ELIGIBLE");
    }
    if (!snapshot.workspace?.workspacePath || !fs.existsSync(snapshot.workspace.workspacePath)) {
      throw httpError(409, "Run workspace is unavailable", "WORKSPACE_UNAVAILABLE");
    }

    if (snapshot.writablePrefixes === undefined) {
      throw httpError(409, "Run write scope provenance is unavailable", "WORKSPACE_UNAVAILABLE");
    }
    try { ownershipVerifier({ runId, workspace: snapshot.workspace }); }
    catch { throw httpError(409, "Run workspace ownership is invalid", "WORKSPACE_UNAVAILABLE"); }

    // Persist the accepted turn before retiring a parked delivery waiter.
    const updatedSnapshot = appendAndReduce(runId, "run.followup", { instruction: trimmed });

    const pending = pendingApprovals.get(runId);
    if (pending?.gate === "delivery") {
      pendingApprovals.delete(runId);
      pending.deferred.resolve({ decision: "superseded" });
    }

    const controller = new AbortController();
    controllers.set(runId, controller);
    activeRuns.add(runId);
    const request = {
      requirement: snapshot.requirement,
      targetPath: snapshot.targetPath,
      targetKind: snapshot.targetKind,
      writablePrefixes: snapshot.writablePrefixes,
      requirePlanApproval: snapshot.requirePlanApproval,
      requireDeliveryApproval: snapshot.requireDeliveryApproval,
      taskMode: snapshot.taskMode,
      metadata: snapshot.metadata || {},
      followupInstruction: trimmed,
      existingWorkspace: snapshot.workspace,
      previousPlan: snapshot.plan,
      previousMessages: updatedSnapshot.messages,
    };
    const context = createExecutionContext(runId, request, controller);
    const completion = new Promise((resolve) => setImmediate(resolve))
      .then(() => executeRun(context))
      .catch((error) => {
        if (controller.signal.aborted || error?.code === "RUN_CANCELLED") return;
        const current = runStore.get(runId);
        if (current && !isTerminal(current.status)) {
          appendAndReduce(runId, "run.failed", {
            error: { message: error?.message || String(error), code: error?.code || "RUN_EXECUTION_FAILED" },
          });
        }
      })
      .finally(() => {
        if (controllers.get(runId) === controller) {
          activeRuns.delete(runId);
          controllers.delete(runId);
        }
      });
    completions.set(runId, completion);
    completion.finally(() => { if (completions.get(runId) === completion) completions.delete(runId); });
    return updatedSnapshot;
  }

  function createExecutionContext(runId, request, controller) {
    const signal = controller.signal;

    function canWrite() {
      const snapshot = runStore.get(runId);
      return !signal.aborted && snapshot && !isTerminal(snapshot.status);
    }

    function emit(type, payload = {}) {
      if (!canWrite()) return null;
      if (type === "run.committed") {
        throw httpError(409, "Delivery commits must use commitDelivery", "COMMIT_DELIVERY_REQUIRED");
      }
      return appendAndReduce(runId, type, payload);
    }

    function writeArtifact(name, content) {
      if (!canWrite()) return null;
      const artifact = eventStore.writeArtifact(runId, name, content);
      emit("artifact.written", { artifact });
      return artifact;
    }

    async function waitForApproval(gate, { patchHash, summary } = {}) {
      if (signal.aborted) throw cancelledError();
      const snapshot = runStore.get(runId);
      if (!snapshot || isTerminal(snapshot.status)) throw cancelledError();
      if (pendingApprovals.has(runId)) {
        throw httpError(409, "An approval gate is already pending", "APPROVAL_ALREADY_PENDING");
      }

      const deferred = createDeferred();
      const abortListener = () => deferred.reject(cancelledError());
      pendingApprovals.set(runId, { gate, deferred });
      signal.addEventListener("abort", abortListener, { once: true });
      try {
        emit("approval.requested", { gate, patchHash: patchHash || null, summary,
          ...(gate === "delivery" ? { reviewGeneration: snapshot.reviewGeneration || 1 } : {}) });
        return await deferred.promise;
      } finally {
        signal.removeEventListener("abort", abortListener);
        if (pendingApprovals.get(runId)?.deferred === deferred) pendingApprovals.delete(runId);
      }
    }

    return {
      runId,
      request,
      signal,
      emit,
      writeArtifact,
      getSnapshot: () => runStore.get(runId),
      waitForApproval,
    };
  }

  function approveRun(runId, {
    gate,
    decision = "approve",
    editedPlan,
    expectedPatchHash,
    reviewGeneration,
    reason,
  } = {}) {
    const snapshot = runStore.get(runId);
    if (!snapshot) throw httpError(404, "run not found", "RUN_NOT_FOUND");
    if (gate !== "plan" && gate !== "delivery") throw httpError(400, "gate must be 'plan' or 'delivery'", "INVALID_APPROVAL_GATE");
    if (!["approve", "edit", "reject"].includes(decision)) throw httpError(400, "Invalid approval decision", "INVALID_APPROVAL_DECISION");

    const activePending = pendingApprovals.get(runId);
    if (gate === "plan" && snapshot.pendingGate?.gate === "plan"
      && (!activePending || activePending.gate !== "plan")) {
      throw httpError(409, "The plan executor is no longer available; rerun to start a fresh execution", "PLAN_EXECUTOR_UNAVAILABLE");
    }

    const onDemandDeliveryApproval = gate === "delivery" && snapshot.status === "verified";
    if (onDemandDeliveryApproval && decision !== "approve") {
      throw httpError(409, "Only an explicit approval is available for a verified run", "APPROVAL_NOT_PENDING");
    }

    const previousApproval = snapshot.approvals?.[gate];
    const activeGeneration = Number(snapshot.reviewGeneration || 1);
    if (gate === "delivery" && reviewGeneration !== undefined && Number(reviewGeneration) !== activeGeneration) {
      throw httpError(409, "The delivery review has been superseded", "STALE_REVIEW_GENERATION");
    }
    if (previousApproval && snapshot.pendingGate?.gate !== gate
      && (expectedPatchHash === undefined || previousApproval.patchHash === expectedPatchHash)
      && (gate !== "delivery" || (Number(previousApproval.reviewGeneration || 1) === activeGeneration
        && (reviewGeneration === undefined || Number(previousApproval.reviewGeneration || 1) === Number(reviewGeneration))))) {
      return { run: snapshot, idempotent: true, status: "already_approved" };
    }
    if (snapshot.pendingGate?.gate !== gate && !onDemandDeliveryApproval) {
      throw httpError(409, "Approval is not pending for this gate", "APPROVAL_NOT_PENDING");
    }

    const currentPatchHash = snapshot.patchSummary?.patchHash || snapshot.pendingGate?.patchHash || null;
    const expectedHashRequired = gate === "delivery";
    if ((expectedPatchHash !== undefined || expectedHashRequired)
      && (!expectedPatchHash || expectedPatchHash !== currentPatchHash)) {
      throw httpError(409, "The patch has changed since approval was requested", "STALE_PATCH_HASH");
    }

    const payload = {
      gate,
      decision,
      ...(expectedPatchHash ? { patchHash: expectedPatchHash } : {}),
      ...(gate === "delivery" ? { reviewGeneration: activeGeneration } : {}),
      ...(editedPlan !== undefined ? { editedPlan } : {}),
      ...(reason ? { reason } : {}),
    };
    if (decision === "reject") {
      appendAndReduce(runId, "approval.rejected", { ...payload, reason: reason || "Approval rejected" });
    } else {
      appendAndReduce(runId, "approval.granted", payload);
    }

    const pending = pendingApprovals.get(runId);
    if (pending?.gate === gate) {
      pending.deferred.resolve({
        decision,
        editedPlan,
        reason,
        patchHash: expectedPatchHash || snapshot.pendingGate?.patchHash || null,
        ...(gate === "delivery" ? { reviewGeneration: activeGeneration } : {}),
      });
    }
    return { run: runStore.get(runId), idempotent: false };
  }

  function commitDelivery(runId, deliveryPayload) {
    const snapshot = runStore.get(runId);
    if (!snapshot) throw httpError(404, "run not found", "RUN_NOT_FOUND");
    if (!COMMIT_ELIGIBLE_STATUSES.includes(snapshot.status) || isTerminal(snapshot.status)) {
      throw httpError(409, "Run is not eligible for delivery commit", "RUN_NOT_COMMIT_ELIGIBLE");
    }
    return appendAndReduce(runId, "run.committed", { delivery: deliveryPayload });
  }

  function cancelRun(runId, { reason = "Cancelled by user" } = {}) {
    const snapshot = runStore.get(runId);
    if (!snapshot) throw httpError(404, "run not found", "RUN_NOT_FOUND");
    if (isTerminal(snapshot.status)) return { run: snapshot, idempotent: true };

    controllers.get(runId)?.abort();
    if (!cancellationEvents.has(runId)) {
      cancellationEvents.add(runId);
      appendAndReduce(runId, "run.cancelled", { reason });
    }
    const pending = pendingApprovals.get(runId);
    if (pending) pending.deferred.reject(cancelledError());
    return { run: runStore.get(runId), idempotent: false };
  }

  function rerun(runId, overrides = {}) {
    const historical = runStore.get(runId);
    if (!historical) throw httpError(404, "run not found", "RUN_NOT_FOUND");
    const {
      requirement = historical.requirement,
      taskMode = historical.taskMode,
      targetPath = historical.targetPath,
      targetKind = historical.targetKind ?? historical.request?.targetKind,
      requirePlanApproval = historical.requirePlanApproval,
      requireDeliveryApproval = historical.requireDeliveryApproval,
      metadata = historical.metadata || {},
    } = overrides;
    return startRun({
      ...overrides,
      requirement,
      taskMode,
      targetPath,
      targetKind,
      requirePlanApproval,
      requireDeliveryApproval,
      metadata,
      parentRunId: runId,
    });
  }

  function isActive(runId) {
    return activeRuns.has(runId);
  }

  function waitForIdle(runId) {
    return completions.get(runId) || Promise.resolve();
  }

  function getRun(runId) {
    return runStore.get(runId);
  }

  function listRuns() {
    return runStore.list();
  }

  function recoverInterruptedRuns() {
    return runStore.recoverInterruptedRuns();
  }

  return {
    startRun,
    continueRun,
    approveRun,
    commitDelivery,
    cancelRun,
    rerun,
    isActive,
    waitForIdle,
    getRun,
    listRuns,
    recoverInterruptedRuns,
    eventStore,
    runStore,
  };
}

function createRunId() {
  return "run-" + Date.now() + "-" + crypto.randomBytes(3).toString("hex");
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function isTerminal(status) {
  return TERMINAL_STATUSES.includes(status);
}

function cancelledError() {
  const error = new Error("Run was cancelled");
  error.code = "RUN_CANCELLED";
  return error;
}

function httpError(statusCode, message, code) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

module.exports = { createRunController };
