import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  approveRunGate,
  cancelRun,
  deliveryCommit,
  deliveryPreview,
  fetchArtifactContent,
  fetchRunEvents,
  fetchTask,
  fetchTasks,
  getRunEventsUrl,
  submitAutonomousRun,
} from "../../lib/apiClient";
import { UnifiedDiffView } from "./UnifiedDiffView";
import { TraceWaterfallPanel } from "./TraceWaterfallPanel";
import { EvalDashboardPanel } from "./EvalDashboardPanel";

const TERMINAL_STATUSES = new Set(["committed", "pr_created", "failed", "stalled", "cancelled", "interrupted"]);
const CANCELABLE_STATUSES = new Set([
  "queued",
  "preview_ready",
  "awaiting_plan_approval",
  "running",
  "verifying",
  "repairing",
  "verified",
  "awaiting_delivery_approval",
]);
const COMMIT_ELIGIBLE_STATUSES = new Set(["verified", "awaiting_delivery_approval"]);
const EVENT_TYPES = [
  "run.created", "workspace.ready", "baseline.completed", "plan.created", "approval.requested",
  "approval.granted", "approval.rejected", "model.completed", "tool.started", "tool.completed",
  "patch.updated", "verification.started", "verification.completed", "repair.started", "artifact.written",
  "run.verified", "run.committed", "run.pr_created", "run.stalled", "run.failed", "run.cancelled", "run.interrupted",
];

function runFromResponse(data) {
  return data?.run || data?.task || data?.codingRun || data || null;
}

function isActiveStatus(status) {
  return !TERMINAL_STATUSES.has(status);
}

function shortHash(value) {
  return value ? String(value).slice(0, 8) : "—";
}

function displayStatus(run) {
  if (!run) return "No run selected";
  if (run.status === "awaiting_delivery_approval") return "Verified · Awaiting Delivery Approval";
  if (run.status === "committed") return `Committed ${shortHash(run.delivery?.commitHash)}`;
  if (run.status === "pr_created") return "Pull request created";
  return String(run.status || "unknown").replaceAll("_", " ").replace(/^\w/, (value) => value.toUpperCase());
}

function eventFromMessage(message) {
  if (typeof message?.data === "string") {
    try {
      return JSON.parse(message.data);
    } catch {
      return null;
    }
  }
  return message?.data || message || null;
}

function updateRunFromEvent(run, event) {
  if (!run || !event) return run;
  const payload = event.payload && typeof event.payload === "object" ? event.payload : {};
  let next = run;
  const usage = { ...(run.usage || {}) };

  switch (event.type) {
    case "workspace.ready":
      next = { ...next, workspace: payload.workspace || payload, status: "running" };
      break;
    case "baseline.completed":
      next = { ...next, baselineReceipt: payload.receipt || payload };
      break;
    case "plan.created":
      next = { ...next, plan: payload.plan || payload };
      break;
    case "approval.requested":
      next = {
        ...next,
        pendingGate: { gate: payload.gate, patchHash: payload.patchHash || null },
        status: payload.gate === "delivery" ? "awaiting_delivery_approval" : "awaiting_plan_approval",
      };
      break;
    case "approval.granted":
      next = {
        ...next,
        approvals: { ...(next.approvals || {}), [payload.gate]: { gate: payload.gate, decision: payload.decision || "approve", patchHash: payload.patchHash || null } },
        pendingGate: null,
        status: payload.gate === "delivery" ? "verified" : "running",
      };
      break;
    case "approval.rejected":
      next = { ...next, pendingGate: null, status: payload.status === "failed" ? "failed" : "cancelled" };
      break;
    case "model.completed": {
      const incoming = payload.usage || payload;
      const promptTokens = Number(incoming.promptTokens ?? incoming.inputTokens ?? incoming.prompt_tokens) || 0;
      const completionTokens = Number(incoming.completionTokens ?? incoming.outputTokens ?? incoming.completion_tokens) || 0;
      usage.turns = (Number(usage.turns) || 0) + 1;
      usage.totalTokens = (Number(usage.totalTokens) || 0) + (Number(incoming.totalTokens ?? incoming.total_tokens) || promptTokens + completionTokens);
      usage.cachedTokens = (Number(usage.cachedTokens) || 0) + (Number(incoming.cachedTokens ?? incoming.cached_tokens) || 0);
      usage.latencyMs = (Number(usage.latencyMs) || 0) + (Number(incoming.latencyMs ?? incoming.latency_ms) || 0);
      next = { ...next, usage };
      break;
    }
    case "tool.started":
      usage.toolCalls = (Number(usage.toolCalls) || 0) + 1;
      next = { ...next, usage };
      break;
    case "tool.completed":
      if (!(Number(usage.toolCalls) > 0)) usage.toolCalls = 1;
      next = { ...next, usage };
      break;
    case "patch.updated":
      next = {
        ...next,
        patchSummary: {
          patchHash: payload.patchHash || null,
          changedFiles: payload.changedFiles || [],
          additions: Number(payload.additions) || 0,
          deletions: Number(payload.deletions) || 0,
        },
      };
      break;
    case "verification.started":
      next = { ...next, status: "verifying" };
      break;
    case "verification.completed":
      next = { ...next, latestVerificationReceipt: payload.receipt || payload };
      break;
    case "repair.started":
      next = { ...next, status: "repairing", repairRounds: (Number(next.repairRounds) || 0) + 1 };
      break;
    case "run.verified":
      next = {
        ...next,
        status: "verified",
        verificationReceipt: payload.verificationReceipt || payload.receipt || null,
        patchSummary: payload.patchSummary || next.patchSummary,
      };
      break;
    case "run.committed":
      next = { ...next, status: "committed", delivery: payload.delivery || payload };
      break;
    case "run.pr_created":
      next = { ...next, status: "pr_created", delivery: payload.delivery || payload };
      break;
    case "run.stalled":
      next = { ...next, status: "stalled", error: payload.error || payload };
      break;
    case "run.failed":
      next = { ...next, status: "failed", error: payload.error || payload };
      break;
    case "run.cancelled":
      next = { ...next, status: "cancelled", pendingGate: null, error: payload.error || payload.reason || payload };
      break;
    case "run.interrupted":
      next = { ...next, status: "interrupted", pendingGate: null, error: payload.error || payload.reason || payload };
      break;
    default:
      break;
  }
  return next;
}

