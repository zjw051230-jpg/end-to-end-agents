import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
  submitRunFollowup,
} from "../../lib/apiClient";
import { UnifiedDiffView } from "./UnifiedDiffView";
import { TraceWaterfallPanel } from "./TraceWaterfallPanel";
import { EvalDashboardPanel } from "./EvalDashboardPanel";
import { useVoiceInput, VoiceInputButton } from "./useVoiceInput";
import { useDemoPlayback } from "./demoPlayback";
import { DEMO_SCENARIOS } from "./demoScenarios";
import DemoThreadView from "./DemoThreadView";
import { AlertCircleIcon, ArchiveStatsIcon, ArrowRightIcon, ArrowUpIcon, BrandEmblemIcon, CheckCircleIcon, ChevronRightIcon, ClockTraceIcon, CloseIcon, DiffCompareIcon, FileEditIcon, FlagIcon, FolderCodeIcon, ListSortIcon, SearchIcon, SettingsSlidersIcon, StopSquareIcon, UserAvatarIcon } from "./StudioIcons";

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
  "run.followup", "assistant.message",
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
  if (!run) return "暂无任务";
  const labels = {
    queued: "排队中",
    preview_ready: "已就绪",
    awaiting_plan_approval: "待确认计划",
    awaiting_delivery_approval: "待确认提交",
    running: "进行中",
    verifying: "自动验证中",
    repairing: "修复中",
    verified: "已验证",
    committed: "已提交",
    pr_created: "已创建 PR",
    failed: "失败",
    stalled: "失败",
    cancelled: "已取消",
    interrupted: "已取消",
  };
  return labels[run.status] || "进行中";
}

function statusTone(status) {
  if (["awaiting_plan_approval", "awaiting_delivery_approval"].includes(status)) return "warning";
  if (["verified", "committed", "pr_created"].includes(status)) return "success";
  if (["failed", "stalled"].includes(status)) return "failure";
  if (["cancelled", "interrupted"].includes(status)) return "muted";
  return "active";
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
    case "run.followup": {
      const instruction = payload.instruction || "";
      const seq = event.seq;
      const messages = Array.isArray(next.messages) ? next.messages : [];
      const followUps = Array.isArray(next.followUps) ? next.followUps : [];
      next = {
        ...next,
        followUps: Number.isFinite(Number(seq)) && followUps.some((item) => Number(item.seq) === Number(seq)) ? followUps : [...followUps, { seq, instruction, timestamp: event.timestamp }],
        messages: Number.isFinite(Number(seq)) && messages.some((item) => Number(item.seq) === Number(seq)) ? messages : [...messages, { role: "user", text: instruction, timestamp: event.timestamp, seq }],
        reviewGeneration: payload.reviewGeneration ?? (Number(run.reviewGeneration) || 1) + 1,
        pendingGate: null,
        error: null,
        approvals: Object.fromEntries(Object.entries(next.approvals || {}).filter(([key]) => key !== "delivery")),
        status: "running",
      };
      break;
    }
    case "assistant.message": {
      const text = payload.text || "";
      const messages = Array.isArray(next.messages) ? next.messages : [];
      if (typeof text === "string" && text && !(Number.isFinite(Number(event.seq)) && messages.some((item) => Number(item.seq) === Number(event.seq)))) {
        next = { ...next, messages: [...messages, { role: "assistant", text, timestamp: event.timestamp, seq: event.seq }] };
      }
      break;
    }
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
      if (typeof payload.summary === "string" && payload.summary && !(Number.isFinite(Number(event.seq)) && (next.messages || []).some((item) => Number(item.seq) === Number(event.seq)))) {
        next.messages = [...(Array.isArray(next.messages) ? next.messages : []), { role: "assistant", text: payload.summary, timestamp: event.timestamp, seq: event.seq }];
      }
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
  const toolName = payload.tool || payload.name || "工具";
  const argument = payload.path || payload.filePath || payload.query || payload.command || payload.input || payload.args?.path || payload.args?.query || "";
  const detail = argument ? ` ${toolName === "search_code" && payload.query ? `"${String(argument)}"` : String(argument)}` : "";
  switch (event?.type) {
    case "tool.completed":
    case "tool.started": {
      const toolLabels = { read_file: "读取文件", search_code: "搜索代码", edit_file: "修改文件", write_file: "新建文件", run_tests: "运行测试", run_command: "运行命令" };
      const label = toolLabels[toolName] || toolName;
      return `${label}${detail}${event.type === "tool.completed" ? ` · ${payload.summary || payload.status || "已完成"}` : ""}`;
    }
    case "approval.requested":
      return payload.gate === "delivery" ? "等待确认提交" : "等待确认计划";
    case "approval.granted":
      return payload.gate === "delivery" ? "已批准提交" : "计划已通过确认";
    case "approval.rejected":
      return payload.gate === "delivery" ? "已驳回提交" : "已驳回计划";
    case "verification.started":
      return "自动验证已开始";
    case "verification.completed":
      return payload.passed === true || payload.receipt?.passed === true ? "验证通过" : "验证结果已记录";
    case "repair.started":
      return "开始新一轮修复";
    case "patch.updated":
      return "代码变更已更新";
    case "run.verified":
      return "验证通过";
    case "plan.created":
      return "已生成执行计划";
    case "run.committed":
      return "已创建隔离提交";
    case "run.failed":
    case "run.stalled":
      return payload.error?.code === "MODEL_RATE_LIMITED" ? "模型限流或额度上限" : payload.error?.message || payload.error?.reason || payload.message || "运行失败";
    case "run.cancelled":
      return "运行已取消";
    case "run.interrupted":
      return "运行已中断";
    default:
      return "运行状态已更新";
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
    return item?.title || item?.description || item?.summary || item?.text || item?.name || item?.path || Object.values(item || {}).filter((entry) => typeof entry === "string" || typeof entry === "number").join(" · ") || "";
  });
}

const EXPLORE_TOOLS = new Set(["read_file", "search_code", "search_files", "list_files", "git_diff"]);
const EDIT_TOOLS = new Set(["edit_file", "create_file", "write_file"]);

function threadEventDetails(event) {
  return event?.payload && typeof event.payload === "object" ? event.payload : {};
}

function threadToolName(event) {
  const payload = threadEventDetails(event);
  return String(payload.tool || payload.name || payload.commandName || "").toLowerCase();
}

