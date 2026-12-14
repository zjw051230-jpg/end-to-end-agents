const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { resolveTarget, createWorkspaceManager } = require("../workspace");
const { createToolRuntime, computeWorkspacePatchState, getGitDiff, computeContentHash } = require("../tools");
const { assertPathInWorkspace } = require("../workspace/workspacePolicy");
const { resolveVerificationProfiles } = require("../verification");
const { runVerificationAsync } = require("../verification/verifier");
const { evaluatePreCompletionChecklist } = require("../verification/preCompletionChecklist");
const { createModelClient, stripThinkTags } = require("../model");
const { buildCompactRepoMap, loadWorkspaceInstructions } = require("../context/repoMap");
const { createExploreEvidenceCollector } = require("../context/exploreHandoff");
const { buildTaskSpec, buildExecutionPolicy } = require("./executionPolicy");
const { createRunBudget, DEFAULT_RUN_BUDGETS } = require("./runBudget");
const { createLoopDetector } = require("./loopDetector");
const { runBoundedAgentLoop } = require("./agentLoop");
const { countDiffLines } = require("../delivery/runDeliveryGate");

function createCodingRunExecutor({
  config = {},
  workspaceManager,
  modelClient,
  profiles,
  budgets = {},
  targetResolver = resolveTarget,
  nowImpl,
  maxToolOutputChars = 12000,
  lessonMemoryStore,
} = {}) {
  const manager = workspaceManager || createWorkspaceManager({ projectRoot: config.projectRoot });
  const client = modelClient || createModelClient({ config });

  return async function executeRun(context) {
    const { runId, request = {}, signal, emit = () => {}, writeArtifact = () => null, waitForApproval } = context;
    let workspace;
    let target;
    let patchStateForMemory;
    let receiptForMemory;
    let repairRoundsForMemory = 0;
    let memoryRecorded = false;
    const recordLesson = (status, errorCode = null) => {
      if (memoryRecorded || request.memoryEnabled !== true || !lessonMemoryStore) return;
      memoryRecorded = true;
      try {
        const input = {
          runId, targetId: target?.targetId || target?.kind || request.metadata?.targetId,
          scopeKey: memoryScopeKey(target),
          requirement: request.requirement, status,
          changedFiles: patchStateForMemory?.publicChangedFiles || [], repairRounds: repairRoundsForMemory || context.repairRounds || 0,
          errorCode, verificationReceipt: receiptForMemory,
        };
        const result = typeof lessonMemoryStore.distillRunLesson === "function"
          ? lessonMemoryStore.distillRunLesson(input)
          : typeof lessonMemoryStore.appendLesson === "function" ? lessonMemoryStore.appendLesson(input) : null;
        if (result && typeof result.catch === "function") result.catch(() => {});
      } catch { /* Optional memory I/O must not affect delivery. */ }
    };
    try {
      if (signal?.aborted) return { status: "cancelled" };
      target = targetResolver({ config, projectRoot: config.projectRoot, requestedPath: request.targetPath, requestedKind: request.targetKind });
      workspace = await manager.prepareWorkspace({ runId, target });
      const workspaceRoot = workspace.workspacePath;
      protectOwnershipMarker(workspaceRoot, workspace.ownershipMarker);
      const profileSet = profiles || resolveVerificationProfiles(target.targetId || target.kind, config.verificationProfiles);
      const runBudgets = { ...budgets, ...(request.budgets || {}) };
      const budget = createRunBudget({ ...runBudgets, ...(nowImpl ? { nowImpl } : {}) });
      const execution = buildExecutionPolicy({
        workspace,
        targetKind: target.targetId || target.kind,
        writablePrefixes: request.writablePrefixes,
        verificationProfiles: profileSet,
        budgets: { ...DEFAULT_RUN_BUDGETS, ...runBudgets },
      });
      const policy = execution.workspacePolicy;
      if (workspace.ownershipMarker) policy.forbiddenSegments.add(workspace.ownershipMarker);

      emit("workspace.ready", {
        workspace: {
          id: runId,
          targetId: target.targetId,
          targetKind: target.kind,
          workspacePath: workspaceRoot,
          baseCommit: workspace.baseCommit,
          branch: workspace.branch,
          ownershipMarker: workspace.ownershipMarker,
        },
      });

      const baselineReceipt = await runVerificationAsync({
        workspaceRoot,
        baseCommit: workspace.baseCommit,
        profileId: "full",
        profiles: profileSet,
        signal,
      });
      if (signal?.aborted) return { status: "cancelled" };
      emit("baseline.completed", { receipt: baselineReceipt });

      const taskSpec = buildTaskSpec({
        requirement: request.requirement,
        acceptanceCriteria: request.acceptanceCriteria || [],
        constraints: request.constraints || [],
        skillHints: request.skillHints || [],
      });
      const repoMap = buildCompactRepoMap({ workspaceRoot, policy, maxChars: request.repoMapMaxChars || 4000 });
      const workspaceInstructions = loadWorkspaceInstructions({ workspaceRoot, policy, maxChars: 1800 });
      const instructionSection = workspaceInstructions
        ? `Workspace Instructions (${workspaceInstructions.path}):\n${workspaceInstructions.text}`
        : null;
      let priorLessons = "";
      if (request.memoryEnabled === true && lessonMemoryStore?.retrieveRelevantLessons) {
        try {
          const retrieved = await lessonMemoryStore.retrieveRelevantLessons({ targetId: target.targetId || target.kind, scopeKey: memoryScopeKey(target), query: request.requirement, limit: 3, maxChars: 1200 });
          if (retrieved?.digestText) priorLessons = `Prior Scoped Lessons (advisory):\n${retrieved.digestText}`;
        } catch { /* Optional memory read failures are ignored. */ }
      }
      const exploreRuntime = createToolRuntime({
        workspaceRoot,
        baseCommit: workspace.baseCommit,
        policy,
        profiles: profileSet,
        mode: "explore",
      });
      const exploreCollector = createExploreEvidenceCollector();
      const exploreMessages = [{
        role: "user",
        content: [
          "Explore this real isolated repository and return an evidence-based AgentPlan as JSON with summary, steps, candidateFiles, verificationStrategy, risks, assumptions, and outOfScope. Use plain concise strings in all arrays.",
          "For broad, vague, or high-level requests, scope the plan to 2–4 concrete, high-value, low-risk improvements grounded in this codebase's architecture. Populate assumptions and outOfScope so a human reviewer can approve the exact scope before coding.",
          `Do not make changes during exploration. You have at most ${budget.limits.maxExploreTurns} explore turns; stop calling tools and return the JSON plan once you have inspected the key target files (usually 2-3 turns). Keep exploration focused: issue targeted searches and bounded reads (typically 2-4 tool calls per turn) and return your AgentPlan JSON once you have enough evidence. Skill hints are advisory and may be empty.`,
          `TaskSpec:\n${JSON.stringify(taskSpec)}`,
          `Compact repository map:\n${repoMap.text}`,
          ...(instructionSection ? [instructionSection] : []),
          `Baseline verification:\n${JSON.stringify(baselineReceipt)}`,
          ...(priorLessons ? [priorLessons] : []),
        ].join("\n\n"),
      }];
      const loopDetector = createLoopDetector();
      const exploration = await runBoundedAgentLoop({
        phase: "explore",
        messages: exploreMessages,
        modelClient: client,
        toolRuntime: exploreRuntime,
        budget,
        loopDetector,
        emit,
        signal,
        onToolResult: ({ toolName, args, result }) => exploreCollector.recordToolResult({ toolName, args, result }),
      });
      if (signal?.aborted || exploration.status === "cancelled") return { status: "cancelled" };
      if (exploration.status !== "completed") {
        const failed = failRun(emit, exploration.errorCode || "EXPLORE_FAILED", exploration.reason || "Read-only exploration did not complete", exploration, config);
        recordLesson(failed.status, failed.errorCode);
        return failed;
      }
      let plan = parseAgentPlan(exploration.content, request.requirement);
      writeArtifact("plan.json", plan);
      emit("plan.created", { plan });

      if (request.requirePlanApproval !== false && typeof waitForApproval === "function") {
        const approval = await waitForApproval("plan", { summary: plan.summary });
        if (signal?.aborted || approval?.decision === "reject") return { status: signal?.aborted ? "cancelled" : "rejected" };
        if (approval?.editedPlan !== undefined) {
          plan = normalizePlan(approval.editedPlan, request.requirement);
          writeArtifact("plan.json", plan);
          emit("plan.created", { plan });
        }
      }
      if (signal?.aborted) return { status: "cancelled" };

      const handoff = exploreCollector.buildHandoffDigest({ validateFile: (entry) => {
        try {
          const checked = assertPathInWorkspace({ workspaceRoot, relativePath: entry.relativePath, mode: "read", policy });
          return computeContentHash(fs.readFileSync(checked.absolutePath, "utf8")) === entry.contentHash;
        } catch { return false; }
      }, candidateFiles: plan.candidateFiles.map((item) => typeof item === "string" ? item.split(/\s|:/, 1)[0] : item?.path).filter(Boolean) });

      let patchState = computeWorkspacePatchState({ workspaceRoot, baseCommit: workspace.baseCommit });
      loopDetector.recordPatchHash(patchState.patchHash);
      const codingRuntime = createToolRuntime({
        workspaceRoot,
        baseCommit: workspace.baseCommit,
        policy,
        profiles: profileSet,
        maxOutputChars: maxToolOutputChars,
        mode: "coding",
      });
      const codingMessages = [{
        role: "user",
        content: [
          "Implement the task using the isolated workspace tools. Use the evidence digest when editing files and inspect additional ranges only when the task requires them.",
          "Every file listed in Verified Explore Evidence already contains its current verified `contentHash` and line excerpts. Do NOT re-read unchanged files already provided in full — call `edit_file` directly using the provided `contentHash`.",
          "Plan multi-hunk edits per file in a single `edit_file` call where possible, and edit independent files in parallel.",
          'Run `run_verification` with `profileId: "full"` ONCE after completing your code & test edits (avoid running separate unit/api profiles before full unless debugging a failure), then call `finish` immediately once full verification passes.',
          "Run only registered verification profiles. Before finishing, pass the host pre-completion checklist.",
          `TaskSpec:\n${JSON.stringify(taskSpec)}`,
          ...(instructionSection ? [instructionSection] : []),
          `Evidence-based plan:\n${JSON.stringify(plan)}`,
          `Explored Evidence Digest:\n${handoff.text}`,
          `Registered verification profiles: ${profileSet.map((profile) => profile.id).join(", ")}`,
        ].join("\n\n"),
      }];
      const verifyBeforeFinish = () => {
        const checklist = evaluatePreCompletionChecklist({
          workspaceRoot,
          baseCommit: workspace.baseCommit,
          policy,
          baselineReceipt,
          latestVerificationReceipt: codingRuntime.getLatestVerificationReceipt(),
        });
        return { ...checklist, receipt: codingRuntime.getLatestVerificationReceipt() };
      };
      const onMutation = () => {
        patchState = computeWorkspacePatchState({ workspaceRoot, baseCommit: workspace.baseCommit });
        const publicPatch = buildPublicPatchView({ workspaceRoot, baseCommit: workspace.baseCommit, policy, patchState });
        emit("patch.updated", {
          patchHash: patchState.patchHash,
          changedFiles: publicPatch.changedFiles,
          additions: publicPatch.additions,
          deletions: publicPatch.deletions,
        });
        const loopDetection = loopDetector.recordPatchHash(patchState.patchHash);
        return { patchState, loopDetection };
      };

      const result = await runBoundedAgentLoop({
        phase: "coding",
        messages: codingMessages,
        modelClient: client,
        toolRuntime: codingRuntime,
        budget,
        loopDetector,
        emit,
        signal,
        verifyBeforeFinish,
        onMutation,
        verificationProfileIds: ["full"],
      });
      if (signal?.aborted || result.status === "cancelled") return { status: "cancelled" };

      patchState = computeWorkspacePatchState({ workspaceRoot, baseCommit: workspace.baseCommit });
      repairRoundsForMemory = budget.snapshot().repairRounds;
      const verificationReceipt = codingRuntime.getLatestVerificationReceipt();
      receiptForMemory = verificationReceipt;
      const publicPatch = buildPublicPatchView({ workspaceRoot, baseCommit: workspace.baseCommit, policy, patchState });
      patchStateForMemory = { publicChangedFiles: publicPatch.changedFiles };
      writeArtifact("patch.diff", publicPatch.patchText);
      writeArtifact("verification.json", {
        baselineReceipt,
        verificationReceipt,
        checklist: sanitizeChecklist(result.checklist, workspaceRoot, policy),
        budget: budget.snapshot(),
      });

      if (result.status === "verified") {
        const summary = result.summary || plan.summary || taskSpec.requirement;
        emit("run.verified", {
          verificationReceipt: result.receipt || verificationReceipt,
          patchSummary: {
            patchHash: patchState.patchHash,
            changedFiles: publicPatch.changedFiles,
            additions: publicPatch.additions,
            deletions: publicPatch.deletions,
          },
          checklist: sanitizeChecklist(result.checklist, workspaceRoot, policy),
          summary,
        });
        if (request.requireDeliveryApproval === true && typeof waitForApproval === "function") {
          const approval = await waitForApproval("delivery", { patchHash: patchState.patchHash, summary });
          if (signal?.aborted || approval?.decision === "reject") return { status: signal?.aborted ? "cancelled" : "rejected" };
        }
        recordLesson("verified");
        return { status: "verified", patchState, verificationReceipt, checklist: result.checklist, budget: budget.snapshot() };
      }
      if (result.status === "stalled") {
        emit("run.stalled", {
          error: { code: "AGENT_LOOP_STALLED", reason: result.reason, detail: result.detail },
          evidence: { patchHash: patchState.patchHash, changedFiles: publicPatch.changedFiles, budget: budget.snapshot() },
        });
        recordLesson("stalled", "AGENT_LOOP_STALLED");
        return { ...result, patchState };
      }
      const failed = failRun(emit, result.errorCode || "AGENT_LOOP_FAILED", result.reason || "The bounded coding loop did not verify successfully", {
        ...result,
        evidence: { patchHash: patchState.patchHash, changedFiles: publicPatch.changedFiles, budget: budget.snapshot() },
      }, config);
      recordLesson(failed.status, failed.errorCode);
      return failed;
    } catch (error) {
      if (signal?.aborted || error?.code === "RUN_CANCELLED") return { status: "cancelled" };
      const failed = failRun(emit, error?.code || "RUN_EXECUTION_FAILED", error?.message || String(error), { details: error?.details }, config);
      recordLesson(failed.status, failed.errorCode);
      return failed;
    }
  };
}