function eventTone(type) {
  if (["run.failed", "run.stalled", "approval.rejected"].includes(type)) return "failure";
  if (["approval.requested", "approval.granted"].includes(type)) return "approval";
  if (["run.verified", "run.committed"].includes(type)) return "success";
  return "neutral";
}

function eventLabel(event) {
  const payload = event?.payload || {};
  switch (event?.type) {
    case "tool.completed":
      return `${payload.tool || "Tool"} · ${payload.summary || payload.status || "completed"}`;
    case "tool.started":
      return `${payload.tool || "Tool"} started`;
    case "approval.requested":
      return `${payload.gate === "delivery" ? "Delivery" : "Plan"} approval requested`;
    case "approval.granted":
      return `${payload.gate === "delivery" ? "Delivery" : "Plan"} approval granted`;
    case "approval.rejected":
      return `${payload.gate === "delivery" ? "Delivery" : "Plan"} approval rejected`;
    case "verification.started":
      return "Verification started";
    case "verification.completed":
      return "Verification receipt recorded";
    case "repair.started":
      return "Repair round started";
    case "patch.updated":
      return "Patch updated";
    case "run.verified":
      return "Run verified";
    case "run.committed":
      return "Isolated commit created";
    case "run.failed":
    case "run.stalled":
      return payload.error?.message || payload.error?.reason || payload.message || (event.type === "run.failed" ? "Run failed" : "Run stalled");
    case "run.cancelled":
      return "Run cancelled";
    default:
      return event?.type?.replaceAll(".", " ") || "Run event";
  }
}

function formatCount(value) {
  const number = Number(value);
  return Number.isFinite(number) ? new Intl.NumberFormat().format(number) : "0";
}

function planItems(value) {
  if (!Array.isArray(value)) return value ? [String(value)] : [];
  return value.map((item) => {
    if (typeof item === "string") return item;
    return item?.title || item?.description || item?.summary || item?.path || JSON.stringify(item);
  });
}