function threadEventPath(event) {
  const payload = threadEventDetails(event);
  const args = payload.args || {};
  if (payload.relativePath || payload.path || payload.filePath || payload.file || args.path || args.filePath) return payload.relativePath || payload.path || payload.filePath || payload.file || args.path || args.filePath;
  const match = String(payload.summary || "").match(/(?:edit_file|create_file):\s*(.+?)(?:\s*(?:\(|$))/);
  return match?.[1]?.trim() || "";
}

function isVerificationAction(event) {
  return event?.type === "verification.completed" || (event?.type === "tool.completed" && ["run_verification", "run_tests"].includes(threadToolName(event)));
}

function threadActionType(event) {
  if (isVerificationAction(event)) return "verify";
  if (event?.type !== "tool.completed") return "";
  const tool = threadToolName(event);
  if (EXPLORE_TOOLS.has(tool)) return "explore";
  if (EDIT_TOOLS.has(tool)) return "edit";
  return "";
}

function verificationReceipt(event) {
  const payload = threadEventDetails(event);
  return payload.receipt || payload;
}

function groupSummary(type, groupEvents) {
  if (type === "explore") {
    const paths = new Set(groupEvents.map(threadEventPath).filter(Boolean));
    const searches = groupEvents.filter((event) => ["search_code", "search_files"].includes(threadToolName(event))).length;
    const pieces = [];
    if (paths.size) pieces.push(`探索了 ${paths.size} 个文件`);
    if (searches) pieces.push(`${searches} 次搜索`);
    return pieces.join(" · ") || "探索代码库";
  }
  if (type === "edit") {
    const payload = groupEvents.map(threadEventDetails);
    const paths = new Set(groupEvents.map(threadEventPath).filter(Boolean));
    const additions = payload.reduce((sum, item) => sum + (Number(item.additions) || 0), 0);
    const deletions = payload.reduce((sum, item) => sum + (Number(item.deletions) || 0), 0);
    const count = paths.size || groupEvents.length;
    const suffix = additions || deletions ? ` (+${additions} −${deletions})` : "";
    return `修改了 ${count} 个文件${suffix}`;
  }
  const receipt = verificationReceipt(groupEvents[groupEvents.length - 1]);
  const passed = receipt.passed === true;
  const testsPassed = Number(receipt.testsPassed ?? receipt.passedCount);
  const testsExecuted = Number(receipt.testsExecuted ?? receipt.totalTests);
  const testSummary = Number.isFinite(testsPassed) && Number.isFinite(testsExecuted) && testsExecuted > 0 ? ` · ${testsPassed}/${testsExecuted}` : "";
  const duration = Number(receipt.durationMs ?? threadEventDetails(groupEvents[groupEvents.length - 1]).durationMs);
  const durationSummary = Number.isFinite(duration) && duration > 0 ? ` · ${duration} ms` : "";
  return `${passed ? "测试通过" : "测试未通过"}${receipt.profileId ? ` (${receipt.profileId})` : ""}${testSummary}${durationSummary}`;
}

function groupThreadActions(events = []) {
  const groups = [];
  const canonicalVerificationSteps = new Set(events.filter((event) => event?.type === "verification.completed").map((event) => event.payload?.verificationId || event.payload?.stepId || event.payload?.runId || "canonical"));
  events.forEach((event) => {
    // A completed tool call is the durable transcript record; its started event
    // is intentionally omitted so each action appears only once.
    const type = threadActionType(event);
    if (!type) return;
    if (event.type === "tool.completed" && ["run_verification", "run_tests"].includes(threadToolName(event)) && canonicalVerificationSteps.has(event.payload?.verificationId || event.payload?.stepId || event.payload?.runId || "canonical")) return;
    const previous = groups[groups.length - 1];
    if (previous?.type === type) previous.events.push(event);
    else groups.push({ type, events: [event] });
  });
  return groups.map((group) => {
    const durationMs = group.events.reduce((sum, event) => sum + (Number(event.durationMs ?? threadEventDetails(event).durationMs) || 0), 0);
    return { ...group, summary: groupSummary(group.type, group.events), durationMs };
  });
}

function formatThreadTime(value) {
  const time = value ? new Date(value) : null;
  return time && Number.isFinite(time.getTime())
    ? time.toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" })
    : "";
}

function threadMessageText(message) {
  if (typeof message === "string") return message;
  return message?.content || message?.text || message?.instruction || message?.message || message?.summary || "";
}

function threadMessageRole(message) {
  const role = String(message?.role || message?.type || message?.speaker || "").toLowerCase();
  return role.includes("assistant") ? "assistant" : role.includes("user") ? "user" : "assistant";
}

const failureDiagnosis = {
  TARGET_REPO_NOT_FOUND: "未找到目标代码仓库，请在运行设置中切换为「内置 Patchboard」或检查本地路径是否存在。",
  MODEL_RATE_LIMITED: "模型 API 触发限流或额度上限（429），请稍后重试或检查模型套餐用量。",
  MODEL_TIMEOUT: "模型响应超时，可点击下方按钮重试或缩小单次需求范围。",
  BUDGET_EXHAUSTED: "已达到本次运行的轮次或工具调用上限，建议将大需求拆分为更聚焦的步骤后重试。",
  AGENT_LOOP_STALLED: "检测到执行陷入重复循环已自动停止，可调整需求描述后重试。",
};
const TERMINAL_FAILURES = new Set(["failed", "stalled", "cancelled", "interrupted"]);

function CodingRunWorkbench({ config, defaultTargetLabel = "Patchboard", defaultTargetIsBuiltIn = !config?.targetRepoExplicit, activeSection: activeSectionProp, onSectionChange }) {
  const [mode, setMode] = useState("live");
  const modeRef = useRef("live");
  const demoPlayback = useDemoPlayback();
  const [runs, setRuns] = useState([]);
  const [activeRun, setActiveRun] = useState(null);
  const [requirement, setRequirement] = useState("");
  const [selectedStarter, setSelectedStarter] = useState("");
  const [armedDemoId, setArmedDemoId] = useState(null);
  const savedLiveDraftRef = useRef(null);
  const [targetPath, setTargetPath] = useState("");
  const [selectedTargetMode, setSelectedTargetMode] = useState("default");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [localSection, setLocalSection] = useState("runs");
  const [requirePlanApproval, setRequirePlanApproval] = useState(true);
  const [requireDeliveryApproval, setRequireDeliveryApproval] = useState(true);
  const [events, setEvents] = useState([]);
  const [delivery, setDelivery] = useState(null);
  const [patchText, setPatchText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [actionLoading, setActionLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [traceOpen, setTraceOpen] = useState(false);
  const [diffDrawerOpen, setDiffDrawerOpen] = useState(false);
  const [diffSelectedPath, setDiffSelectedPath] = useState("");
  const [followupInstruction, setFollowupInstruction] = useState("");
  const [followupSubmitting, setFollowupSubmitting] = useState(false);
  const [followupStreamNonce, setFollowupStreamNonce] = useState(0);
  const requirementRef = useRef(null);
  const followupRef = useRef(null);
  const armedDemoIdRef = useRef(null);
  const appendRequirementTranscript = useCallback((text) => {
    const displayedRequirement = DEMO_SCENARIOS.find((item) => item.id === armedDemoIdRef.current)?.requirement ?? requirement;
    draftRevisionRef.current += 1;
    armedDemoIdRef.current = null;
    setArmedDemoId(null);
    savedLiveDraftRef.current = null;
    setRequirement(`${displayedRequirement}${displayedRequirement && !/\s$/.test(displayedRequirement) ? " " : ""}${text}`);
    setSelectedStarter("");
  }, [requirement]);
  const appendFollowupTranscript = useCallback((text) => setFollowupInstruction((current) => `${current}${current && !/\s$/.test(current) ? " " : ""}${text}`), []);
  const composerVoice = useVoiceInput({ onTranscript: appendRequirementTranscript });
  const followupVoice = useVoiceInput({ onTranscript: appendFollowupTranscript });
  const activeSection = activeSectionProp ?? localSection;
  const setActiveSection = onSectionChange ?? setLocalSection;
  const standalone = activeSectionProp === undefined;
  const activeRunRef = useRef(activeRun);
  const selectedRunIdRef = useRef(null);
  const seenEventSeqRef = useRef(new Set());
  const lastEventSeqRef = useRef(0);
  const runGenerationRef = useRef(0);
  const submittingRef = useRef(false);
  const followupSubmittingRef = useRef(false);
  const manuallyClosedDiffRunRef = useRef(null);
  const eventStreamRunRef = useRef(null);
  const eventSourceRef = useRef(null);
  const pollTimerRef = useRef(null);
  const elapsedTimerRef = useRef(null);
  const operationCounterRef = useRef(0);
  const submitOperationRef = useRef(0);
  const latestCreateOperationRef = useRef(0);
  const followupOperationRef = useRef(0);
  const actionOperationRef = useRef(0);
  const liveSelectionRevisionRef = useRef(0);
  const draftRevisionRef = useRef(0);
  const pendingCreatedTaskIdRef = useRef(null);
  const initialLiveSelectionDoneRef = useRef(false);
  const deferredInitialLiveSelectionRef = useRef(false);
  const deferredInitialTaskIdRef = useRef(null);
  const userSelectedLiveTaskRef = useRef(false);

  useEffect(() => {
    if (modeRef.current !== "live") return undefined;
    if (!activeRun?.id || !["running", "queued", "verifying", "repairing", "preview_ready"].includes(activeRun.status)) return undefined;
    const started = Date.parse(activeRun.startedAt || activeRun.createdAt) || Date.now();
    const updateElapsed = () => { if (modeRef.current === "live") setElapsedSeconds(Math.max(0, Math.floor((Date.now() - started) / 1000))); };
    updateElapsed();
    const timer = window.setInterval(updateElapsed, 1000);
    elapsedTimerRef.current = timer;
    return () => { window.clearInterval(timer); if (elapsedTimerRef.current === timer) elapsedTimerRef.current = null; };
  }, [activeRun?.id, activeRun?.status, activeRun?.startedAt, activeRun?.createdAt, mode]);

  const updateRun = useCallback((incoming) => {
    const next = runFromResponse(incoming);
    if (!next?.id) return;
    const current = activeRunRef.current;
    if (current?.id === next.id && Number.isFinite(lastEventSeqRef.current)
      && Number(next.lastSeq || 0) < lastEventSeqRef.current) return;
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
      const next = updateRunFromEvent({ ...currentRun, lastSeq: Number.isFinite(sequence) ? Math.max(Number(currentRun.lastSeq) || 0, sequence) : currentRun.lastSeq }, event);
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
        setRuns((current) => {
          const byId = new Map();
          [...current, ...listedRuns].forEach((run) => { if (run?.id && !byId.has(run.id)) byId.set(run.id, run); });
          return [...byId.values()].sort((left, right) => String(right.createdAt || "").localeCompare(String(left.createdAt || "")));
        });
        initialLiveSelectionDoneRef.current = true;
        if (modeRef.current !== "live") {
          deferredInitialLiveSelectionRef.current = true;
          const candidate = listedRuns.find((run) => isActiveStatus(run.status));
          if (candidate && !userSelectedLiveTaskRef.current) deferredInitialTaskIdRef.current = candidate.id;
          return;
        }
        if (userSelectedLiveTaskRef.current || activeRunRef.current?.id) return;
        const newestPending = listedRuns.find((run) => isActiveStatus(run.status)) || null;
        if (newestPending) {
          armedDemoIdRef.current = null;
          setArmedDemoId(null);
          savedLiveDraftRef.current = null;
          activeRunRef.current = newestPending;
          selectedRunIdRef.current = newestPending.id;
          setActiveRun(newestPending);
        }
      })
      .catch((requestError) => {
        if (mounted && modeRef.current === "live") setLoadError(requestError.response?.data?.error || requestError.message || "Unable to load runs");
      });
    return () => { mounted = false; };
  }, []);

  useEffect(() => {
    if (!activeRun?.id || selectedRunIdRef.current === activeRun.id) return;
    selectedRunIdRef.current = activeRun.id;
  }, [activeRun?.id]);

  useEffect(() => {
    if (mode !== "live" || modeRef.current !== "live") return undefined;
    const runId = activeRun?.id;
    if (!runId) return undefined;
    let disposed = false;
    let pollTimer = null;
    let polling = false;
    let source = null;
    if (eventStreamRunRef.current !== runId) {
      eventStreamRunRef.current = runId;
      seenEventSeqRef.current = new Set();
      lastEventSeqRef.current = 0;
      setEvents([]);
    }

    const generation = runGenerationRef.current;
    const isCurrent = () => !disposed && modeRef.current === "live" && selectedRunIdRef.current === runId && runGenerationRef.current === generation;
    const refreshSnapshot = async () => {
      if (!isCurrent()) return null;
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
      if (polling || !isCurrent()) return;
      polling = true;
      try {
        try {
          if (!isCurrent()) return;
          const eventResponse = await fetchRunEvents(runId, lastEventSeqRef.current);
          if (!isCurrent()) return;
          const newEvents = Array.isArray(eventResponse?.events) ? eventResponse.events : [];
          newEvents.forEach(ingestEvent);
        } catch {
          // A snapshot refresh can still recover the latest run state.
        }
        if (!isCurrent()) return;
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
      if (!isCurrent()) return;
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
          eventSourceRef.current = source;
          EVENT_TYPES.forEach((type) => source.addEventListener(type, (message) => {
            if (!isCurrent() || eventSourceRef.current !== source) return;
            const event = eventFromMessage(message);
            ingestEvent(event);
            if (["approval.rejected", "run.committed", "run.pr_created", "run.stalled", "run.failed", "run.cancelled", "run.interrupted"].includes(event?.type)) {
              source?.close?.();
            }
          }));
          source.onerror = () => {
            if (!isCurrent() || eventSourceRef.current !== source || pollTimer || TERMINAL_STATUSES.has(activeRunRef.current?.status)) return;
            source?.close?.();
            poll();
            pollTimer = window.setInterval(poll, 4000);
            pollTimerRef.current = pollTimer;
          };
          return;
        } catch {
          // Use the polling path when EventSource construction is unavailable.
        }
      }
      poll();
      pollTimer = window.setInterval(poll, 4000);
      pollTimerRef.current = pollTimer;
    };

    bootstrap();
    return () => {
      disposed = true;
      source?.close?.();
      if (pollTimer) window.clearInterval(pollTimer);
      if (eventSourceRef.current === source) eventSourceRef.current = null;
      if (pollTimerRef.current === pollTimer) pollTimerRef.current = null;
    };
  }, [activeRun?.id, followupStreamNonce, ingestEvent, updateRun, mode]);

  useLayoutEffect(() => {
    if (mode !== "live" || modeRef.current !== "live") return undefined;
    const runId = activeRun?.id;
    if (!runId) return undefined;
    setDelivery(null);
    setPatchText("");
    if (!["verified", "awaiting_delivery_approval", "committed"].includes(activeRun.status)) return undefined;
    let disposed = false;
    const generation = runGenerationRef.current;
    const expectedPatchHash = activeRun?.patchSummary?.patchHash || activeRun?.pendingGate?.patchHash || "";
    const isCurrent = () => !disposed && selectedRunIdRef.current === runId && runGenerationRef.current === generation;
    const loadPatchArtifact = () => Promise.resolve()
      .then(() => {
        if (modeRef.current !== "live" || runGenerationRef.current !== generation || selectedRunIdRef.current !== runId || !isCurrent()) return null;
        return fetchArtifactContent(runId, "patch.diff");
      })
      .then((artifact) => {
        if (!artifact || !isCurrent()) return;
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
  }, [activeRun?.id, activeRun?.status, activeRun?.approvals?.delivery?.patchHash, activeRun?.patchSummary?.patchHash, activeRun?.reviewGeneration, mode]);

  const changedFiles = delivery?.changedFiles || activeRun?.patchSummary?.changedFiles || [];
  const additions = delivery?.additions ?? activeRun?.patchSummary?.additions ?? 0;
  const deletions = delivery?.deletions ?? activeRun?.patchSummary?.deletions ?? 0;
  const currentPatchHash = activeRun?.patchSummary?.patchHash || delivery?.currentPatchHash || activeRun?.pendingGate?.patchHash || "";
  const currentReviewGeneration = Number(delivery?.reviewGeneration ?? activeRun?.pendingGate?.reviewGeneration ?? activeRun?.reviewGeneration) || 1;
  const previewMatchesCurrentPatch = Boolean(delivery?.currentPatchHash && (!activeRun?.patchSummary?.patchHash || delivery.currentPatchHash === activeRun.patchSummary.patchHash)
    && (!delivery?.reviewGeneration || !activeRun?.reviewGeneration || Number(delivery.reviewGeneration) === Number(activeRun.reviewGeneration)));
  const receipt = activeRun?.latestVerificationReceipt || activeRun?.verificationReceipt || delivery?.verificationReceipt || null;
  const pendingGate = activeRun?.pendingGate?.gate || (
    activeRun?.status === "awaiting_plan_approval" ? "plan" : activeRun?.status === "awaiting_delivery_approval" ? "delivery" : null
  );
  const deliveryApproved = Boolean(activeRun?.approvals?.delivery?.patchHash && activeRun.approvals.delivery.patchHash === currentPatchHash
    && (!activeRun?.approvals?.delivery?.reviewGeneration || !activeRun?.reviewGeneration || Number(activeRun.approvals.delivery.reviewGeneration) === Number(activeRun.reviewGeneration)));
  const checklistReady = Boolean(delivery?.checklist?.ready);
  const threadGroups = useMemo(() => groupThreadActions(events), [events]);
  const assistantMessages = useMemo(() => (Array.isArray(activeRun?.messages) ? activeRun.messages : [])
    .filter((message) => threadMessageRole(message) === "assistant" && threadMessageText(message)), [activeRun?.messages]);
  const userMessages = useMemo(() => {
    const fromMessages = (Array.isArray(activeRun?.messages) ? activeRun.messages : [])
      .filter((message) => threadMessageRole(message) === "user" && threadMessageText(message));
    const followups = (Array.isArray(activeRun?.followUps) ? activeRun.followUps : [])
      .map((message) => typeof message === "string" ? { role: "user", content: message } : message)
      .filter((message) => threadMessageText(message));
    const messages = [...fromMessages, ...followups].sort((left, right) => {
      const leftSeq = Number(left.seq), rightSeq = Number(right.seq);
      return Number.isFinite(leftSeq) && Number.isFinite(rightSeq) ? leftSeq - rightSeq : 0;
    });
    if (!messages.some((message) => threadMessageText(message).trim() === String(activeRun?.requirement || "").trim())) {
      messages.unshift({ role: "user", content: activeRun?.requirement || "" });
    }
    return messages;
  }, [activeRun?.messages, activeRun?.followUps, activeRun?.requirement]);
  const assistantSummary = (assistantMessages.length ? threadMessageText(assistantMessages[assistantMessages.length - 1]) : "")
    || activeRun?.summary || activeRun?.result?.summary || activeRun?.delivery?.summary || "";
  const conversationMessages = useMemo(() => {
    const source = [
      ...(Array.isArray(activeRun?.messages) ? activeRun.messages : []),
      ...(Array.isArray(activeRun?.followUps) ? activeRun.followUps : []).map((message) => typeof message === "string" ? { role: "user", text: message } : { ...message, role: "user", text: message.text || message.instruction || message.content }),
    ].filter((message) => threadMessageText(message) && threadMessageText(message).trim() !== String(activeRun?.requirement || "").trim());
    const seen = new Set();
    return source.filter((message) => {
      const key = Number.isFinite(Number(message.seq)) ? `seq:${message.seq}` : `${threadMessageRole(message)}:${threadMessageText(message)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).sort((left, right) => {
      const leftSeq = Number(left.seq), rightSeq = Number(right.seq);
      return Number.isFinite(leftSeq) && Number.isFinite(rightSeq) ? leftSeq - rightSeq : 0;
    });
  }, [activeRun?.messages, activeRun?.followUps, activeRun?.requirement]);

  function disarmDemoPreset() {
    armedDemoIdRef.current = null;
    setArmedDemoId(null);
    savedLiveDraftRef.current = null;
  }

  function returnToLiveDraft() {
    const scenario = DEMO_SCENARIOS.find((item) => item.id === armedDemoIdRef.current);
    if (scenario) {
      draftRevisionRef.current += 1;
      setRequirement(scenario.requirement);
      setSelectedStarter("");
    }
    disarmDemoPreset();
  }

  function armDemoPreset(scenarioId) {
    const scenario = DEMO_SCENARIOS.find((item) => item.id === scenarioId);
    if (!scenario) return;
    if (!armedDemoIdRef.current) {
      savedLiveDraftRef.current = { requirement, selectedStarter, draftRevision: draftRevisionRef.current };
    }
    setLoadError("");
    armedDemoIdRef.current = scenario.id;
    setArmedDemoId(scenario.id);
    setActiveSection("runs");
    window.requestAnimationFrame(() => requirementRef.current?.focus());
  }

  async function submitRun(event) {
    event.preventDefault();
    if (modeRef.current !== "live") return;
    if (armedDemoIdRef.current) {
      const scenarioId = armedDemoIdRef.current;
      disarmDemoPreset();
      enterDemo(scenarioId, { autoplay: true, autoAdvanceGates: true });
      return;
    }
    const generation = runGenerationRef.current;
    if (submittingRef.current || submitting || !requirement.trim()) return;
    const operationId = ++operationCounterRef.current;
    submitOperationRef.current = operationId;
    latestCreateOperationRef.current = operationId;
    liveSelectionRevisionRef.current += 1;
    const selectionRevision = liveSelectionRevisionRef.current;
    const draftRevision = draftRevisionRef.current;
    submittingRef.current = true;
    setSubmitting(true);
    setLoadError("");
    setDelivery(null);
    setPatchText("");
    try {
      const response = await submitAutonomousRun({
        requirement: requirement.trim(),
        requirePlanApproval,
        requireDeliveryApproval,
        ...(selectedTargetMode === "patchboard" ? { targetKind: "patchboard" } : {}),
        ...(selectedTargetMode === "custom" ? { targetPath: targetPath.trim() } : {}),
      });
      const newRun = runFromResponse(response);
      if (newRun?.id) {
        const codingRun = { kind: "coding_run", ...newRun };
        setRuns((current) => [codingRun, ...current.filter((run) => run.id !== codingRun.id)]);
        if (modeRef.current === "demo") {
          if (liveSelectionRevisionRef.current === selectionRevision) pendingCreatedTaskIdRef.current = { id: codingRun.id, revision: selectionRevision, draftRevision };
        } else if (modeRef.current === "live" && latestCreateOperationRef.current === operationId && liveSelectionRevisionRef.current === selectionRevision) {
          runGenerationRef.current += 1;
          selectedRunIdRef.current = codingRun.id;
          activeRunRef.current = codingRun;
          setActiveRun(codingRun);
          setTraceOpen(false);
          setDiffDrawerOpen(false);
          if (draftRevisionRef.current === draftRevision) setRequirement("");
        }
      }
    } catch (requestError) {
      if (modeRef.current === "live" && runGenerationRef.current === generation) setLoadError(requestError.response?.data?.error || requestError.message || "Unable to start the run");
    } finally {
      if (submitOperationRef.current === operationId) {
        submitOperationRef.current = 0;
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  }

  async function submitFollowup(event) {
    event.preventDefault();
    if (modeRef.current !== "live") return;
    const instruction = followupInstruction.trim();
    const runId = activeRun?.id;
    if (!runId || !instruction || followupSubmittingRef.current) return;
    const generation = runGenerationRef.current;
    const operationId = ++operationCounterRef.current;
    followupOperationRef.current = operationId;
    const isCurrent = () => selectedRunIdRef.current === runId && runGenerationRef.current === generation;
    followupSubmittingRef.current = true;
    setFollowupSubmitting(true);
    setLoadError("");
    try {
      const response = await submitRunFollowup(runId, instruction);
      if (!isCurrent()) return;
      const returnedRun = runFromResponse(response);
      const streamed = activeRunRef.current;
      const current = returnedRun?.id === runId && Number(returnedRun.lastSeq || 0) >= lastEventSeqRef.current ? returnedRun : streamed;
      const messages = Array.isArray(current?.messages) ? current.messages : [];
      const alreadyIncluded = messages.some((message) => threadMessageRole(message) === "user" && threadMessageText(message).trim() === instruction);
      const nextRun = {
        ...current,
        id: runId,
        status: isActiveStatus(current?.status) ? current.status : "running",
        pendingGate: null,
        delivery: null,
        approvals: Object.fromEntries(Object.entries(current?.approvals || {}).filter(([key]) => key !== "delivery")),
        messages: alreadyIncluded ? messages : [...messages, { role: "user", content: instruction }],
      };
      updateRun(nextRun);
      setDelivery(null);
      setPatchText("");
      setFollowupInstruction("");
      setDiffDrawerOpen(false);
      manuallyClosedDiffRunRef.current = null;
      setFollowupStreamNonce((nonce) => nonce + 1);
    } catch (requestError) {
      if (isCurrent()) setLoadError(requestError.response?.data?.error || requestError.message || "Unable to continue the run");
    } finally {
      if (followupOperationRef.current === operationId) {
        followupOperationRef.current = 0;
        followupSubmittingRef.current = false;
        if (isCurrent() && modeRef.current === "live") setFollowupSubmitting(false);
      }
    }
  }

  async function approveGate(gate, decision = "approve") {
    if (modeRef.current !== "live") return;
    if (!activeRun?.id) return;
    const runId = activeRun.id;
    const generation = runGenerationRef.current;
    const operationId = ++operationCounterRef.current;
    actionOperationRef.current = operationId;
    const isCurrent = () => selectedRunIdRef.current === runId && runGenerationRef.current === generation;
    setActionLoading(true);
    setLoadError("");
    try {
      const payload = { gate, decision };
      if (gate === "delivery") {
        payload.expectedPatchHash = delivery?.currentPatchHash;
        payload.reviewGeneration = currentReviewGeneration;
      }
      const response = await approveRunGate(runId, payload);
      const nextRun = runFromResponse(response);
      if (isCurrent() && nextRun?.id === runId) updateRun(nextRun);
    } catch (requestError) {
      if (isCurrent()) setLoadError(requestError.response?.data?.error || requestError.message || "Unable to update approval");
    } finally {
      if (actionOperationRef.current === operationId) { actionOperationRef.current = 0; if (isCurrent() && modeRef.current === "live") setActionLoading(false); }
    }
  }

  async function cancelActiveRun() {
    if (modeRef.current !== "live") return;
    if (!activeRun?.id) return;
    const runId = activeRun.id;
    const generation = runGenerationRef.current;
    const operationId = ++operationCounterRef.current;
    actionOperationRef.current = operationId;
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
      if (actionOperationRef.current === operationId) { actionOperationRef.current = 0; if (isCurrent() && modeRef.current === "live") setActionLoading(false); }
    }
  }

  async function createIsolatedCommit() {
    if (modeRef.current !== "live") return;
    if (!activeRun?.id) return;
    const runId = activeRun.id;
    const generation = runGenerationRef.current;
    const operationId = ++operationCounterRef.current;
    actionOperationRef.current = operationId;
    const isCurrent = () => selectedRunIdRef.current === runId && runGenerationRef.current === generation;
    setActionLoading(true);
    setLoadError("");
    try {
      const response = await deliveryCommit(runId, { expectedPatchHash: delivery?.currentPatchHash, reviewGeneration: currentReviewGeneration });
      const nextRun = runFromResponse(response);
      if (isCurrent() && nextRun?.id === runId) updateRun(nextRun);
      if (isCurrent() && response?.delivery) setDelivery(response.delivery);
    } catch (requestError) {
      if (isCurrent()) setLoadError(requestError.response?.data?.error || requestError.message || "Unable to create commit");
    } finally {
      if (actionOperationRef.current === operationId) { actionOperationRef.current = 0; if (isCurrent() && modeRef.current === "live") setActionLoading(false); }
    }
  }

  function selectRun(run) {
    disarmDemoPreset();
    if (modeRef.current === "live" && run.id === activeRunRef.current?.id) return;
    liveSelectionRevisionRef.current += 1;
    userSelectedLiveTaskRef.current = true;
    pendingCreatedTaskIdRef.current = null;
    submitOperationRef.current = 0;
    submittingRef.current = false;
    setSubmitting(false);
    actionOperationRef.current = 0;
    followupOperationRef.current = 0;
    setActionLoading(false);
    followupSubmittingRef.current = false;
    setFollowupSubmitting(false);
    if (modeRef.current === "demo") exitDemo();
    if (activeRunRef.current?.id === run.id && activeRun) return;
    runGenerationRef.current += 1;
    activeRunRef.current = run;
    selectedRunIdRef.current = run.id;
    setActiveRun(run);
    setDelivery(null);
    setPatchText("");
    setTraceOpen(false);
    setDiffDrawerOpen(false);
  }

  function startNewRun() {
    disarmDemoPreset();
    liveSelectionRevisionRef.current += 1;
    userSelectedLiveTaskRef.current = true;
    pendingCreatedTaskIdRef.current = null;
    submitOperationRef.current = 0;
    submittingRef.current = false;
    setSubmitting(false);
    if (modeRef.current === "demo") exitDemo();
    runGenerationRef.current += 1;
    selectedRunIdRef.current = null;
    activeRunRef.current = null;
    setActiveRun(null);
    setDelivery(null);
    setPatchText("");
    setEvents([]);
    setTraceOpen(false);
    setDiffDrawerOpen(false);
    setDiffSelectedPath("");
    setFollowupInstruction("");
    setFollowupSubmitting(false);
    setLoadError("");
    setActionLoading(false);
    draftRevisionRef.current += 1;
    setRequirement("");
    setSelectedStarter("");
    setActiveSection("runs");
    window.requestAnimationFrame(() => requirementRef.current?.focus());
  }

  const starterExamples = [
    { title: "搜索忽略大小写", requirement: "让 Issue 标题搜索不区分大小写，并补充单元测试" },
    { title: "新增任务优先级", requirement: "在表单、接口与列表支持 low / medium / high 优先级" },
    { title: "列表分页与排序", requirement: "为任务列表增加分页参数以及按标题或创建时间排序" },
    { title: "统计排除归档", requirement: "汇总统计默认排除已归档任务，并单独返回归档计数" },
  ];
  const demoPresets = DEMO_SCENARIOS.map((scenario) => ({ id: scenario.id, label: scenario.title }));
  const armedDemoScenario = DEMO_SCENARIOS.find((scenario) => scenario.id === armedDemoId);

  const stages = ["探索", "计划", "修改", "验证"];
  const terminalFailure = TERMINAL_FAILURES.has(activeRun?.status);
  const verificationOccurred = Boolean(activeRun?.latestVerificationReceipt || activeRun?.verificationReceipt || events.some((event) => event.type === "verification.started" || event.type === "verification.completed"));
  const terminalStage = activeRun?.latestVerificationReceipt || verificationOccurred || activeRun?.status === "verifying"
    ? 4 : activeRun?.patchSummary || activeRun?.edits?.length ? 3 : activeRun?.plan ? 2 : 1;
  const completedStage = activeRun?.status === "verified" || ["committed", "pr_created"].includes(activeRun?.status)
    ? 4
    : TERMINAL_FAILURES.has(activeRun?.status) ? terminalStage
    : activeRun?.status === "verifying" ? 4
    : activeRun?.patchSummary || ["repairing"].includes(activeRun?.status)
      ? 3
      : activeRun?.plan || ["awaiting_plan_approval", "awaiting_delivery_approval"].includes(activeRun?.status)
        ? 2
        : 1;

  const workspace = activeRun?.workspace || {};
  const targetName = workspace.targetId || activeRun?.targetId || activeRun?.targetPath || config?.targetRepoPath || "Patchboard";
  const targetDisplayName = String(targetName).replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop() || "Patchboard";
  const commitReady = COMMIT_ELIGIBLE_STATUSES.has(activeRun?.status)
    && previewMatchesCurrentPatch && deliveryApproved && checklistReady && Boolean(delivery?.canCommit);
  const deliveryApprovalRequired = COMMIT_ELIGIBLE_STATUSES.has(activeRun?.status) && !deliveryApproved;
  const availableExternalTargets = (Array.isArray(config?.availableTargets) ? config.availableTargets : [])
    .map((target) => typeof target === "string" ? { label: target, path: target } : target)
    .filter((target) => target && (target.path || target.targetPath || target.targetRepoPath || target.repoPath || target.id))
    .filter((target) => !target.builtIn && target.id !== "patchboard" && target.path !== "builtin:patchboard");

  function enterDemo(scenarioId, options = {}) {
    if (!userSelectedLiveTaskRef.current && !activeRunRef.current?.id) deferredInitialLiveSelectionRef.current = true;
    modeRef.current = "demo";
    setMode("demo");
    runGenerationRef.current += 1;
    submitOperationRef.current = 0;
    followupOperationRef.current = 0;
    actionOperationRef.current = 0;
    submittingRef.current = false;
    followupSubmittingRef.current = false;
    setSubmitting(false);
    setFollowupSubmitting(false);
    setActionLoading(false);
    eventSourceRef.current?.close?.();
    eventSourceRef.current = null;
    if (pollTimerRef.current) window.clearInterval(pollTimerRef.current);
    pollTimerRef.current = null;
    if (elapsedTimerRef.current) window.clearInterval(elapsedTimerRef.current);
    elapsedTimerRef.current = null;
    composerVoice.abort?.();
    followupVoice.abort?.();
    disarmDemoPreset();
    demoPlayback.startScenario(scenarioId, options);
  }

  function handleRailDemoClick(scenarioId) {
    if (modeRef.current === "live" && !activeRunRef.current) armDemoPreset(scenarioId);
    else enterDemo(scenarioId, { autoplay: true, autoAdvanceGates: true });
  }

  function exitDemo() {
    demoPlayback.exit();
    modeRef.current = "live";
    setMode("live");
    const generation = ++runGenerationRef.current;
    const selectionRevision = liveSelectionRevisionRef.current;
    const shouldAutoSelect = deferredInitialLiveSelectionRef.current && !userSelectedLiveTaskRef.current && !activeRunRef.current?.id;
    const pending = pendingCreatedTaskIdRef.current;
    fetchTasks().then((response) => {
      const listedRuns = Array.isArray(response?.tasks) ? response.tasks.filter((run) => run?.kind === "coding_run").sort((left, right) => String(right.createdAt || "").localeCompare(String(left.createdAt || ""))) : [];
      setRuns((current) => {
        const byId = new Map(current.map((run) => [run.id, run]));
        listedRuns.forEach((run) => { if (!byId.has(run.id)) byId.set(run.id, run); });
        return [...byId.values()].sort((left, right) => String(right.createdAt || "").localeCompare(String(left.createdAt || "")));
      });
      let target = null;
      if (pending && pending.revision === selectionRevision && liveSelectionRevisionRef.current === selectionRevision) target = listedRuns.find((run) => run.id === pending.id) || runs.find((run) => run.id === pending.id) || null;
      if (!target && shouldAutoSelect && !userSelectedLiveTaskRef.current && liveSelectionRevisionRef.current === selectionRevision) target = listedRuns.find((run) => isActiveStatus(run.status)) || runs.find((run) => run.id === deferredInitialTaskIdRef.current && isActiveStatus(run.status)) || null;
      if (target && liveSelectionRevisionRef.current === selectionRevision && runGenerationRef.current === generation) {
        armedDemoIdRef.current = null;
        setArmedDemoId(null);
        savedLiveDraftRef.current = null;
        pendingCreatedTaskIdRef.current = null;
        userSelectedLiveTaskRef.current = false;
        activeRunRef.current = target;
        selectedRunIdRef.current = target.id;
        setActiveRun(target);
        if (pending && pending.draftRevision === draftRevisionRef.current) setRequirement("");
        if (modeRef.current !== "live" || runGenerationRef.current !== generation || liveSelectionRevisionRef.current !== selectionRevision || selectedRunIdRef.current !== target.id) return;
        fetchTask(target.id).then((response) => {
          const snapshot = runFromResponse(response);
          if (modeRef.current === "live" && runGenerationRef.current === generation && selectedRunIdRef.current === target.id && snapshot?.id === target.id) updateRun(snapshot);
        }).catch(() => {});
      } else if (activeRunRef.current?.id) {
        const selectedId = activeRunRef.current.id;
        if (modeRef.current !== "live" || runGenerationRef.current !== generation || liveSelectionRevisionRef.current !== selectionRevision || selectedRunIdRef.current !== selectedId) return;
        fetchTask(selectedId).then((response) => {
          const snapshot = runFromResponse(response);
          if (modeRef.current === "live" && runGenerationRef.current === generation && selectedRunIdRef.current === selectedId && snapshot?.id === selectedId) updateRun(snapshot);
        }).catch(() => {});
      }
      if (modeRef.current === "live" && runGenerationRef.current === generation) {
        deferredInitialLiveSelectionRef.current = false;
        deferredInitialTaskIdRef.current = null;
      }
    }).catch(() => {
      if (modeRef.current !== "live" || runGenerationRef.current !== generation) return;
      if (shouldAutoSelect && deferredInitialTaskIdRef.current && !userSelectedLiveTaskRef.current && liveSelectionRevisionRef.current === selectionRevision) {
        const target = runs.find((run) => run.id === deferredInitialTaskIdRef.current && isActiveStatus(run.status));
        if (target) {
          armedDemoIdRef.current = null;
          setArmedDemoId(null);
          savedLiveDraftRef.current = null;
          activeRunRef.current = target;
          selectedRunIdRef.current = target.id;
          setActiveRun(target);
          if (modeRef.current === "live" && runGenerationRef.current === generation && liveSelectionRevisionRef.current === selectionRevision && selectedRunIdRef.current === target.id) fetchTask(target.id).then((response) => {
            const snapshot = runFromResponse(response);
            if (modeRef.current === "live" && runGenerationRef.current === generation && selectedRunIdRef.current === target.id && snapshot?.id === target.id) updateRun(snapshot);
          }).catch(() => {});
        }
      }
      deferredInitialLiveSelectionRef.current = false;
      deferredInitialTaskIdRef.current = null;
    });
  }

  useEffect(() => {
    if (activeSection === "eval" && modeRef.current === "demo") exitDemo();
  }, [activeSection]);

  useEffect(() => {
    manuallyClosedDiffRunRef.current = null;
    setTraceOpen(false);
    setDiffDrawerOpen(false);
    setDiffSelectedPath("");
    setFollowupInstruction("");
  }, [activeRun?.id]);

  useEffect(() => {
    if (!activeRun?.id || !COMMIT_ELIGIBLE_STATUSES.has(activeRun.status) || !changedFiles.length) return;
    if (manuallyClosedDiffRunRef.current !== activeRun.id) setDiffDrawerOpen(true);
    if (!diffSelectedPath || !changedFiles.includes(diffSelectedPath)) setDiffSelectedPath(changedFiles[0] || "");
  }, [activeRun?.id, activeRun?.status, changedFiles.join("|")]);

  function openDiffForFile(path = "") {
    manuallyClosedDiffRunRef.current = null;
    setDiffSelectedPath(path || changedFiles[0] || "");
    setDiffDrawerOpen(true);
  }

  function closeDiffDrawer() {
    manuallyClosedDiffRunRef.current = activeRun?.id || null;
    setDiffDrawerOpen(false);
  }

  function retryFailedRun() {
    const run = activeRun || {};
    const failedRequirement = run.requirement || run.request?.requirement || "";
    runGenerationRef.current += 1;
    armedDemoIdRef.current = null;
    setArmedDemoId(null);
    savedLiveDraftRef.current = null;
    setActionLoading(false);
    setActiveRun(null);
    activeRunRef.current = null;
    selectedRunIdRef.current = null;
    draftRevisionRef.current += 1;
    setRequirement(failedRequirement);
    setSelectedStarter("");
    const historicalTarget = run.targetPath ?? run.request?.targetPath ?? run.metadata?.requestSettings?.targetPath;
    setTargetPath(typeof historicalTarget === "string" ? historicalTarget : "");
    const settings = run.metadata?.requestSettings || {};
    setSelectedTargetMode(run.targetKind === "builtin_fixture" || run.targetKind === "patchboard" || run.request?.targetKind === "patchboard" || settings.targetKind === "patchboard" ? "patchboard" : historicalTarget !== undefined ? "custom" : "default");
    if (typeof run.requirePlanApproval === "boolean" || typeof run.request?.requirePlanApproval === "boolean" || typeof settings.requirePlanApproval === "boolean") setRequirePlanApproval(run.requirePlanApproval ?? run.request?.requirePlanApproval ?? settings.requirePlanApproval);
    if (typeof run.requireDeliveryApproval === "boolean" || typeof run.request?.requireDeliveryApproval === "boolean" || typeof settings.requireDeliveryApproval === "boolean") setRequireDeliveryApproval(run.requireDeliveryApproval ?? run.request?.requireDeliveryApproval ?? settings.requireDeliveryApproval);
    setDelivery(null); setPatchText(""); setEvents([]);
    setSettingsOpen(run.error?.code === "TARGET_REPO_NOT_FOUND");
    setLoadError("");
    setTraceOpen(false);
    setDiffDrawerOpen(false);
    setDiffSelectedPath("");
    setFollowupInstruction("");
    window.requestAnimationFrame(() => requirementRef.current?.focus());
  }

  return (
    <main className="coding-workbench">
      {standalone && (
        <nav className="workbench-section-nav" role="tablist" aria-label="工作区">
          {[["runs", "任务"], ["eval", "评测"]].map(([value, label]) => (
            <button key={value} type="button" role="tab" aria-selected={activeSection === value} className={activeSection === value ? "studio-section-tab active" : "studio-section-tab"} onClick={() => { if (value === "eval" && modeRef.current === "demo") exitDemo(); setActiveSection(value); }}>{label}</button>
          ))}
        </nav>
      )}

      {activeSection === "eval" ? (
        <div className="eval-workbench-content"><EvalDashboardPanel /></div>
      ) : (
        <div className={`coding-workbench-grid${mode === "live" && activeRun && diffDrawerOpen ? " coding-workbench-grid--with-diff" : ""}`}>
          <aside className="workbench-left-rail" aria-label="任务历史">
            <button className="new-run-button" type="button" onClick={startNewRun}>+ 新建任务</button>
            <div className="rail-demo-group" aria-label="评委演示"><strong>评委演示</strong>{demoPresets.map((preset) => <button type="button" key={preset.id} className={mode === "demo" && demoPlayback.scenario?.id === preset.id ? "active" : ""} aria-pressed={mode === "demo" && demoPlayback.scenario?.id === preset.id} onClick={() => handleRailDemoClick(preset.id)}>{preset.label}</button>)}</div>
            <div className="run-history-heading">历史任务</div>
            {runs.length === 0 ? (
              <p className="rail-empty">暂无历史任务</p>
            ) : (
              <ul className="run-list">
                {runs.map((run) => (
                  <li key={run.id}>
                    <button
                      className={activeRun?.id === run.id ? "run-list-item selected" : "run-list-item"}
                      type="button"
                      aria-label={"选择任务：" + (run.requirement || "未命名任务") + "，" + displayStatus(run)}
                      onClick={() => selectRun(run)}
                    >
                      <span className={"run-list-dot run-list-dot--" + statusTone(run.status)} aria-hidden="true" />
                      <span className="run-list-copy">
                        <strong>{run.requirement || "未命名任务"}</strong>
                        <small>{displayStatus(run)}{run.patchSummary?.changedFiles?.length > 0 && <> · <b className="diff-addition-count">+{formatCount(run.patchSummary.additions)}</b> <b className="diff-deletion-count">−{formatCount(run.patchSummary.deletions)}</b></>}</small>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </aside>

          {mode === "demo" ? <DemoThreadView scenario={demoPlayback.scenario} snapshot={demoPlayback.projection} playback={demoPlayback} onExit={exitDemo} groupActions={groupThreadActions} /> : activeRun ? (
            <>
              <section className="codex-thread" aria-label="任务工作区">
                <header className="codex-thread-header">
                  <div className="codex-thread-heading">
                    <h1 title={activeRun.requirement || activeRun.id}>{activeRun.requirement || activeRun.id}</h1>
                    <div className="codex-thread-meta">
                      <span>{targetDisplayName}{workspace.branch ? ` · ${workspace.branch}` : ""}</span>
                      <span className={`codex-status-pill codex-status-pill--${statusTone(activeRun.status)}`}>{displayStatus(activeRun)}</span>
                      {["running", "queued", "verifying", "repairing", "preview_ready"].includes(activeRun.status) && <span aria-live="polite">已运行 {elapsedSeconds}s</span>}
                    </div>
                  </div>
                  <div className="codex-thread-actions">
                    <button className="codex-quiet-control" type="button" aria-expanded={traceOpen} onClick={() => setTraceOpen((open) => !open)}><ClockTraceIcon size={16} />耗时与追踪</button>
                    <button className="codex-quiet-control" type="button" aria-label={diffDrawerOpen ? "收起变更" : "查看变更"} aria-expanded={diffDrawerOpen} onClick={() => diffDrawerOpen ? closeDiffDrawer() : openDiffForFile()}>
                      <DiffCompareIcon size={16} />{diffDrawerOpen ? "收起变更" : "查看变更"}{changedFiles.length > 0 && <span className="codex-header-diff-count"><b className="diff-addition-count">+{formatCount(additions)}</b><b className="diff-deletion-count">−{formatCount(deletions)}</b></span>}
                    </button>
                    {CANCELABLE_STATUSES.has(activeRun.status) && <button className="button button-quiet-danger" type="button" disabled={actionLoading} onClick={cancelActiveRun}><StopSquareIcon size={16} />停止运行</button>}
                  </div>
                </header>

                <ol className="codex-progress" aria-label="任务进度">
                  {stages.map((stage, index) => {
                    const stageNumber = index + 1;
                    const stopped = ["cancelled", "interrupted"].includes(activeRun.status);
                    const state = terminalFailure && stageNumber === completedStage ? (stopped ? "stopped" : "failed") : stageNumber < completedStage ? "complete" : !terminalFailure && stageNumber === completedStage && (completedStage < stages.length || activeRun.status === "verifying") ? "current" : stageNumber <= completedStage ? "complete" : "upcoming";
                    return <li className={`codex-progress-step codex-progress-step--${state}`} key={stage}><span aria-hidden="true" />{stage}</li>;
                  })}
                </ol>

                <div className="codex-thread-scroll">
                  <div className="codex-thread-content">
                    {userMessages[0] && <div className="codex-user-turn" key="initial-user"><span className="thread-avatar thread-avatar--user"><UserAvatarIcon size={15} /></span><div className="codex-user-message"><p>{threadMessageText(userMessages[0])}</p></div></div>}

                    {activeRun.plan && <section className="codex-plan-card" aria-label="执行计划">
                      <div className="codex-card-heading"><span className="thread-avatar thread-avatar--agent"><BrandEmblemIcon size={16} /></span><h2>{activeRun.plan.summary || "实施计划"}</h2></div>
                      {planItems(activeRun.plan.steps).length > 0 && <div className="plan-section"><h3>实施步骤</h3><ol className="plan-steps">{planItems(activeRun.plan.steps).map((step, index) => <li key={`${index}-${step}`}>{step}</li>)}</ol></div>}
                      {planItems(activeRun.plan.candidateFiles).length > 0 && <div className="plan-section"><h3>涉及文件</h3><ul className="plan-inline-files">{planItems(activeRun.plan.candidateFiles).map((file) => <li key={file}><button type="button" className="codex-file-link" onClick={() => openDiffForFile(file)}>{file}</button></li>)}</ul></div>}
                      {planItems(activeRun.plan.assumptions).length > 0 && <div className="plan-section"><h3>范围约定</h3><ul>{planItems(activeRun.plan.assumptions).map((item, index) => <li key={`${index}-${item}`}>{item}</li>)}</ul></div>}
                      {planItems(activeRun.plan.outOfScope).length > 0 && <div className="plan-section"><h3>暂不修改</h3><ul>{planItems(activeRun.plan.outOfScope).map((item, index) => <li key={`${index}-${item}`}>{item}</li>)}</ul></div>}
                      {planItems(activeRun.plan.risks).length > 0 && <div className="plan-section"><h3>风险</h3><ul className="risk-list">{planItems(activeRun.plan.risks).map((risk, index) => <li key={`${index}-${risk}`}>{risk}</li>)}</ul></div>}
                      {pendingGate === "plan" && <div className="codex-card-actions" role="status" aria-label="计划待确认">
                        <span>计划已生成，请确认后开始修改</span>
                        <div className="approval-actions">
                          <button className="button button-primary" type="button" disabled={actionLoading} onClick={() => approveGate("plan")}>批准并执行</button>
                          <button className="button button-quiet-danger" type="button" disabled={actionLoading} onClick={() => approveGate("plan", "reject")}>驳回</button>
                        </div>
                      </div>}
                    </section>}

                    {threadGroups.map((group, groupIndex) => {
                      const groupClass = `codex-action-group${group.type === "edit" ? " codex-action-group--edit" : group.type === "verify" ? " codex-action-group--verify" : ""}`;
                      const filePaths = [...new Set(group.events.map(threadEventPath).filter(Boolean))];
                      return <details className={groupClass} key={`${group.type}-${group.events[0]?.seq ?? groupIndex}`}>
                        <summary><span className="action-summary-label">{group.type === "explore" ? <FolderCodeIcon size={16} /> : group.type === "edit" ? <FileEditIcon size={16} /> : (group.events.some((event) => verificationReceipt(event).passed === false) ? <AlertCircleIcon size={16} /> : <CheckCircleIcon size={16} />)}<span>{group.summary}</span></span>{group.durationMs > 0 && <small>{group.durationMs >= 1000 ? `${(group.durationMs / 1000).toFixed(1)} s` : `${group.durationMs} ms`}</small>}<ChevronRightIcon className="action-chevron" size={16} /></summary>
                        {group.type === "edit" && filePaths.length > 0 && <div className="codex-action-files">{filePaths.map((path) => <button key={path} type="button" className="codex-file-link" onClick={() => openDiffForFile(path)}>{path}</button>)}</div>}
                        {group.type === "verify" ? group.events.map((event, index) => {
                          const result = verificationReceipt(event);
                          return <div className="codex-action-detail codex-verification-detail" key={`${event.seq ?? index}-verify`}>
                            <dl className="receipt-grid">
                              {result.profileId && <div><dt>验证配置</dt><dd>{result.profileId}</dd></div>}
                              {(result.testsExecuted !== undefined || result.totalTests !== undefined) && <div><dt>测试通过 / 执行</dt><dd>{formatCount(result.testsPassed ?? result.passedCount)} / {formatCount(result.testsExecuted ?? result.totalTests)}</dd></div>}
                              {result.patchHash && <div><dt>变更摘要</dt><dd title={result.patchHash}>{shortHash(result.patchHash)}</dd></div>}
                              {(result.failureReason || result.error?.message) && <div className="receipt-wide"><dt>失败原因</dt><dd>{result.failureReason || result.error?.message}</dd></div>}
                            </dl>
                            <div className="terminal-card" aria-label="验证日志">
                              {result.stdoutTail || result.stderrTail ? <>
                                {result.stdoutTail && <div className="terminal-stream"><h3>标准输出</h3><pre>{result.stdoutTail}</pre></div>}
                                {result.stderrTail && <div className="terminal-stream terminal-stream--stderr"><h3>错误输出</h3><pre>{result.stderrTail}</pre></div>}
                              </> : <p className="terminal-empty">暂无验证日志</p>}
                            </div>
                            {formatThreadTime(event.timestamp) && <time>{formatThreadTime(event.timestamp)}</time>}
                          </div>;
                        }) : group.type === "edit" ? group.events.map((event, index) => <div className="codex-action-detail" key={`${event.seq ?? index}-edit`}><span>{threadToolName(event) === "create_file" || threadToolName(event) === "write_file" ? "新建文件" : "修改文件"}{threadEventPath(event) ? ` · ${threadEventPath(event)}` : ""}</span><time>{formatThreadTime(event.timestamp)}</time></div>) : group.events.map((event, index) => {
                          const tool = threadToolName(event);
                          const payload = threadEventDetails(event);
                          const label = ({ read_file: "读取文件", search_code: "搜索代码", search_files: "搜索代码", list_files: "列出文件", git_diff: "查看差异" })[tool] || tool || "探索代码";
                          const detail = threadEventPath(event) || payload.query || payload.args?.query || payload.summary || "";
                          return <div className="codex-action-detail" key={`${event.seq ?? index}-explore`}><span>{label}{detail ? ` · ${detail}` : ""}</span><time>{formatThreadTime(event.timestamp)}</time></div>;
                        })}
                      </details>;
                    })}

                    {events.filter((event) => event.type === "approval.requested").map((event, index) => (
                      <p className="codex-system-event" key={`approval-request-${event.seq ?? index}`}>{eventLabel(event)}</p>
                    ))}

                    {conversationMessages.map((message, index) => threadMessageRole(message) === "user"
                      ? <div className="codex-user-turn" key={`thread-message-${message.seq ?? index}`}><span className="thread-avatar thread-avatar--user"><UserAvatarIcon size={15} /></span><div className="codex-user-message"><p>{threadMessageText(message)}</p></div></div>
                      : <div className="codex-agent-turn" key={`thread-message-${message.seq ?? index}`}><span className="thread-avatar thread-avatar--agent"><BrandEmblemIcon size={15} /></span><section className="codex-assistant-summary" aria-label="Agent 摘要"><p>{threadMessageText(message)}</p></section></div>)}
                    {!conversationMessages.some((message) => threadMessageRole(message) === "assistant") && assistantSummary && <div className="codex-agent-turn"><span className="thread-avatar thread-avatar--agent"><BrandEmblemIcon size={15} /></span><section className="codex-assistant-summary" aria-label="Agent 摘要"><p>{assistantSummary}</p></section></div>}

                    {COMMIT_ELIGIBLE_STATUSES.has(activeRun.status) && <section className="codex-delivery-card" aria-label="验证与交付">
                      <div className="codex-delivery-heading">
                        <span className="thread-avatar thread-avatar--agent"><BrandEmblemIcon size={16} /></span><h2>{activeRun.status === "awaiting_delivery_approval" ? "验证通过，等待交付确认" : activeRun.status === "committed" ? "已提交到隔离分支" : "验证通过"}</h2>
                        {receipt && <span className={receipt.passed ? "receipt-result passed" : "receipt-result failed"}>{receipt.passed ? "通过" : "失败"}</span>}
                      </div>
                      {receipt && <p className="codex-verification-summary">{receipt.profileId ? `${receipt.profileId} · ` : ""}{formatCount(receipt.testsPassed)} / {formatCount(receipt.testsExecuted)} 项通过{Number(receipt.durationMs) > 0 ? ` · ${formatCount(receipt.durationMs)} ms` : ""}</p>}
                      {receipt && <details className="codex-receipt-details">
                        <summary>验证详情</summary>
                        <h3>验证结果</h3>
                        <dl className="receipt-grid">
                          <div><dt>测试通过 / 执行</dt><dd>{formatCount(receipt.testsPassed)} / {formatCount(receipt.testsExecuted)}</dd></div>
                          <div><dt>耗时</dt><dd>{formatCount(receipt.durationMs)} ms</dd></div>
                          <div><dt>验证配置</dt><dd>{receipt.profileId || "—"}</dd></div>
                          <div><dt>变更摘要</dt><dd title={receipt.patchHash || ""}>{shortHash(receipt.patchHash)}</dd></div>
                          {(receipt.failureReason || receipt.error?.message) && <div className="receipt-wide"><dt>失败原因</dt><dd>{receipt.failureReason || receipt.error?.message}</dd></div>}
                        </dl>
                        <div className="terminal-card" aria-label="验证日志">
                          {receipt.stdoutTail || receipt.stderrTail ? <>
                            {receipt.stdoutTail && <div className="terminal-stream"><h3>标准输出</h3><pre>{receipt.stdoutTail}</pre></div>}
                            {receipt.stderrTail && <div className="terminal-stream terminal-stream--stderr"><h3>错误输出</h3><pre>{receipt.stderrTail}</pre></div>}
                          </> : <p className="terminal-empty">暂无验证日志</p>}
                        </div>
                      </details>}
                      {changedFiles.length > 0 && <div className="codex-changed-files" aria-label="变更文件">{changedFiles.map((file) => <button key={file} type="button" className="codex-file-link" onClick={() => openDiffForFile(file)}>{file}</button>)}</div>}
                      {pendingGate === "delivery" && <div className="codex-card-actions" role="status" aria-label="提交待确认">
                        <span>确认允许创建隔离提交？</span>
                        <div className="approval-actions">
                          <button className="button button-primary" type="button" disabled={actionLoading || !previewMatchesCurrentPatch} onClick={() => approveGate("delivery")}>批准提交</button>
                          <button className="button button-quiet-danger" type="button" disabled={actionLoading} onClick={() => approveGate("delivery", "reject")}>驳回</button>
                        </div>
                      </div>}
                      {deliveryApprovalRequired && !pendingGate && <div className="codex-card-actions">
                        <span>请确认变更后创建隔离提交</span>
                        <div className="approval-actions">
                          <button className="button button-primary" type="button" disabled={actionLoading || !previewMatchesCurrentPatch} onClick={() => approveGate("delivery")}>批准提交</button>
                        </div>
                      </div>}
                      {COMMIT_ELIGIBLE_STATUSES.has(activeRun.status) && <div className="codex-delivery-ready">
                        <span>{deliveryApproved ? `提交审批已通过${checklistReady ? " · 检查清单就绪" : ""}` : "提交前需要审批并完成检查清单"}</span>
                        <button className="button button-primary" type="button" disabled={actionLoading || !commitReady} onClick={createIsolatedCommit}>提交到隔离分支</button>
                      </div>}
                      {activeRun.status === "committed" && <p className="commit-result" aria-label="Delivery actions">已提交到隔离分支 · {activeRun.delivery?.commitHash || delivery?.commitHash || "提交已创建"}{delivery?.remoteDisabled === true ? " · 远程推送和 PR 已禁用" : ""}</p>}
                    </section>}

                    {terminalFailure && <section className="codex-failure-card" role="alert" aria-label="运行失败诊断">
                      <div><h2>{activeRun.status === "cancelled" || activeRun.status === "interrupted" ? "运行已停止" : "运行未完成"}</h2><p>{failureDiagnosis[activeRun.error?.code] || (activeRun.status === "cancelled" || activeRun.status === "interrupted" ? "本次运行已停止，可补充要求后继续。" : "运行未能完成，请查看错误详情后调整需求再试。")}</p>
                        {(activeRun.error?.message || activeRun.error?.reason || activeRun.error?.detail) && <small>{activeRun.error.message || activeRun.error.reason || activeRun.error.detail}</small>}
                      </div><button className="button button-secondary" type="button" onClick={retryFailedRun}>修改配置并重试</button>
                    </section>}

                    {traceOpen && <section className="codex-trace-sheet" aria-label="耗时与追踪详情"><TraceWaterfallPanel run={activeRun} /></section>}
                    {activeRun.status === "committed" && !COMMIT_ELIGIBLE_STATUSES.has(activeRun.status) && <p className="commit-result" aria-label="Delivery actions">已提交到隔离分支 · {activeRun.delivery?.commitHash || delivery?.commitHash || "提交已创建"}{delivery?.remoteDisabled === true ? " · 远程推送和 PR 已禁用" : ""}</p>}
                    {loadError && <p className="workbench-alert" role="alert">{loadError}</p>}
                  </div>
                </div>

                {["verified", "awaiting_delivery_approval", "failed", "stalled"].includes(activeRun.status) && Boolean(workspace.workspacePath) && <form className="codex-followup-bar" onSubmit={submitFollowup}>
                  <textarea ref={followupRef} aria-label="Follow-up instruction" placeholder="继续追问或补充修改指令…（⌘/Ctrl + Enter 发送）" rows={1} value={followupInstruction} onChange={(event) => setFollowupInstruction(event.target.value)} onKeyDown={(event) => {
                    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                      event.preventDefault();
                      if (!followupSubmittingRef.current) event.currentTarget.form?.requestSubmit();
                    }
                  }} />
                  <div className="followup-composer-tools"><VoiceInputButton voice={followupVoice} /><kbd>⌘↵</kbd><button className="button button-primary" type="submit" disabled={followupSubmitting || !followupInstruction.trim()}>{followupSubmitting ? "正在继续…" : "继续执行"}<ArrowUpIcon size={16} /></button></div>
                  {followupVoice.error && <div className="voice-error" role="status"><span>{followupVoice.error}</span><button type="button" aria-label="关闭语音提示" onClick={followupVoice.clearError}>×</button></div>}
                </form>}
              </section>

              {diffDrawerOpen && <aside className="codex-diff-drawer" aria-label="代码变更审阅">
                <header className="codex-diff-drawer-header">
                  <div><h2>代码变更</h2><span className="codex-header-diff-count"><b className="diff-addition-count">+{formatCount(additions)}</b><b className="diff-deletion-count">−{formatCount(deletions)}</b></span></div>
                  <button type="button" className="codex-drawer-close" aria-label="关闭代码变更抽屉" onClick={closeDiffDrawer}><CloseIcon size={17} /></button>
                </header>
                <div className="codex-diff-drawer-body">
                  <UnifiedDiffView patchText={patchText} changedFiles={changedFiles} additions={additions} deletions={deletions} selectedPath={diffSelectedPath} onSelectPath={setDiffSelectedPath} />
                </div>
              </aside>}
            </>
          ) : (
            <section className="focus-composer-area" aria-label="新建任务">
              <div className="focus-composer-content">
                <h1>你想让 Agent 做什么？</h1>
                <form className="focus-composer" onSubmit={submitRun}>
                  <textarea
                    ref={requirementRef}
                    id="autonomous-requirement"
                    aria-label="Autonomous requirement"
                    value={armedDemoScenario ? armedDemoScenario.requirement : requirement}
                    onChange={(event) => { draftRevisionRef.current += 1; setRequirement(event.target.value); setSelectedStarter(""); disarmDemoPreset(); }}
                    onKeyDown={(event) => {
                      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                        event.preventDefault();
                        if (!armedDemoIdRef.current && (submitting || submittingRef.current)) return;
                        event.currentTarget.form?.requestSubmit();
                      }
                    }}
                    placeholder="描述要实现的功能、修复的 Bug 或重构需求…（⌘/Ctrl + Enter 开始）"
                    rows={3}
                  />
                  {settingsOpen && (
                    <div className="composer-settings" aria-label="运行设置">
                      <div className="target-presets" role="group" aria-label="预设目标仓库">
                        <button className={selectedTargetMode === "patchboard" ? "target-preset active" : "target-preset"} type="button" onClick={() => { setTargetPath(""); setSelectedTargetMode("patchboard"); }}>内置 Patchboard</button>
                        {availableExternalTargets.map((target, index) => {
                          const path = target.path || target.targetPath || target.targetRepoPath || target.repoPath || target.id;
                          const label = target.label || target.name || target.id || path;
                          return <button className={targetPath === path && selectedTargetMode === "custom" ? "target-preset active" : "target-preset"} key={`${path}-${index}`} type="button" onClick={() => { setTargetPath(path); setSelectedTargetMode("custom"); }}>{label}</button>;
                        })}
                        <button className={selectedTargetMode === "custom" ? "target-preset active" : "target-preset"} type="button" onClick={() => { setSelectedTargetMode("custom"); document.getElementById("target-path")?.focus(); }}>自定义路径</button>
                      </div>
                      <label className="target-path-field" htmlFor="target-path"><span>目标仓库</span><input id="target-path" value={targetPath} onChange={(event) => { setTargetPath(event.target.value); setSelectedTargetMode("custom"); }} placeholder={defaultTargetIsBuiltIn ? "默认：内置 Patchboard" : `默认：${defaultTargetLabel}`} /></label>
                      <label className="check-option"><input type="checkbox" checked={requirePlanApproval} onChange={(event) => setRequirePlanApproval(event.target.checked)} />执行前确认计划</label>
                      <label className="check-option"><input type="checkbox" checked={requireDeliveryApproval} onChange={(event) => setRequireDeliveryApproval(event.target.checked)} />提交前确认变更</label>
                    </div>
                  )}
                  {armedDemoScenario && <div className="armed-demo-banner" role="status"><span>已载入「{armedDemoScenario.title}」成功录像 · 点击「模拟执行」离线回放完整时间线，不耗 API 额度</span><button type="button" onClick={returnToLiveDraft}>切回真实执行</button></div>}
                  <div className="composer-footer">
                    <button className="settings-toggle" type="button" aria-expanded={settingsOpen} onClick={() => setSettingsOpen((open) => !open)}><SettingsSlidersIcon size={16} />运行设置 <span className="target-chip" aria-hidden="true">{selectedTargetMode === "custom" ? (targetPath.split(/[\\/]/).filter(Boolean).pop() || "自定义") : "Patchboard"}</span><span aria-hidden="true">{settingsOpen ? "⌃" : "⌄"}</span></button>
                    <div className="composer-submit-tools"><VoiceInputButton voice={composerVoice} /><kbd>⌘↵</kbd><button className={`button button-primary run-start-button${armedDemoScenario ? " run-start-button--demo" : ""}`} type="submit" disabled={armedDemoScenario ? !armedDemoScenario.requirement.trim() : submitting || !requirement.trim()}>{armedDemoScenario ? <><span aria-hidden="true">▶</span>模拟执行</> : <>{submitting ? "正在启动…" : "开始执行"}<ArrowUpIcon size={16} /></>}</button></div>
                  </div>
                  {composerVoice.error && <div className="voice-error" role="status"><span>{composerVoice.error}</span><button type="button" aria-label="关闭语音提示" onClick={composerVoice.clearError}>×</button></div>}
                </form>
                <section className="demo-preset-strip" aria-label="评委演示预设"><header><strong>评委演示（离线预制，不耗额度）</strong><span>{armedDemoId ? "已载入输入框，再点「模拟执行」离线播录像" : "点击载入输入框，再点「模拟执行」离线播录像"}</span></header><div>{demoPresets.map((preset) => <button className={`demo-preset-button${armedDemoId === preset.id ? " is-armed" : ""}`} type="button" key={preset.id} aria-pressed={armedDemoId === preset.id} onClick={() => armDemoPreset(preset.id)}>{preset.label}{armedDemoId === preset.id && <small className="demo-armed-pill">已载入</small>}{preset.id === "demo-bugfix" ? <small>（搜索忽略大小写）</small> : preset.id === "demo-cross-stack" ? <small>（新增优先级 + 自动修复）</small> : <small>（范围约定 + 二轮追问）</small>}</button>)}</div></section>
                {loadError && <p className="workbench-alert" role="alert">{loadError}</p>}
                <div className="starter-examples" aria-label="任务示例">
                  {starterExamples.map((example) => (
                    <button key={example.title} type="button" aria-label={example.title} className={selectedStarter === example.title ? "selected" : ""} onClick={() => { disarmDemoPreset(); draftRevisionRef.current += 1; setRequirement(example.requirement); setSelectedStarter(example.title); requirementRef.current?.focus(); }}>
                      <span className="starter-icon">{[<SearchIcon key="search" />, <FlagIcon key="flag" />, <ListSortIcon key="sort" />, <ArchiveStatsIcon key="archive" />][starterExamples.indexOf(example)]}</span><span className="starter-copy"><strong>{example.title}</strong><span>{example.requirement}</span></span><ArrowRightIcon className="starter-arrow" size={16} />
                    </button>
                  ))}
                </div>
              </div>
            </section>
          )}
        </div>
      )}
    </main>
  );
}

export { CodingRunWorkbench, groupThreadActions, updateRunFromEvent };