function parseAgentPlan(text, requirement = "") {
  const normalized = stripThinkTags(text || "");
  const candidates = [normalized.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")];
  const first = normalized.indexOf("{");
  const last = normalized.lastIndexOf("}");
  if (first >= 0 && last > first) candidates.push(normalized.slice(first, last + 1));
  for (const candidate of candidates) {
    try { return normalizePlan(JSON.parse(candidate), requirement); } catch { /* use a readable fallback plan */ }
  }
  return normalizePlan({ summary: normalized || `Plan to implement: ${requirement}`, steps: [], candidateFiles: [], verificationStrategy: ["full"], risks: [] }, requirement);
}

function normalizePlan(value, requirement = "") {
  let plan = value;
  if (typeof plan === "string") {
    try { plan = JSON.parse(plan); } catch { plan = { summary: plan }; }
  }
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) plan = {};
  const strings = (items, kind) => Array.isArray(items) ? items.map((item) => {
    if (typeof item === "string") return item;
    if (!item || typeof item !== "object") return "";
    if (kind === "steps") { const action = item.action || ""; const title = item.title || action; const detail = item.detail && item.detail !== action ? ` — ${item.detail}` : ""; const files = Array.isArray(item.files) ? ` [${item.files.join(", ")}]` : item.file ? ` [${item.file}]` : ""; return `${title}${detail}${files}`; }
    if (kind === "candidateFiles") { const file = item.path || item.file || ""; return file ? `${file}${item.role ? ` (${item.role})` : ""}${item.why || item.evidence ? `: ${item.why || item.evidence}` : ""}` : ""; }
    if (kind === "risks") return `${item.risk || item.title || item.detail || ""}${item.mitigation ? `（缓解：${item.mitigation}）` : ""}`;
    return item.text || item.detail || item.title || item.description || "";
  }).filter(Boolean) : [];
  const summary = String(plan.summary || plan.content || `Implement: ${requirement}`);
  return {
    summary: truncateSummary(summary, 1800),
    steps: strings(plan.steps, "steps"),
    candidateFiles: strings(plan.candidateFiles, "candidateFiles"),
    verificationStrategy: strings(plan.verificationStrategy, "verificationStrategy").length ? strings(plan.verificationStrategy, "verificationStrategy") : ["full"],
    risks: strings(plan.risks, "risks"),
    assumptions: strings(plan.assumptions, "assumptions").slice(0, 6),
    outOfScope: strings(plan.outOfScope, "outOfScope").slice(0, 6),
  };
}

