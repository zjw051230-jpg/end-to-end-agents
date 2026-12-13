const RUN_STATUSES = Object.freeze([
  "queued",
  "preview_ready",
  "awaiting_plan_approval",
  "running",
  "verifying",
  "repairing",
  "verified",
  "awaiting_delivery_approval",
  "committed",
  "pr_created",
  "failed",
  "stalled",
  "cancelled",
  "interrupted",
]);

const TERMINAL_STATUSES = Object.freeze([
  "committed",
  "pr_created",
  "failed",
  "stalled",
  "cancelled",
  "interrupted",
]);

function reduceRunEvents(events = []) {
  let run = null;
  for (const event of events) {
    if (!event || typeof event.type !== "string") continue;
    const payload = event.payload && typeof event.payload === "object" ? event.payload : {};
    run = reduceEvent(run, event, payload);
  }
  return run ? { ...run, lastSeq: events.length ? events[events.length - 1].seq : 0 } : run;
}

function reduceEvent(current, event, payload) {
  const timestamp = event.timestamp;
  switch (event.type) {
    case "run.created":
      return {
        id: event.runId,
        kind: "coding_run",
        taskMode: payload.taskMode || "software_delivery",
        requirement: payload.requirement || "",
        createdAt: timestamp,
        status: "queued",
        requirePlanApproval: payload.requirePlanApproval !== false,
        requireDeliveryApproval: payload.requireDeliveryApproval !== false,
        targetId: payload.targetId || null,
        usage: emptyUsage(),
        artifacts: [],
        approvals: {},
        timeline: [],
        ...(payload.targetPath ? { targetPath: payload.targetPath } : {}),
        ...(payload.metadata && typeof payload.metadata === "object" ? { metadata: payload.metadata } : {}),
        ...(payload.parentRunId ? { parentRunId: payload.parentRunId } : {}),
      };
    case "workspace.ready":
      return current ? { ...current, workspace: payload.workspace || payload, status: "running" } : current;
    case "baseline.completed":
      return current ? { ...current, baselineReceipt: payload.receipt || payload } : current;
    case "plan.created":
      return current ? { ...current, plan: payload.plan || payload } : current;
    case "approval.requested": {
      if (!current) return current;
      const gate = payload.gate;
      return {
        ...current,
        pendingGate: { gate, requestedAt: timestamp, patchHash: payload.patchHash || null },
        status: gate === "delivery" ? "awaiting_delivery_approval" : "awaiting_plan_approval",
      };
    }
    case "approval.granted": {
      if (!current) return current;
      const gate = payload.gate;
      const approval = {
        gate,
        decision: payload.decision || "approve",
        approvedAt: timestamp,
        patchHash: payload.patchHash || current.pendingGate?.patchHash || null,
        ...(payload.editedPlan !== undefined ? { editedPlan: payload.editedPlan } : {}),
      };
      return {
        ...current,
        approvals: { ...current.approvals, [gate]: approval },
        pendingGate: null,
        ...(payload.editedPlan !== undefined ? { plan: payload.editedPlan } : {}),
        status: gate === "delivery" ? "verified" : "running",
      };
    }
    case "approval.rejected":
      if (!current) return current;
      return {
        ...current,
        pendingGate: null,
        status: payload.status === "failed" ? "failed" : "cancelled",
        error: toError(payload.error || payload.reason || "Approval rejected", payload.code),
      };
    case "model.completed":
      if (!current) return current;
      return {
        ...current,
        usage: addUsage(current.usage, {
          ...(payload.usage || payload),
          latencyMs: payload.latencyMs ?? payload.usage?.latencyMs ?? 0,
        }),
      };
    case "tool.started":
    case "tool.completed":
      if (!current) return current;
      return applyToolEvent(current, event.type, payload, timestamp, event.seq);
    case "patch.updated": {
      if (!current) return current;
      const approvals = { ...current.approvals };
      if (approvals.delivery?.patchHash !== payload.patchHash) delete approvals.delivery;
      return {
        ...current,
        approvals,
        patchSummary: {
          patchHash: payload.patchHash || null,
          changedFiles: payload.changedFiles || [],
          additions: number(payload.additions),
          deletions: number(payload.deletions),
        },
      };
    }
    case "verification.started":
      return current ? { ...current, status: "verifying" } : current;
    case "verification.completed":
      return current ? { ...current, latestVerificationReceipt: payload.receipt || payload } : current;
    case "repair.started":
      return current ? { ...current, status: "repairing", repairRounds: (current.repairRounds || 0) + 1 } : current;
    case "artifact.written":
      if (!current) return current;
      return { ...current, artifacts: upsertArtifact(current.artifacts, payload.artifact || payload) };
    case "run.verified":
      return current ? {
        ...current,
        status: "verified",
        verificationReceipt: payload.verificationReceipt || payload.receipt || null,
        patchSummary: payload.patchSummary || (payload.patchHash ? {
          patchHash: payload.patchHash,
          changedFiles: payload.changedFiles || [],
          additions: number(payload.additions),
          deletions: number(payload.deletions),
        } : current.patchSummary || null),
      } : current;
    case "run.committed":
      return current ? { ...current, status: "committed", delivery: payload.delivery || payload } : current;
    case "run.pr_created":
      return current ? { ...current, status: "pr_created", delivery: payload.delivery || payload } : current;
    case "run.stalled":
      return current ? { ...current, status: "stalled", error: toError(payload.error || payload, payload.code) } : current;
    case "run.failed":
      return current ? { ...current, status: "failed", error: toError(payload.error || payload, payload.code) } : current;
    case "run.cancelled":
      return current ? { ...current, status: "cancelled", pendingGate: null, error: toError(payload.error || payload.reason || payload, payload.code) } : current;
    case "run.interrupted":
      return current ? { ...current, status: "interrupted", pendingGate: null, error: toError(payload.error || payload.reason || payload, payload.code) } : current;
    default:
      return current;
  }
}