function CodingRunWorkbench({ config }) {
  const [runs, setRuns] = useState([]);
  const [activeRun, setActiveRun] = useState(null);
  const [requirement, setRequirement] = useState("");
  const [targetPath, setTargetPath] = useState("");
  const [requirePlanApproval, setRequirePlanApproval] = useState(true);
  const [requireDeliveryApproval, setRequireDeliveryApproval] = useState(true);
  const [tab, setTab] = useState("plan");
  const [events, setEvents] = useState([]);
  const [delivery, setDelivery] = useState(null);
  const [patchText, setPatchText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [actionLoading, setActionLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const activeRunRef = useRef(activeRun);
  const selectedRunIdRef = useRef(null);
  const seenEventSeqRef = useRef(new Set());
  const lastEventSeqRef = useRef(0);
  const runGenerationRef = useRef(0);

  const updateRun = useCallback((incoming) => {
    const next = runFromResponse(incoming);
    if (!next?.id) return;
    activeRunRef.current = next;
    setActiveRun(next);
    setRuns((current) => {
      const withoutCurrent = current.filter((run) => run.id !== next.id);
      return [next, ...withoutCurrent];
    });
  }, []);

  const ingestEvent = useCallback((event, updateSnapshot = true) => {
    const sequence = Number(event.seq);
    const key = Number.isFinite(sequence) ? String(sequence) : `${event.type}-${event.timestamp || "unknown"}`;
    if (seenEventSeqRef.current.has(key)) return;
    seenEventSeqRef.current.add(key);
    if (Number.isFinite(sequence)) lastEventSeqRef.current = Math.max(lastEventSeqRef.current, sequence);
    setEvents((current) => [...current, event].slice(-100));

    const currentRun = activeRunRef.current;
    if (updateSnapshot && currentRun?.id) {
      const next = updateRunFromEvent(currentRun, event);
      if (next !== currentRun) updateRun(next);
    }
  }, [updateRun]);

  useEffect(() => {
    let mounted = true;
    fetchTasks()
      .then((response) => {
        if (!mounted) return;
        const listedRuns = Array.isArray(response?.tasks)
          ? response.tasks
            .filter((run) => run?.kind === "coding_run")
            .sort((left, right) => String(right.createdAt || "").localeCompare(String(left.createdAt || "")))
          : [];
        setRuns(listedRuns);
        const newestPending = listedRuns.find((run) => isActiveStatus(run.status)) || listedRuns[0] || null;
        if (newestPending) {
          activeRunRef.current = newestPending;
          selectedRunIdRef.current = newestPending.id;
          setActiveRun(newestPending);
        }
      })
      .catch((requestError) => {
        if (mounted) setLoadError(requestError.response?.data?.error || requestError.message || "Unable to load runs");
      });
    return () => { mounted = false; };
  }, []);

  useEffect(() => {
    if (!activeRun?.id || selectedRunIdRef.current === activeRun.id) return;
    selectedRunIdRef.current = activeRun.id;
  }, [activeRun?.id]);

  useEffect(() => {
    const runId = activeRun?.id;
    if (!runId) return undefined;
    let disposed = false;
    let pollTimer = null;
    let polling = false;
    let source = null;
    seenEventSeqRef.current = new Set();
    lastEventSeqRef.current = 0;
    setEvents([]);

    const generation = runGenerationRef.current;
    const isCurrent = () => !disposed && selectedRunIdRef.current === runId && runGenerationRef.current === generation;
    const refreshSnapshot = async () => {
      try {
        const response = await fetchTask(runId);
        if (isCurrent()) {
          const run = runFromResponse(response);
          if (run?.id === runId) updateRun(run);
          return run?.id === runId ? run : null;
        }
      } catch {
        // The current list snapshot remains useful when a refresh request is unavailable.
      }
      return null;
    };

    const poll = async () => {
      if (polling || disposed) return;
      polling = true;
      try {
        try {
          const eventResponse = await fetchRunEvents(runId, lastEventSeqRef.current);
          if (!isCurrent()) return;
          const newEvents = Array.isArray(eventResponse?.events) ? eventResponse.events : [];
          newEvents.forEach(ingestEvent);
        } catch {
          // A snapshot refresh can still recover the latest run state.
        }
        const snapshot = await refreshSnapshot();
        if (snapshot && TERMINAL_STATUSES.has(snapshot.status) && pollTimer) {
          window.clearInterval(pollTimer);
          pollTimer = null;
        }
      } catch {
        // Keep the workbench usable during brief network interruptions.
      } finally {
        polling = false;
      }
    };

    const EventSourceImpl = globalThis.EventSource || (typeof window !== "undefined" ? window.EventSource : undefined);
    const bootstrap = async () => {
      const [snapshotResponse, eventResponse] = await Promise.all([
        fetchTask(runId).catch(() => null),
        fetchRunEvents(runId).catch(() => null),
      ]);
      if (!isCurrent()) return;
      const initialEvents = Array.isArray(eventResponse?.events) ? eventResponse.events : [];
      const run = runFromResponse(snapshotResponse);
      if (run?.id === runId) {
        updateRun(run);
        const snapshotLastSeq = Number(run.lastSeq ?? snapshotResponse?.lastSeq) || 0;
        lastEventSeqRef.current = snapshotLastSeq;
        const orderedEvents = [...initialEvents].sort((left, right) => (Number(left.seq) || 0) - (Number(right.seq) || 0));
        orderedEvents.forEach((event) => ingestEvent(event, Number(event.seq) > snapshotLastSeq));
        if (TERMINAL_STATUSES.has(activeRunRef.current?.status)) return;
      } else {
        initialEvents.forEach((event) => ingestEvent(event, false));
      }

      if (typeof EventSourceImpl === "function") {
        try {
          const afterSeq = lastEventSeqRef.current;
          const eventsUrl = `${getRunEventsUrl(runId)}${afterSeq ? `?afterSeq=${afterSeq}` : ""}`;
          source = new EventSourceImpl(eventsUrl);
          EVENT_TYPES.forEach((type) => source.addEventListener(type, (message) => {
            if (!isCurrent()) return;
            const event = eventFromMessage(message);
            ingestEvent(event);
            if (["approval.rejected", "run.committed", "run.pr_created", "run.stalled", "run.failed", "run.cancelled", "run.interrupted"].includes(event?.type)) {
              source?.close?.();
            }
          }));
          source.onerror = () => {
            if (disposed || pollTimer || TERMINAL_STATUSES.has(activeRunRef.current?.status)) return;
            source?.close?.();
            poll();
            pollTimer = window.setInterval(poll, 4000);
          };
          return;
        } catch {
          // Use the polling path when EventSource construction is unavailable.
        }
      }
      poll();
      pollTimer = window.setInterval(poll, 4000);
    };

    bootstrap();
    return () => {
      disposed = true;
      source?.close?.();
      if (pollTimer) window.clearInterval(pollTimer);
    };
  }, [activeRun?.id, ingestEvent, updateRun]);

  useEffect(() => {
    const runId = activeRun?.id;
    if (!runId || !["verified", "awaiting_delivery_approval", "committed"].includes(activeRun.status)) return undefined;
    let disposed = false;
    const generation = runGenerationRef.current;
    const isCurrent = () => !disposed && selectedRunIdRef.current === runId && runGenerationRef.current === generation;
    const loadPatchArtifact = () => Promise.resolve()
      .then(() => fetchArtifactContent(runId, "patch.diff"))
      .then((artifact) => {
        if (!isCurrent()) return;
        const content = artifact?.content;
        setPatchText(typeof content === "string" ? content : content ? JSON.stringify(content, null, 2) : "");
      })
      .catch(() => {});

    deliveryPreview(runId)
      .then((response) => {
        if (!isCurrent()) return;
        const preview = response?.delivery || null;
        setDelivery(preview);
        if (typeof preview?.patchText === "string" && preview.patchText) setPatchText(preview.patchText);
        else return loadPatchArtifact();
      })
      .catch(() => {
        if (isCurrent()) {
          setDelivery(null);
          return loadPatchArtifact();
        }
        return undefined;
      });
    return () => { disposed = true; };
  }, [activeRun?.id, activeRun?.status]);

  const changedFiles = delivery?.changedFiles || activeRun?.patchSummary?.changedFiles || [];
  const additions = delivery?.additions ?? activeRun?.patchSummary?.additions ?? 0;
  const deletions = delivery?.deletions ?? activeRun?.patchSummary?.deletions ?? 0;
  const currentPatchHash = delivery?.currentPatchHash || activeRun?.patchSummary?.patchHash || activeRun?.pendingGate?.patchHash || "";
  const receipt = activeRun?.latestVerificationReceipt || activeRun?.verificationReceipt || delivery?.verificationReceipt || null;
  const pendingGate = activeRun?.pendingGate?.gate || (
    activeRun?.status === "awaiting_plan_approval" ? "plan" : activeRun?.status === "awaiting_delivery_approval" ? "delivery" : null
  );
  const deliveryApproved = Boolean(activeRun?.approvals?.delivery?.patchHash && activeRun.approvals.delivery.patchHash === currentPatchHash);
  const checklistReady = Boolean(delivery?.checklist?.ready);
  const activityItems = useMemo(() => events.filter((event) => [
    "tool.started", "tool.completed", "approval.requested", "approval.granted", "approval.rejected", "verification.started",
    "verification.completed", "repair.started", "patch.updated", "run.verified", "run.committed", "run.stalled", "run.failed", "run.cancelled",
  ].includes(event.type)).slice(-30).reverse(), [events]);

  async function submitRun(event) {
    event.preventDefault();
    if (!requirement.trim()) return;
    setSubmitting(true);
    setLoadError("");
    setDelivery(null);
    setPatchText("");
    try {
      const response = await submitAutonomousRun({
        requirement: requirement.trim(),
        requirePlanApproval,
        requireDeliveryApproval,
        ...(targetPath.trim() ? { targetPath: targetPath.trim() } : {}),
      });
      const newRun = runFromResponse(response);
      if (newRun?.id) {
        const codingRun = { kind: "coding_run", ...newRun };
        runGenerationRef.current += 1;
        selectedRunIdRef.current = codingRun.id;
        activeRunRef.current = codingRun;
        setActiveRun(codingRun);
        setRuns((current) => [codingRun, ...current.filter((run) => run.id !== codingRun.id)]);
        setTab("plan");
      }
      setRequirement("");
    } catch (requestError) {
      setLoadError(requestError.response?.data?.error || requestError.message || "Unable to start the run");
    } finally {
      setSubmitting(false);
    }
  }

  async function approveGate(gate, decision = "approve") {
    if (!activeRun?.id) return;
    const runId = activeRun.id;
    const generation = runGenerationRef.current;
    const isCurrent = () => selectedRunIdRef.current === runId && runGenerationRef.current === generation;
    setActionLoading(true);
    setLoadError("");
    try {
      const payload = { gate, decision };
      if (gate === "delivery") payload.expectedPatchHash = currentPatchHash;
      const response = await approveRunGate(runId, payload);
      const nextRun = runFromResponse(response);
      if (isCurrent() && nextRun?.id === runId) updateRun(nextRun);
    } catch (requestError) {
      if (isCurrent()) setLoadError(requestError.response?.data?.error || requestError.message || "Unable to update approval");
    } finally {
      if (isCurrent()) setActionLoading(false);
    }
  }

  async function cancelActiveRun() {
    if (!activeRun?.id) return;
    const runId = activeRun.id;
    const generation = runGenerationRef.current;
    const isCurrent = () => selectedRunIdRef.current === runId && runGenerationRef.current === generation;
    setActionLoading(true);
    setLoadError("");
    try {
      const response = await cancelRun(runId, "Cancelled from the delivery workbench");
      const nextRun = runFromResponse(response);
      if (isCurrent() && nextRun?.id === runId) updateRun(nextRun);
    } catch (requestError) {
      if (isCurrent()) setLoadError(requestError.response?.data?.error || requestError.message || "Unable to cancel the run");
    } finally {
      if (isCurrent()) setActionLoading(false);
    }
  }

  async function createIsolatedCommit() {
    if (!activeRun?.id) return;
    const runId = activeRun.id;
    const generation = runGenerationRef.current;
    const isCurrent = () => selectedRunIdRef.current === runId && runGenerationRef.current === generation;
    setActionLoading(true);
    setLoadError("");
    try {
      const response = await deliveryCommit(runId);
      const nextRun = runFromResponse(response);
      if (isCurrent() && nextRun?.id === runId) updateRun(nextRun);
      if (isCurrent() && response?.delivery) setDelivery(response.delivery);
    } catch (requestError) {
      if (isCurrent()) setLoadError(requestError.response?.data?.error || requestError.message || "Unable to create commit");
    } finally {
      if (isCurrent()) setActionLoading(false);
    }
  }

  function selectRun(run) {
    runGenerationRef.current += 1;
    setActionLoading(false);
    activeRunRef.current = run;
    selectedRunIdRef.current = run.id;
    setActiveRun(run);
    setDelivery(null);
    setPatchText("");
    setTab("plan");
  }

  const workspace = activeRun?.workspace || {};
  const workspacePatchSummary = activeRun?.patchSummary || {};
  const runUsage = activeRun?.usage || {};
  const statusClass = `status-${activeRun?.status || "empty"}`;

  return (
    <main className="coding-workbench">
      {pendingGate && (
        <section className={`approval-banner approval-banner--${pendingGate}`} aria-label="Pending approval" role="status">
          <div className="approval-banner-mark" aria-hidden="true">!</div>
          <div>
            <strong>{pendingGate === "plan" ? "Plan approval needed" : "Delivery approval needed"}</strong>
            <p>{pendingGate === "plan" ? "The agent is waiting for your plan review." : "The verified patch is waiting for delivery approval."}</p>
          </div>
          <button className="button button-secondary" type="button" onClick={() => setTab(pendingGate === "plan" ? "plan" : "changes")}>
            Review {pendingGate}
          </button>
        </section>
      )}

      {loadError && <p className="workbench-alert" role="alert">{loadError}</p>}

      <div className="coding-workbench-grid">
        <aside className="workbench-left-rail" aria-label="Runs and workspace">
          <section className="rail-section run-composer-section">
            <div className="pane-title-row">
              <div>
                <p className="pane-kicker">Runs</p>
                <h2>New coding run</h2>
              </div>
              <span className="subtle-count">{runs.length}</span>
            </div>
            <form className="run-composer" onSubmit={submitRun}>
              <label className="field-label" htmlFor="autonomous-requirement">Requirement</label>
              <textarea
                id="autonomous-requirement"
                aria-label="Autonomous requirement"
                value={requirement}
                onChange={(event) => setRequirement(event.target.value)}
                placeholder="Describe the change to make…"
                rows={4}
              />
              <label className="field-label" htmlFor="target-path">Target repository</label>
              <input id="target-path" value={targetPath} onChange={(event) => setTargetPath(event.target.value)} placeholder="Built-in Patchboard (default)" />
              <label className="check-option">
                <input type="checkbox" checked={requirePlanApproval} onChange={(event) => setRequirePlanApproval(event.target.checked)} />
                Require plan approval
              </label>
              <label className="check-option">
                <input type="checkbox" checked={requireDeliveryApproval} onChange={(event) => setRequireDeliveryApproval(event.target.checked)} />
                Require delivery approval
              </label>
              <button className="button button-primary run-start-button" type="submit" disabled={submitting || !requirement.trim()}>
                {submitting ? "Starting…" : "Start Autonomous Run"}
              </button>
            </form>
          </section>

          <section className="rail-section runs-list-section">
            <div className="pane-title-row">
              <div>
                <p className="pane-kicker">History</p>
                <h2>Persisted runs</h2>
              </div>
              {activeRun && <span className={`run-state-dot ${isActiveStatus(activeRun.status) ? "is-active" : ""}`} aria-label={isActiveStatus(activeRun.status) ? "Active run" : "Finished run"} />}
            </div>
            {runs.length === 0 ? (
              <p className="rail-empty">Runs will appear here after they are submitted.</p>
            ) : (
              <ul className="run-list">
                {runs.map((run) => (
                  <li key={run.id}>
                    <button className={activeRun?.id === run.id ? "run-list-item selected" : "run-list-item"} type="button" onClick={() => selectRun(run)}>
                      <span className="run-list-topline"><strong>{run.id}</strong><small>{run.status?.replaceAll("_", " ")}</small></span>
                      <span className="run-list-requirement">{run.requirement || "Coding run"}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="rail-section workspace-summary" aria-label="Active workspace summary">
            <div className="pane-title-row">
              <div>
                <p className="pane-kicker">Workspace</p>
                <h2>Active target</h2>
              </div>
            </div>
            {activeRun ? (
              <dl className="workspace-facts">
                <div><dt>Target</dt><dd title={workspace.targetId || activeRun.targetId || "—"}>{workspace.targetId || activeRun.targetId || "—"}</dd></div>
                <div><dt>Branch</dt><dd title={workspace.branch || "—"}>{workspace.branch || "—"}</dd></div>
                <div><dt>Base commit</dt><dd>{shortHash(workspace.baseCommit)}</dd></div>
                <div><dt>Changed files</dt><dd>{formatCount(changedFiles.length || workspacePatchSummary.changedFiles?.length)}</dd></div>
                <div><dt>Patch size</dt><dd><span className="diff-addition-count">+{formatCount(additions)}</span> / <span className="diff-deletion-count">−{formatCount(deletions)}</span></dd></div>
              </dl>
            ) : <p className="rail-empty">Select or start a run to view its workspace.</p>}
          </section>
        </aside>

        <section className="artifact-canvas" aria-label="Run artifacts">
          <div className="artifact-canvas-heading">
            <div>
              <p className="pane-kicker">Artifact canvas</p>
              <h1>{activeRun?.id || "Coding run"}</h1>
              <p className="canvas-requirement">{activeRun?.requirement || "Plan, inspect changes, and verify the isolated workspace."}</p>
            </div>
            {activeRun && <span className={`status-chip ${statusClass}`}>{displayStatus(activeRun)}</span>}
          </div>
          <div className="artifact-tabs" role="tablist" aria-label="Run artifact tabs">
            {[["plan", "Plan"], ["changes", "Changes"], ["verify", "Verify & Logs"], ["trace", "Trace"], ["eval", "Eval"]].map(([value, label]) => (
              <button
                key={value}
                role="tab"
                aria-selected={tab === value}
                className={tab === value ? "artifact-tab active" : "artifact-tab"}
                type="button"
                onClick={() => setTab(value)}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="artifact-tab-panel">
            {tab === "plan" && (
              <section className="plan-artifact" aria-label="Agent plan">
                {activeRun?.plan ? (
                  <>
                    <div className="plan-summary-block">
                      <p className="pane-kicker">Agent plan</p>
                      <h2>{activeRun.plan.summary || "Implementation plan"}</h2>
                    </div>
                    <div className="plan-section">
                      <h3>Steps</h3>
                      {planItems(activeRun.plan.steps).length ? (
                        <ol className="plan-steps">{planItems(activeRun.plan.steps).map((step, index) => <li key={`${index}-${step}`}>{step}</li>)}</ol>
                      ) : <p className="muted-copy">No steps have been recorded.</p>}
                    </div>
                    <div className="plan-columns">
                      <div className="plan-section">
                        <h3>Candidate files</h3>
                        {planItems(activeRun.plan.candidateFiles).length ? <ul>{planItems(activeRun.plan.candidateFiles).map((file) => <li key={file}><code>{file}</code></li>)}</ul> : <p className="muted-copy">No candidate files listed.</p>}
                      </div>
                      <div className="plan-section">
                        <h3>Verification strategy</h3>
                        {planItems(activeRun.plan.verificationStrategy).length ? <ul>{planItems(activeRun.plan.verificationStrategy).map((item, index) => <li key={`${index}-${item}`}>{item}</li>)}</ul> : <p className="muted-copy">No verification strategy recorded.</p>}
                      </div>
                    </div>
                    <div className="plan-section">
                      <h3>Risks</h3>
                      {planItems(activeRun.plan.risks).length ? <ul className="risk-list">{planItems(activeRun.plan.risks).map((risk, index) => <li key={`${index}-${risk}`}>{risk}</li>)}</ul> : <p className="muted-copy">No risks listed.</p>}
                    </div>
                    {activeRun.status === "awaiting_plan_approval" && (
                      <div className="gate-actions plan-gate-actions">
                        <button className="button button-primary" type="button" disabled={actionLoading} onClick={() => approveGate("plan")}>
                          Approve Plan
                        </button>
                        <button className="button button-quiet-danger" type="button" disabled={actionLoading} onClick={() => approveGate("plan", "reject")}>
                          Reject
                        </button>
                      </div>
                    )}
                  </>
                ) : (
                  <div className="artifact-empty-state">
                    <span className="empty-state-index">01</span>
                    <h2>Plan artifact not available yet</h2>
                    <p>The run will add its plan here after workspace exploration.</p>
                  </div>
                )}
              </section>
            )}

            {tab === "changes" && (
              <UnifiedDiffView patchText={patchText} changedFiles={changedFiles} additions={additions} deletions={deletions} />
            )}

            {tab === "verify" && (
              <section className="verification-artifact" aria-label="Verification and logs">
                <div className="receipt-heading">
                  <div>
                    <p className="pane-kicker">Quality gate</p>
                    <h2>Verification receipt</h2>
                  </div>
                  {receipt && <span className={receipt.passed ? "receipt-result passed" : "receipt-result failed"}>{receipt.passed ? "Passed" : "Failed"}</span>}
                </div>
                {receipt ? (
                  <dl className="receipt-grid">
                    <div><dt>Profile</dt><dd>{receipt.profileId || "—"}</dd></div>
                    <div><dt>Tests passed / executed</dt><dd>{formatCount(receipt.testsPassed)} / {formatCount(receipt.testsExecuted)}</dd></div>
                    <div><dt>Patch hash</dt><dd title={receipt.patchHash || ""}>{shortHash(receipt.patchHash)}</dd></div>
                    <div><dt>Duration</dt><dd>{Number(receipt.durationMs) || 0} ms</dd></div>
                    <div className="receipt-wide"><dt>Failure reason</dt><dd>{receipt.failureReason || receipt.error?.message || "—"}</dd></div>
                  </dl>
                ) : <p className="muted-copy">Verification has not produced a receipt yet.</p>}
                <div className="terminal-card">
                  <div className="terminal-heading"><span>Verification output</span><span className="terminal-live-dot" aria-hidden="true" /></div>
                  {receipt?.stdoutTail && <div className="terminal-stream"><h3>stdout</h3><pre>{receipt.stdoutTail}</pre></div>}
                  {receipt?.stderrTail && <div className="terminal-stream terminal-stream--stderr"><h3>stderr</h3><pre>{receipt.stderrTail}</pre></div>}
                  {(activeRun?.error?.message || activeRun?.error?.reason || activeRun?.error?.detail) && (
                    <div className="terminal-stream terminal-stream--stderr"><h3>failure</h3><pre>{activeRun.error.message || activeRun.error.reason || activeRun.error.detail}</pre></div>
                  )}
                  {!receipt?.stdoutTail && !receipt?.stderrTail && !activeRun?.error && <p className="terminal-empty">No verification output recorded.</p>}
                </div>
              </section>
            )}
            {tab === "trace" && <TraceWaterfallPanel run={activeRun} />}
            {tab === "eval" && <EvalDashboardPanel />}
          </div>
        </section>

        <aside className="workbench-right-rail" aria-label="Activity and telemetry">
          <details className="activity-panel" open>
            <summary><span><span className="pane-kicker">Live feed</span><strong>Activity timeline</strong></span><span className="activity-count">{activityItems.length}</span></summary>
            {activityItems.length > 0 ? (
              <ol className="activity-list">
                {activityItems.map((event, index) => (
                  <li className={`activity-event activity-event--${eventTone(event.type)}`} key={`${event.seq || event.timestamp || "event"}-${index}`}>
                    <span className="activity-marker" aria-hidden="true" />
                    <div><strong>{eventLabel(event)}</strong><time>{event.timestamp ? new Date(event.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "Live"}</time></div>
                  </li>
                ))}
              </ol>
            ) : <p className="rail-empty">Run activity will stream here.</p>}
          </details>
          <section className="telemetry-panel" aria-label="Telemetry">
            <div className="pane-title-row"><div><p className="pane-kicker">Run metrics</p><h2>Telemetry</h2></div></div>
            <dl className="telemetry-table">
              <div><dt>Turns</dt><dd>{formatCount(runUsage.turns)}</dd></div>
              <div><dt>Tool calls</dt><dd>{formatCount(runUsage.toolCalls)}</dd></div>
              <div><dt>Repair rounds</dt><dd>{formatCount(activeRun?.repairRounds)}</dd></div>
              <div><dt>Total tokens</dt><dd>{formatCount(runUsage.totalTokens)}</dd></div>
              <div><dt>Cached tokens</dt><dd>{formatCount(runUsage.cachedTokens)}</dd></div>
              <div><dt>Latency</dt><dd>{formatCount(runUsage.latencyMs)} ms</dd></div>
            </dl>
          </section>
        </aside>
      </div>

      <footer className="delivery-dock" aria-label="Delivery actions">
        <div className="dock-status">
          <span className={`dock-status-mark ${activeRun?.status === "failed" || activeRun?.status === "stalled" ? "is-failure" : activeRun?.status === "committed" ? "is-success" : ""}`} aria-hidden="true" />
          <div><p className="pane-kicker">Run state</p><strong>{displayStatus(activeRun)}</strong></div>
          {currentPatchHash && <code title={currentPatchHash}>patch {shortHash(currentPatchHash)}</code>}
        </div>
        <div className="dock-actions">
          {activeRun && CANCELABLE_STATUSES.has(activeRun.status) && (
            <button className="button button-quiet-danger" type="button" disabled={actionLoading} onClick={cancelActiveRun}>Cancel Run</button>
          )}
          {COMMIT_ELIGIBLE_STATUSES.has(activeRun?.status) && currentPatchHash && !deliveryApproved && (
            <>
              <button className="button button-primary" type="button" disabled={actionLoading} onClick={() => approveGate("delivery")}>
                Approve Delivery
              </button>
              {activeRun.status === "awaiting_delivery_approval" && <button className="button button-quiet-danger" type="button" disabled={actionLoading} onClick={() => approveGate("delivery", "reject")}>Reject</button>}
            </>
          )}
          {COMMIT_ELIGIBLE_STATUSES.has(activeRun?.status) && delivery?.canCommit && deliveryApproved && checklistReady && (
            <button className="button button-primary" type="button" disabled={actionLoading || !delivery?.canCommit} onClick={createIsolatedCommit}>
              Create Isolated Commit
            </button>
          )}
          {delivery?.remoteDisabled === true && <span className="remote-disabled-note">Remote Push/PR disabled in sandbox</span>}
          {activeRun?.status === "committed" && <span className="commit-hash">Commit {activeRun.delivery?.commitHash || delivery?.commitHash || "created"}</span>}
        </div>
      </footer>
    </main>
  );
}

export { CodingRunWorkbench, updateRunFromEvent };