function truncateSummary(value, limit) {
  if (value.length <= limit) return value;
  const head = value.slice(0, limit - 1);
  const boundary = Math.max(head.lastIndexOf("。"), head.lastIndexOf("."), head.lastIndexOf("\n"), head.lastIndexOf(" "));
  return `${head.slice(0, boundary > limit * 0.6 ? boundary + 1 : head.length).trimEnd()}…`;
}

function failRun(emit, code, message, details, config = {}) {
  let safeMessage = String(message || "Run failed");
  for (const secret of [config?.llm?.apiKey, config?.ark?.apiKey]) if (secret) safeMessage = safeMessage.split(String(secret)).join("[REDACTED]");
  safeMessage = safeMessage.replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]").replace(/\bsk-[A-Za-z0-9_-]+\b/g, "[REDACTED]");
  const error = { code, message: safeMessage.slice(0, 1000) };
  if (details !== undefined) error.details = details;
  emit("run.failed", { error });
  return { status: "failed", errorCode: code, reason: error.message, details };
}

function protectOwnershipMarker(workspaceRoot, ownershipMarker) {
  if (typeof ownershipMarker !== "string" || !/^[A-Za-z0-9._-]+$/.test(ownershipMarker)) return;
  const excludePath = path.join(workspaceRoot, ".git", "info", "exclude");
  const existing = fs.readFileSync(excludePath, "utf8");
  if (existing.split(/\r?\n/).includes(ownershipMarker)) return;
  fs.appendFileSync(excludePath, `${existing && !existing.endsWith("\n") ? "\n" : ""}${ownershipMarker}\n`, "utf8");
}

