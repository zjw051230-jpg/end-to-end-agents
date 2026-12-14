import { useCallback, useEffect, useReducer, useRef } from "react";
import { DEMO_SCENARIOS } from "./demoScenarios";

const clone = (value) => value == null ? value : JSON.parse(JSON.stringify(value));

export function projectDemoSnapshot(scenario, cursor) {
  const totalSteps = scenario?.steps?.length || 0;
  const stepIndex = totalSteps ? Math.max(0, Math.min(totalSteps - 1, Math.floor(Number(cursor) || 0))) : -1;
  const events = [];
  const blocks = [];
  const messages = [];
  const followUps = [];
  const run = {
    id: scenario?.id || "demo", isDemo: true, status: "queued", requirement: scenario?.requirement || "",
    plan: null, messages, followUps, patchSummary: null, latestVerificationReceipt: null,
    approvals: {}, pendingGate: null, reviewGeneration: 0,
    usage: { turns: 0, toolCalls: 0, totalTokens: 0, cachedTokens: 0, latencyMs: 0 },
    spans: [], timeline: [], workspace: { isolated: true, simulated: true }, delivery: null,
    progressStage: 1, isCompleted: false,
  };
  let patchText = "";
  let verifiedPatchHash = null;
  let preview = null;
  let currentGeneration = 0;
  for (let index = 0; index <= stepIndex; index += 1) {
    const step = scenario.steps[index];
    const delta = step.statePatch || {};
    const previousPatchHash = run.patchSummary?.patchHash;
    const generationChanged = delta.reviewGeneration !== undefined && Number(delta.reviewGeneration) !== currentGeneration;
    if (generationChanged) {
      currentGeneration = Number(delta.reviewGeneration) || currentGeneration;
      verifiedPatchHash = null;
      preview = null;
      run.delivery = null;
    }
    for (const [key, value] of Object.entries(delta)) {
      if (value !== undefined) run[key] = clone(value);
    }
    if (delta.patchSummary && delta.patchSummary.patchHash !== previousPatchHash) {
      verifiedPatchHash = null;
      preview = null;
      run.delivery = null;
    }
    run.progressStage = step.progressStage;
    const stepEvents = (step.events || []).map((item) => clone(item));
    events.push(...stepEvents);
    if (typeof delta.patchText === "string") patchText = delta.patchText;
    for (const item of stepEvents) {
      const edited = item.type === "patch.updated" || item.type === "run.followup" || item.type === "repair.started"
        || (item.type === "tool.completed" && ["edit_file", "create_file", "write_file"].includes(String(item.payload?.tool || "").toLowerCase()));
      if (edited) { verifiedPatchHash = null; preview = null; run.delivery = null; }
      if (item.type === "user.message") messages.push({ role: "user", text: item.payload.text, seq: item.seq, timestamp: item.timestamp });
      if (item.type === "plan.generated" && !run.plan) run.plan = clone(step.statePatch.plan || item.payload.plan || null);
      if (item.type === "run.followup") followUps.push({ instruction: item.payload.instruction, seq: item.seq, timestamp: item.timestamp, reviewGeneration: item.payload.reviewGeneration });
      if (item.type === "verification.completed") {
        const receipt = item.payload.receipt || item.payload;
        const eventGeneration = item.payload.reviewGeneration ?? receipt.reviewGeneration;
        const patchHash = receipt.patchHash || item.payload.patchHash;
        const currentPatchHash = run.patchSummary?.patchHash;
        const hasExplicitGeneration = Number.isInteger(eventGeneration);
        const isCurrentVerification = Boolean(currentPatchHash && patchHash && patchHash === currentPatchHash
          && hasExplicitGeneration && eventGeneration === Number(run.reviewGeneration || currentGeneration || 1));
        if (!isCurrentVerification) continue;
        run.latestVerificationReceipt = clone(receipt);
        if (receipt.passed === true) verifiedPatchHash = currentPatchHash;
        else { verifiedPatchHash = null; preview = null; run.delivery = null; }
      }
      if (item.type === "approval.granted") {
        const gate = item.payload.gate || "delivery";
        run.approvals = { ...run.approvals, [gate]: { ...item.payload } };
        run.pendingGate = null;
      }
      if (item.type === "approval.invalidated") { run.approvals = {}; preview = null; }
      if (item.type === "approval.requested") run.pendingGate = { ...item.payload };
      if (item.type === "delivery.preview_ready") {
        const payload = clone(item.payload);
        const currentPatchHash = run.patchSummary?.patchHash;
        const eventGeneration = payload.reviewGeneration;
        const hasExplicitGeneration = Number.isInteger(eventGeneration);
        const isCurrentPreview = Boolean(currentPatchHash && payload.patchHash && payload.patchHash === currentPatchHash
          && hasExplicitGeneration && eventGeneration === Number(run.reviewGeneration || currentGeneration || 1)
          && verifiedPatchHash === currentPatchHash);
        if (isCurrentPreview) preview = payload;
      }
    }
    if (step.blockKind === "plan" && !messages.some((message) => message.kind === "plan" && message.stepIndex === index)) {
      messages.push({ role: "assistant", kind: "plan", text: step.statePatch.plan?.summary || "计划已生成", seq: stepEvents[0]?.seq, timestamp: stepEvents[0]?.timestamp });
    }
    blocks.push({
      id: `${scenario.id}:${step.id}`, kind: step.blockKind, stepIndex: index, events: stepEvents,
      ...(step.blockKind === "plan" ? { plan: clone(step.statePatch.plan || run.plan) } : {}),
      ...(step.blockKind === "followup" ? { followupInstruction: stepEvents.find((item) => item.type === "run.followup")?.payload.instruction } : {}),
      ...(step.blockKind === "verify" ? { verificationReceipt: clone(run.latestVerificationReceipt) } : {}),
      ...(step.blockKind === "delivery" ? { message: step.judgeNote.summary } : {}),
      isCurrent: index === stepIndex,
    });
  }
  const currentStep = stepIndex >= 0 ? scenario.steps[stepIndex] : null;
  run.messages = messages;
  run.followUps = followUps;
  run.patchText = patchText;
  run.isCompleted = Boolean(run.isCompleted || currentStep?.phase === "done" || (stepIndex >= 0 && stepIndex === totalSteps - 1));
  const hasPatchAtCursor = Boolean(run.patchSummary && patchText);
  const isCurrentPatchVerified = Boolean(run.patchSummary?.patchHash && verifiedPatchHash === run.patchSummary.patchHash);
  const delivery = hasPatchAtCursor ? {
    patchText, changedFiles: clone(run.changedFiles || run.patchSummary.changedFiles || []),
    additions: run.additions ?? run.patchSummary.additions ?? 0, deletions: run.deletions ?? run.patchSummary.deletions ?? 0,
    currentPatchHash: run.patchSummary.patchHash, reviewGeneration: run.reviewGeneration || 1,
    status: preview ? "ready" : isCurrentPatchVerified ? "verified" : "pending_verification",
    checklist: { ...(preview?.checklist || {}), ready: Boolean(preview && isCurrentPatchVerified && preview.checklist?.ready === true) },
    verificationReceipt: isCurrentPatchVerified ? clone(run.latestVerificationReceipt) : null,
  } : null;
  run.delivery = delivery;
  return {
    run, events, blocks, delivery, patchText, currentStep: clone(currentStep),
    judgeNote: clone(currentStep?.judgeNote || null), hasPatchAtCursor, stepIndex, totalSteps,
    elapsedSec: currentStep?.elapsedSec ?? 0,
    totalDurationSec: scenario?.steps?.[totalSteps - 1]?.elapsedSec ?? 0,
    timelineNodes: (scenario?.steps || []).map((step, index) => ({
      index, id: step.id, label: step.timelineLabel || step.phase || "阶段", phase: step.phase,
      elapsedSec: step.elapsedSec ?? 0, requiresGate: Boolean(step.requiresGate), reached: index <= stepIndex, active: index === stepIndex,
    })),
  };
}