function emptyUsage() {
  return { turns: 0, toolCalls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, reasoningTokens: 0, latencyMs: 0 };
}

function addUsage(current = emptyUsage(), incoming = {}) {
  const promptTokens = number(incoming.promptTokens ?? incoming.inputTokens ?? incoming.prompt_tokens);
  const completionTokens = number(incoming.completionTokens ?? incoming.outputTokens ?? incoming.completion_tokens);
  return {
    turns: number(current.turns) + 1,
    toolCalls: number(current.toolCalls),
    promptTokens: number(current.promptTokens) + promptTokens,
    completionTokens: number(current.completionTokens) + completionTokens,
    totalTokens: number(current.totalTokens) + number(incoming.totalTokens ?? incoming.total_tokens, promptTokens + completionTokens),
    cachedTokens: number(current.cachedTokens) + number(incoming.cachedTokens ?? incoming.cached_tokens),
    reasoningTokens: number(current.reasoningTokens) + number(incoming.reasoningTokens ?? incoming.reasoning_tokens),
    latencyMs: number(current.latencyMs) + number(incoming.latencyMs ?? incoming.latency_ms),
  };
}

function applyToolEvent(current, type, payload, timestamp, sequence) {
  const tool = payload.tool || payload.name || payload.toolName || "tool";
  const timeline = [...current.timeline];
  const explicitIdentity = payload.toolCallId || payload.callId || payload.id;
  let existingIndex = -1;
  if (explicitIdentity) {
    existingIndex = timeline.findIndex((entry) => entry.kind === "tool" && entry.identity === explicitIdentity);
  } else if (type === "tool.completed") {
    for (let index = timeline.length - 1; index >= 0; index -= 1) {
      if (timeline[index].kind === "tool" && timeline[index].tool === tool && timeline[index].status === "started") {
        existingIndex = index;
        break;
      }
    }
  }
  const identity = explicitIdentity || timeline[existingIndex]?.identity || "event-" + sequence;
  const summary = compactToolSummary(type, tool, identity, payload, timestamp);
  let toolCalls = number(current.usage.toolCalls);
  if (type === "tool.started") {
    toolCalls += 1;
    timeline.push(summary);
  } else if (existingIndex === -1) {
    toolCalls += 1;
    timeline.push(summary);
  } else {
    timeline[existingIndex] = { ...timeline[existingIndex], ...summary };
  }
  return { ...current, usage: { ...current.usage, toolCalls }, timeline };
}

function compactToolSummary(type, tool, identity, payload, timestamp) {
  const entry = { kind: "tool", identity, tool, status: type === "tool.started" ? "started" : "completed", timestamp };
  if (payload.summary) entry.summary = String(payload.summary).slice(0, 240);
  if (payload.status) entry.resultStatus = payload.status;
  return entry;
}

function upsertArtifact(artifacts, artifact) {
  if (!artifact || typeof artifact !== "object") return artifacts;
  const name = artifact.name || artifact.path;
  if (!name) return artifacts;
  const index = artifacts.findIndex((existing) => (existing.name || existing.path) === name);
  if (index === -1) return [...artifacts, artifact];
  return artifacts.map((existing, currentIndex) => currentIndex === index ? artifact : existing);
}

function toError(value, code) {
  if (value && typeof value === "object") return { ...value, ...(code ? { code } : {}) };
  return { message: String(value || "Run failed"), ...(code ? { code } : {}) };
}

function number(value, fallback = 0) {
  const result = Number(value);
  return Number.isFinite(result) ? result : fallback;
}

module.exports = { RUN_STATUSES, TERMINAL_STATUSES, reduceRunEvents };