function visibleChangedFiles(workspaceRoot, changedFiles, policy) {
  return changedFiles.filter((relativePath) => {
    try {
      assertPathInWorkspace({ workspaceRoot, relativePath, mode: "read", policy });
      return true;
    } catch {
      return false;
    }
  });
}

function memoryScopeKey(target) {
  if (!target || typeof target !== "object") return "unknown:unknown";
  const origin = target.kind === "external_repo" ? target.repoPath || target.sourcePath : target.fixturePath;
  let canonicalOrigin = String(origin || "");
  try { canonicalOrigin = fs.realpathSync(canonicalOrigin); } catch { canonicalOrigin = path.resolve(canonicalOrigin || "."); }
  return `${target.kind || "target"}:${crypto.createHash("sha256").update(canonicalOrigin).digest("hex")}`;
}

function buildPublicPatchView({ workspaceRoot, baseCommit, policy, patchState } = {}) {
  const diff = getGitDiff({ workspaceRoot, baseCommit, policy, maxLines: Number.MAX_SAFE_INTEGER });
  const counts = countDiffLines(diff.patchText);
  return {
    patchHash: patchState?.patchHash || null,
    patchText: diff.patchText,
    changedFiles: visibleChangedFiles(workspaceRoot, patchState?.changedFiles || [], policy),
    additions: counts.additions,
    deletions: counts.deletions,
  };
}

function sanitizeChecklist(checklist, workspaceRoot, policy) {
  if (!checklist || typeof checklist !== "object") return checklist || null;
  return { ...checklist, changedFiles: visibleChangedFiles(workspaceRoot, checklist.changedFiles || [], policy) };
}

module.exports = { createCodingRunExecutor, parseAgentPlan, normalizePlan, buildPublicPatchView, memoryScopeKey };