const initialState = { scenarioId: null, cursor: 0, status: "idle", speed: 1, sessionId: 0, autoAdvanceGates: false };
function reducer(state, action) {
  if (action.type === "START") return { scenarioId: action.scenarioId, cursor: 0, status: action.autoplay ? "playing" : "paused", speed: 1, sessionId: action.sessionId, autoAdvanceGates: action.autoAdvanceGates };
  if (action.type === "EXIT") return { ...initialState, sessionId: action.sessionId };
  if (action.type === "TICK") {
    if (state.status !== "playing" || state.sessionId !== action.sessionId || state.cursor !== action.expectedCursor) return state;
    const scenario = DEMO_SCENARIOS.find((item) => item.id === state.scenarioId);
    const nextCursor = Math.min(state.cursor + 1, (scenario?.steps.length || 1) - 1);
    const status = nextCursor >= (scenario?.steps.length || 1) - 1 ? "completed" : scenario?.steps[nextCursor]?.requiresGate && !state.autoAdvanceGates ? "waiting_gate" : "playing";
    return { ...state, cursor: nextCursor, status };
  }
  if (action.type === "PLAY") {
    if (!state.scenarioId) return state;
    const scenario = DEMO_SCENARIOS.find((item) => item.id === state.scenarioId);
    if (state.cursor >= (scenario?.steps.length || 1) - 1) return { ...state, status: "completed" };
    if (scenario?.steps[state.cursor]?.requiresGate && !state.autoAdvanceGates) return { ...state, status: "waiting_gate" };
    return { ...state, status: "playing" };
  }
  if (action.type === "PAUSE") return { ...state, status: state.scenarioId ? "paused" : "idle", sessionId: action.sessionId ?? state.sessionId };
  if (action.type === "NEXT" || action.type === "ADVANCE_GATE") {
    if (!state.scenarioId) return state;
    const scenario = DEMO_SCENARIOS.find((item) => item.id === state.scenarioId);
    const cursor = Math.min(state.cursor + 1, (scenario?.steps.length || 1) - 1);
    return { ...state, cursor, status: cursor >= (scenario?.steps.length || 1) - 1 ? "completed" : "paused", sessionId: action.sessionId };
  }
  if (action.type === "PREV") return { ...state, cursor: Math.max(0, state.cursor - 1), status: "paused", sessionId: action.sessionId };
  if (action.type === "SEEK") {
    const scenario = DEMO_SCENARIOS.find((item) => item.id === state.scenarioId);
    const lastIndex = Math.max(0, (scenario?.steps.length || 1) - 1);
    const cursor = Math.max(0, Math.min(lastIndex, Math.floor(Number(action.stepIndex) || 0)));
    return { ...state, cursor, status: cursor >= lastIndex ? "completed" : "paused", sessionId: action.sessionId };
  }
  if (action.type === "SPEED") return { ...state, speed: action.speed, status: state.status === "playing" ? "paused" : state.status, sessionId: action.sessionId };
  if (action.type === "SKIP") {
    const scenario = DEMO_SCENARIOS.find((item) => item.id === state.scenarioId);
    return { ...state, cursor: Math.max(0, (scenario?.steps.length || 1) - 1), status: "completed", sessionId: action.sessionId };
  }
  if (action.type === "REPLAY") return { ...state, cursor: 0, status: action.autoplay ? "playing" : "paused", sessionId: action.sessionId };
  return state;
}

