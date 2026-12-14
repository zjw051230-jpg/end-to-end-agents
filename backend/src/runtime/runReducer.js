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
        ...(payload.targetKind ? { targetKind: payload.targetKind } : {}),
        ...(Object.hasOwn(payload, "writablePrefixes") ? { writablePrefixes: payload.writablePrefixes } : {}),
        reviewGeneration: number(payload.reviewGeneration, 1),
        usage: emptyUsage(),
        artifacts: [],
        approvals: {},
        timeline: [],
        spans: [],
        followUps: [],
        messages: [{ role: "user", text: payload.requirement || "", timestamp, seq: event.seq }],
        ...(payload.targetPath ? { targetPath: payload.targetPath } : {}),
        ...(payload.metadata && typeof payload.metadata === "object" ? { metadata: payload.metadata } : {}),
        ...(payload.parentRunId ? { parentRunId: payload.parentRunId } : {}),
      };
    case "workspace.ready":
      return current ? { ...current, workspace: payload.workspace || payload, status: "running",
        ...(Object.hasOwn(payload, "writablePrefixes") ? { writablePrefixes: payload.writablePrefixes } : {}),
        ...(payload.targetKind ? { targetKind: payload.targetKind } : {}) } : current;
    case "run.followup": {
      if (!current) return current;
      const approvals = { ...current.approvals };
      delete approvals.delivery;
      const instruction = payload.instruction || "";
      return {
        ...current,
        followUps: [...(current.followUps || []), { seq: event.seq, instruction, timestamp }],
        messages: [...(current.messages || []), { role: "user", text: instruction, timestamp, seq: event.seq }],
        status: "running",
        reviewGeneration: number(current.reviewGeneration, 1) + 1,
        pendingGate: null,
        error: null,
        approvals,
      };
    }
    case "baseline.completed":
      return current ? { ...current, baselineReceipt: payload.receipt || payload } : current;
    case "plan.created":
      return current ? { ...current, plan: payload.plan || payload } : current;
    case "approval.requested": {
      if (!current) return current;
      const gate = payload.gate;
      return {
        ...current,
        pendingGate: { gate, requestedAt: timestamp, patchHash: payload.patchHash || null,
          ...(gate === "delivery" ? { reviewGeneration: number(payload.reviewGeneration, current.reviewGeneration || 1) } : {}) },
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
        ...(gate === "delivery" ? { reviewGeneration: number(payload.reviewGeneration, current.pendingGate?.reviewGeneration || current.reviewGeneration || 1) } : {}),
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
      const modelUsage = payload.usage || payload;
      const phase = normalizedPhase(payload.phase ?? modelUsage.phase);
      const latencyMs = number(payload.latencyMs ?? modelUsage.latencyMs ?? modelUsage.latency_ms);
      const usage = addUsage(current.usage, {
        ...modelUsage,
        phase,
        latencyMs,
        compactedObservations: payload.compactedObservations ?? modelUsage.compactedObservations,
        compactionSavedChars: payload.compactionSavedChars ?? modelUsage.compactionSavedChars,
      });
      const promptTokens = number(modelUsage.promptTokens ?? modelUsage.inputTokens ?? modelUsage.prompt_tokens);
      const completionTokens = number(modelUsage.completionTokens ?? modelUsage.outputTokens ?? modelUsage.completion_tokens);
      return {
        ...current,
        usage,
        spans: [...(current.spans || []), {
          kind: "model",
          phase,
          latencyMs,
          totalTokens: number(modelUsage.totalTokens ?? modelUsage.total_tokens, promptTokens + completionTokens),
          cachedTokens: number(modelUsage.cachedTokens ?? modelUsage.cached_tokens),
          seq: event.seq,
          timestamp,
        }],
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
        ...(typeof payload.summary === "string" && payload.summary.length > 0
          ? { messages: appendMessage(current.messages, { role: "assistant", text: String(payload.summary).slice(0, 2000), timestamp, seq: event.seq }) }
          : {}),
        status: "verified",
        verificationReceipt: payload.verificationReceipt || payload.receipt || null,
        patchSummary: payload.patchSummary || (payload.patchHash ? {
          patchHash: payload.patchHash,
          changedFiles: payload.changedFiles || [],
          additions: number(payload.additions),
          deletions: number(payload.deletions),
        } : current.patchSummary || null),
      } : current;
    case "assistant.message":
      if (!current || typeof payload.text !== "string" || payload.text.length === 0) return current;
      return { ...current, messages: appendMessage(current.messages, { role: "assistant", text: payload.text.slice(0, 2000), timestamp, seq: event.seq }) };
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

function appendMessage(messages, message) {
  const existing = messages || [];
  return existing.some((entry) => entry.seq === message.seq) ? existing : [...existing, message];
}

function emptyUsage() {
  const emptyPhase = () => ({ turns: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, latencyMs: 0 });
  return {
    turns: 0,
    toolCalls: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedTokens: 0,
    cacheHitPct: 0,
    reasoningTokens: 0,
    latencyMs: 0,
    byPhase: { explore: emptyPhase(), coding: emptyPhase() },
    compactedObservations: 0,
    compactionSavedChars: 0,
    compactionEvents: 0,
  };
}

function addUsage(current = emptyUsage(), incoming = {}) {
  const promptTokens = number(incoming.promptTokens ?? incoming.inputTokens ?? incoming.prompt_tokens);
  const completionTokens = number(incoming.completionTokens ?? incoming.outputTokens ?? incoming.completion_tokens);
  const cachedTokens = number(incoming.cachedTokens ?? incoming.cached_tokens);
  const phase = normalizedPhase(incoming.phase);
  const phaseUsage = current.byPhase?.[phase] || { turns: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, latencyMs: 0 };
  const totalTokens = number(incoming.totalTokens ?? incoming.total_tokens, promptTokens + completionTokens);
  const latencyMs = number(incoming.latencyMs ?? incoming.latency_ms);
  const compactedObservations = number(incoming.compactedObservations);
  const compactionSavedChars = number(incoming.compactionSavedChars);
  // Compaction counters are cumulative totals across model.completed events.
  return {
    ...current,
    turns: number(current.turns) + 1,
    toolCalls: number(current.toolCalls),
    promptTokens: number(current.promptTokens) + promptTokens,
    completionTokens: number(current.completionTokens) + completionTokens,
    totalTokens: number(current.totalTokens) + totalTokens,
    cachedTokens: number(current.cachedTokens) + cachedTokens,
    cacheHitPct: number(current.promptTokens) + promptTokens > 0
      ? Math.round(((number(current.cachedTokens) + cachedTokens) / (number(current.promptTokens) + promptTokens)) * 1000) / 10
      : 0,
    reasoningTokens: number(current.reasoningTokens) + number(incoming.reasoningTokens ?? incoming.reasoning_tokens),
    latencyMs: number(current.latencyMs) + latencyMs,
    byPhase: {
      explore: current.byPhase?.explore || { turns: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, latencyMs: 0 },
      coding: current.byPhase?.coding || { turns: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, latencyMs: 0 },
      [phase]: {
        turns: number(phaseUsage.turns) + 1,
        promptTokens: number(phaseUsage.promptTokens) + promptTokens,
        completionTokens: number(phaseUsage.completionTokens) + completionTokens,
        totalTokens: number(phaseUsage.totalTokens) + totalTokens,
        cachedTokens: number(phaseUsage.cachedTokens) + cachedTokens,
        latencyMs: number(phaseUsage.latencyMs) + latencyMs,
      },
    },
    compactedObservations: number(current.compactedObservations) + compactedObservations,
    compactionSavedChars: number(current.compactionSavedChars) + compactionSavedChars,
    compactionEvents: number(current.compactionEvents) + (compactedObservations > 0 || compactionSavedChars > 0 ? 1 : 0),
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
  const summary = compactToolSummary(type, tool, identity, payload, timestamp, timeline[existingIndex], sequence);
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

function compactToolSummary(type, tool, identity, payload, timestamp, previous = {}, sequence) {
  const startedAt = type === "tool.started"
    ? payload.startedAt ?? timestamp
    : previous.startedAt ?? payload.startedAt ?? timestamp;
  const completedAt = type === "tool.completed" ? payload.completedAt ?? timestamp : previous.completedAt;
  const durationFallback = completedAt === undefined ? number(previous.durationMs) : elapsedMilliseconds(startedAt, completedAt);
  const entry = {
    ...previous,
    kind: "tool",
    identity,
    tool,
    status: type === "tool.started" ? "started" : "completed",
    timestamp,
    seq: previous.seq ?? sequence,
    phase: payload.phase ?? previous.phase ?? "coding",
    startedAt,
    durationMs: number(payload.durationMs, durationFallback),
  };
  if (completedAt !== undefined) entry.completedAt = completedAt;
  if (payload.summary) entry.summary = String(payload.summary).slice(0, 240);
  if (payload.status) entry.resultStatus = payload.status;
  if (typeof payload.relativePath === "string") entry.relativePath = payload.relativePath.slice(0, 500);
  if (typeof payload.query === "string") entry.query = payload.query.slice(0, 120);
  if (Number.isFinite(payload.linesBefore)) entry.linesBefore = payload.linesBefore;
  if (Number.isFinite(payload.linesAfter)) entry.linesAfter = payload.linesAfter;
  return entry;
}

function elapsedMilliseconds(startedAt, completedAt) {
  const start = typeof startedAt === "number" ? startedAt : Date.parse(startedAt);
  const end = typeof completedAt === "number" ? completedAt : Date.parse(completedAt);
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : 0;
}

function normalizedPhase(phase) {
  return phase === "explore" ? "explore" : "coding";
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