export function useDemoPlayback() {
  const [state, dispatch] = useReducer(reducer, initialState);
  const sessionRef = useRef(0);
  const bump = () => { sessionRef.current += 1; return sessionRef.current; };
  const startScenario = useCallback((scenarioId, options = {}) => {
    if (!DEMO_SCENARIOS.some((scenario) => scenario.id === scenarioId)) return;
    const autoplay = options.autoplay ?? false;
    dispatch({ type: "START", scenarioId, autoplay, autoAdvanceGates: options.autoAdvanceGates ?? autoplay, sessionId: bump() });
  }, []);
  const exit = useCallback(() => dispatch({ type: "EXIT", sessionId: bump() }), []);
  const play = useCallback(() => { bump(); dispatch({ type: "PLAY" }); }, []);
  const pause = useCallback(() => dispatch({ type: "PAUSE", sessionId: bump() }), []);
  const togglePlay = useCallback(() => state.status === "playing" ? pause() : play(), [pause, play, state.status]);
  const next = useCallback(() => dispatch({ type: "NEXT", sessionId: bump() }), []);
  const prev = useCallback(() => dispatch({ type: "PREV", sessionId: bump() }), []);
  const seek = useCallback((stepIndex) => dispatch({ type: "SEEK", stepIndex, sessionId: bump() }), []);
  const advanceGate = useCallback(() => dispatch({ type: "ADVANCE_GATE", sessionId: bump() }), []);
  const setSpeed = useCallback((speed) => { if (speed === 1 || speed === 2) dispatch({ type: "SPEED", speed, sessionId: bump() }); }, []);
  const skipToEnd = useCallback(() => dispatch({ type: "SKIP", sessionId: bump() }), []);
  const replay = useCallback((options = {}) => dispatch({ type: "REPLAY", autoplay: options.autoplay ?? false, sessionId: bump() }), []);

  useEffect(() => {
    if (state.status !== "playing") return undefined;
    const scenario = DEMO_SCENARIOS.find((item) => item.id === state.scenarioId);
    const current = scenario?.steps[state.cursor];
    if (!current) return undefined;
    const sessionId = state.sessionId;
    const expectedCursor = state.cursor;
    const timer = setTimeout(() => dispatch({ type: "TICK", sessionId, expectedCursor }), Math.max(0, current.delayMs / state.speed));
    return () => clearTimeout(timer);
  }, [state.status, state.scenarioId, state.cursor, state.speed, state.sessionId]);

  useEffect(() => () => { sessionRef.current += 1; }, []);
  const scenario = DEMO_SCENARIOS.find((item) => item.id === state.scenarioId) || null;
  const projection = scenario ? projectDemoSnapshot(scenario, state.cursor) : null;
  return { ...state, scenario, projection, startScenario, exit, play, pause, togglePlay, next, prev, seek, advanceGate, setSpeed, skipToEnd, replay };
}
