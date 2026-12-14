const express = require("express");
const fs = require("node:fs");
const path = require("node:path");
const { loadSkills } = require("../ai/skills/skillLoader");
const { loadProjectSkills } = require("../ai/skills/projectSkillLoader");
const { SkillRegistry } = require("../ai/skills/skillRegistry");
const { resolveSkillPlan } = require("../ai/skills/skillPlanResolver");
const { buildRepositoryIndex } = require("../ai/context/repositoryIndexer");
const { retrieveContext } = require("../ai/context/retriever");
const { runPipeline } = require("../ai/orchestration/runPipeline");
const { replayTask } = require("../ai/orchestration/replayTask");
const {
  runAlgorithmStage,
  runAllAlgorithmStages,
  runNextAlgorithmStage,
} = require("../ai/orchestration/algorithmStageRunner");
const { TASK_MODES } = require("../ai/orchestration/taskModes");
const {
  createDeliveryPreview,
  createLocalCommit,
  createRemotePreview,
  createRemotePr,
} = require("../ai/delivery/prDeliveryAgent");
const { previewRunDelivery, commitRunDelivery, previewRunRemoteDelivery, rejectSandboxRemotePr } = require("../ai/delivery/runDeliveryGate");
const { createWorkspacePolicy } = require("../ai/workspace/workspacePolicy");
const { chatCompletion } = require("../ai/model/openaiCompatibleClient");
const { createRunController } = require("../runtime/runController");
const { TERMINAL_STATUSES } = require("../runtime/runReducer");
const { CODING_EVAL_TASKS, ABLATION_ARMS } = require("../ai/evaluation/coding");

function createAiRouter({ config, taskStore, runController } = {}) {
  const router = express.Router();
  const durableRuns = runController || createRunController({ projectRoot: config.projectRoot });
  const skillsDirectory = require("node:path").join(__dirname, "../ai/skills/definitions");
  const projectSkillsDirectory = require("node:path").join(__dirname, "../ai/skills/project");

  router.get("/config", (req, res) => {
    const fs = require("node:fs");
    const path = require("node:path");
    const skills = loadSkills(skillsDirectory);
    const projectSkills = loadProjectSkills(projectSkillsDirectory);
    const resolvedLlm = config.llm || config.ark || {};
    res.json({
      repoPath: config.conduitRepoPath,
      targetRepoPath: config.targetRepoPath || config.conduitRepoPath,
      targetRepoExplicit: Boolean(config.targetRepoExplicit),
      targetRepoAvailable: config.targetRepoAvailable !== undefined
        ? Boolean(config.targetRepoAvailable)
        : fs.existsSync(config.targetRepoPath || config.conduitRepoPath || ""),
      autonomousTargetExplicit: config.autonomousTargetExplicit !== undefined
        ? Boolean(config.autonomousTargetExplicit)
        : Boolean(config.targetRepoExplicit),
      availableTargets: [
        { id: "patchboard", label: "内置 Patchboard 沙盒", kind: "patchboard", path: "patchboard", available: true },
        ...((config.targetRepoAvailable ?? fs.existsSync(config.targetRepoPath || config.conduitRepoPath || ""))
          ? [{ id: path.basename(config.targetRepoPath || config.conduitRepoPath), label: path.basename(config.targetRepoPath || config.conduitRepoPath), kind: "external", path: path.resolve(config.targetRepoPath || config.conduitRepoPath), available: true }]
          : []),
      ],
      agentMode: config.agentMode || "legacy",
      llm: {
        provider: resolvedLlm.provider || "openai-compatible",
        model: resolvedLlm.model || "",
        baseUrl: resolvedLlm.baseUrl || "",
        modelConfigured: Boolean(resolvedLlm.model),
        apiKeyConfigured: Boolean(resolvedLlm.apiKey),
      },
      ark: {
        baseUrl: config.ark?.baseUrl || "",
        modelConfigured: Boolean(config.ark?.model),
        apiKeyConfigured: Boolean(config.ark?.apiKey),
      },
      skillCount: skills.length + projectSkills.length,
      legacySkillCount: skills.length,
      projectSkillCount: projectSkills.length,
      skillTaxonomyVersion: "v2-agent-matrix",
      agentSkillsCompatibleCount: projectSkills.filter(
        (skill) => skill.classification?.standard === "agent-skills-compatible",
      ).length,
      skillLayers: [...new Set(projectSkills.map((skill) => skill.type))],
      skills: skills.map(({ id, name, requirementType }) => ({ id, name, requirementType })),
    });
  });

  router.get("/eval/tasks", (req, res) => {
    res.json({
      tasks: CODING_EVAL_TASKS.map(({ id, title, difficulty, category, requirement }) => ({ id, title, difficulty, category, requirement })),
      arms: ABLATION_ARMS,
    });
  });

  router.get("/eval/reports", (req, res) => {
    const reports = readEvalReports(config.projectRoot, [config.llm?.apiKey, config.ark?.apiKey]);
    res.json({ reports, latest: reports[0] || null });
  });

  router.get("/skills", (req, res) => {
    res.json({
      legacySkills: loadSkills(skillsDirectory),
      projectSkills: loadProjectSkills(projectSkillsDirectory),
    });
  });

  router.post("/context/search", (req, res) => {
    const { query = "", limit = 8 } = req.body || {};
    const skills = loadSkills(skillsDirectory);
    const projectSkills = loadProjectSkills(projectSkillsDirectory);
    const legacyMatchedSkill = new SkillRegistry(skills).match(query);
    const skillPlan = resolveSkillPlan({ requirement: query, legacySkill: legacyMatchedSkill, projectSkills });
    const projectMatchedSkill = skillPlan.primaryProjectSkill;
    const index = buildRepositoryIndex(config.conduitRepoPath);
    const results = retrieveContext({
      query,
      index,
      contextHints: [
        ...(legacyMatchedSkill?.contextHints || []),
        ...(skillPlan.primaryProjectContextHints?.candidatePaths || []),
      ],
      limit,
    });
    res.json({
      matchedSkill: legacyMatchedSkill,
      legacyMatchedSkill,
      projectMatchedSkill,
      skillPlan,
      filesIndexed: index.length,
      results,
    });
  });

  router.post("/tasks", (req, res, next) => {
    try {
      const {
        requirement,
        taskMode,
        applyChanges = false,
        runTests = false,
        executionMode,
        agentMode,
        targetPath,
        targetKind,
        requirePlanApproval,
        requireDeliveryApproval,
        metadata,
      } = req.body || {};
      if (!requirement || !String(requirement).trim()) {
        return res.status(400).json({ error: "requirement is required" });
      }

      const autonomous = executionMode === "autonomous"
        || agentMode === "autonomous"
        || (config.agentMode === "autonomous"
          && taskMode !== TASK_MODES.ALGORITHM_COMPETITION
          && executionMode !== "legacy");
      if (autonomous) {
        const run = durableRuns.startRun({
          requirement,
          taskMode: taskMode || "software_delivery",
          ...(Object.hasOwn(req.body || {}, "targetPath") ? { targetPath } : {}),
          ...(Object.hasOwn(req.body || {}, "targetKind") ? { targetKind } : {}),
          requirePlanApproval: requirePlanApproval !== false,
          requireDeliveryApproval: requireDeliveryApproval !== false,
          metadata: { ...(metadata || {}), applyChanges, runTests },
        });
        return res.status(202).json({
          run,
          task: run,
          eventsUrl: "/api/ai/tasks/" + run.id + "/events",
        });
      }

      const task = runPipeline({ requirement, taskMode, applyChanges, runTests, config });
      taskStore.save(task);
      return res.status(201).json({ task });
    } catch (error) {
      return next(error);
    }
  });

  router.get("/tasks", (req, res) => {
    const durable = durableRuns.listRuns();
    const durableIds = new Set(durable.map((run) => run.id));
    const legacy = taskStore.list().filter((task) => !durableIds.has(task.id));
    res.json({
      tasks: [...durable, ...legacy].sort((left, right) => String(right.createdAt || "").localeCompare(String(left.createdAt || ""))),
    });
  });

  router.get("/tasks/:taskId", (req, res) => {
    const run = durableRuns.getRun(req.params.taskId);
    if (run) return res.json({ task: run, run });
    const task = taskStore.get(req.params.taskId);
    if (!task) return res.status(404).json({ error: "task not found" });
    return res.json({ task });
  });

  router.get("/tasks/:taskId/events", (req, res) => {
    const run = durableRuns.getRun(req.params.taskId);
    if (!run) return res.status(404).json({ error: "task not found" });
    const eventStore = durableRuns.eventStore;
    const afterSeq = getAfterSequence(req);
    if (req.query?.format === "json") {
      return res.json({ events: eventStore.readEvents(run.id, { afterSeq }) });
    }

    res.set("Content-Type", "text/event-stream");
    res.set("Cache-Control", "no-cache");
    res.set("Connection", "keep-alive");
    if (typeof res.flushHeaders === "function") res.flushHeaders();

    let lastSent = afterSeq;
    let isReplaying = true;
    let closed = false;
    const buffered = [];
    let unsubscribe = () => {};
    const cleanup = () => {
      if (closed) return;
      closed = true;
      unsubscribe();
    };
    const closeStream = () => {
      cleanup();
      if (!res.writableEnded) res.end();
    };
    const sendEvent = (event) => {
      if (closed || event.seq <= lastSent) return;
      res.write("id: " + event.seq + "\nevent: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
      lastSent = event.seq;
      if (isTerminalEvent(event.type)) closeStream();
    };

    unsubscribe = eventStore.subscribe(run.id, (event) => {
      if (isReplaying) buffered.push(event);
      else sendEvent(event);
    });
    req.on("close", cleanup);
    if (typeof res.on === "function") res.on("close", cleanup);
    for (const event of eventStore.readEvents(run.id, { afterSeq })) sendEvent(event);
    isReplaying = false;
    buffered.sort((left, right) => left.seq - right.seq).forEach(sendEvent);
    if (!closed && TERMINAL_STATUSES.includes(durableRuns.getRun(req.params.taskId)?.status)) closeStream();
    return undefined;
  });

  router.get("/tasks/:taskId/stages", (req, res) => {
    const task = taskStore.get(req.params.taskId);
    if (!task) return res.status(404).json({ error: "task not found" });
    if (!isAlgorithmTask(task)) return res.status(400).json({ error: "task is not an algorithm_competition workflow" });
    return res.json({ stages: task.stages });
  });

  router.get("/tasks/:taskId/artifacts", (req, res) => {
    const run = durableRuns.getRun(req.params.taskId);
    if (run) return res.json({ artifacts: run.artifacts || [] });
    const task = taskStore.get(req.params.taskId);
    if (!task) return res.status(404).json({ error: "task not found" });
    if (!isAlgorithmTask(task)) return res.status(400).json({ error: "task is not an algorithm_competition workflow" });
    const artifacts = req.query.type
      ? task.artifacts.filter((artifact) => artifact.type === req.query.type)
      : task.artifacts;
    return res.json({ artifacts });
  });

  router.get("/tasks/:taskId/artifacts/:artifactName", (req, res, next) => {
    try {
      const run = durableRuns.getRun(req.params.taskId);
      if (!run) return res.status(404).json({ error: "run not found" });
      const content = durableRuns.eventStore.readArtifact(run.id, req.params.artifactName);
      if (content === null) return res.status(404).json({ error: "artifact not found" });
      return res.json({ name: req.params.artifactName, content });
    } catch (error) {
      return next(error);
    }
  });

  router.post("/tasks/:taskId/approve", (req, res, next) => {
    try {
      const result = durableRuns.approveRun(req.params.taskId, req.body || {});
      return res.json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.post("/tasks/:taskId/followup", (req, res, next) => {
    try {
      const run = durableRuns.continueRun(req.params.taskId, { instruction: req.body?.instruction });
      return res.status(202).json({ run, task: run });
    } catch (error) {
      return next(error);
    }
  });

  router.post("/tasks/:taskId/cancel", (req, res, next) => {
    try {
      const result = durableRuns.cancelRun(req.params.taskId, req.body || {});
      return res.json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.post("/tasks/:taskId/rerun", (req, res, next) => {
    try {
      const run = durableRuns.rerun(req.params.taskId, req.body || {});
      return res.status(202).json({
        run,
        task: run,
        eventsUrl: "/api/ai/tasks/" + run.id + "/events",
      });
    } catch (error) {
      return next(error);
    }
  });

  router.post("/tasks/:taskId/stages/:stageId/run", (req, res, next) => {
    try {
      const task = taskStore.get(req.params.taskId);
      if (!task) return res.status(404).json({ error: "task not found" });
      if (!isAlgorithmTask(task)) return res.status(400).json({ error: "task is not an algorithm_competition workflow" });
      const force = req.body?.force === true || req.query.force === "true";
      const { task: updatedTask, result } = runAlgorithmStage(task, req.params.stageId, { force });
      taskStore.save(updatedTask);
      return res.status(result.status === "blocked" ? 409 : 200).json({ task: updatedTask, result });
    } catch (error) {
      return next(error);
    }
  });

  router.post("/tasks/:taskId/run-next", (req, res, next) => {
    try {
      const task = taskStore.get(req.params.taskId);
      if (!task) return res.status(404).json({ error: "task not found" });
      if (!isAlgorithmTask(task)) return res.status(400).json({ error: "task is not an algorithm_competition workflow" });
      const { task: updatedTask, result } = runNextAlgorithmStage(task);
      taskStore.save(updatedTask);
      return res.status(result.status === "blocked" ? 409 : 200).json({ task: updatedTask, result });
    } catch (error) {
      return next(error);
    }
  });

  router.post("/tasks/:taskId/run-all", (req, res, next) => {
    try {
      const task = taskStore.get(req.params.taskId);
      if (!task) return res.status(404).json({ error: "task not found" });
      if (!isAlgorithmTask(task)) return res.status(400).json({ error: "task is not an algorithm_competition workflow" });
      const { task: updatedTask, results } = runAllAlgorithmStages(task, { fromStage: req.body?.fromStage });
      taskStore.save(updatedTask);
      const blocked = results.find((result) => result.status === "blocked");
      return res.status(blocked ? 409 : 200).json({ task: updatedTask, results });
    } catch (error) {
      return next(error);
    }
  });

  router.post("/tasks/:taskId/replay", (req, res, next) => {
    try {
      const { taskMode, fromStage, runAll = false, applyChanges = false, runTests = false } = req.body || {};
      const task = replayTask({
        taskStore,
        taskId: req.params.taskId,
        config,
        taskMode,
        fromStage,
        runAll,
        applyChanges,
        runTests,
      });
      return res.status(201).json({ task });
    } catch (error) {
      return next(error);
    }
  });

  router.get("/tasks/:taskId/delivery/preview", (req, res, next) => {
    try {
      const run = durableRuns.getRun(req.params.taskId);
      if (run) {
        const policy = createWorkspacePolicy({ workspaceRoot: run.workspace?.workspacePath || ".", ...(Array.isArray(run.writablePrefixes) ? { writablePrefixes: run.writablePrefixes } : {}) });
        return res.json({ delivery: previewRunDelivery({ run, policy }) });
      }
      const task = taskStore.get(req.params.taskId);
      if (!task) return res.status(404).json({ error: "task not found" });

      const delivery = createDeliveryPreview({ repoRoot: config.conduitRepoPath, task });
      return res.json({ delivery });
    } catch (error) {
      return next(error);
    }
  });

  router.post("/tasks/:taskId/delivery/commit", (req, res, next) => {
    try {
      const run = durableRuns.getRun(req.params.taskId);
      if (run) {
        const policy = createWorkspacePolicy({ workspaceRoot: run.workspace?.workspacePath || ".", ...(Array.isArray(run.writablePrefixes) ? { writablePrefixes: run.writablePrefixes } : {}) });
        const { expectedPatchHash, reviewGeneration } = req.body || {};
        const result = commitRunDelivery({ run, runController: durableRuns, policy, expectedPatchHash, reviewGeneration });
        return res.status(201).json(result);
      }
      const task = taskStore.get(req.params.taskId);
      if (!task) return res.status(404).json({ error: "task not found" });

      const delivery = createLocalCommit({ repoRoot: config.conduitRepoPath, task });
      const updatedTask = attachDeliveryStage(task, delivery.status, delivery);
      taskStore.save(updatedTask);
      return res.status(201).json({ task: updatedTask, delivery });
    } catch (error) {
      return next(error);
    }
  });

  router.get("/tasks/:taskId/delivery/remote-preview", (req, res, next) => {
    try {
      const run = durableRuns.getRun(req.params.taskId);
      if (run) return res.json({ delivery: previewRunRemoteDelivery({ run }) });
      const task = taskStore.get(req.params.taskId);
      if (!task) return res.status(404).json({ error: "task not found" });

      const delivery = createRemotePreview({ repoRoot: config.conduitRepoPath, task });
      return res.json({ delivery });
    } catch (error) {
      return next(error);
    }
  });

  router.post("/tasks/:taskId/delivery/pr", (req, res, next) => {
    try {
      const run = durableRuns.getRun(req.params.taskId);
      if (run) {
        rejectSandboxRemotePr({ run });
        previewRunRemoteDelivery({ run });
        const delivery = createRemotePr({ repoRoot: run.workspace.workspacePath, task: run, approval: req.body || {} });
        return res.status(202).json({ task: run, delivery });
      }
      const task = taskStore.get(req.params.taskId);
      if (!task) return res.status(404).json({ error: "task not found" });

      const delivery = createRemotePr({ repoRoot: config.conduitRepoPath, task, approval: req.body || {} });
      const updatedTask = attachDeliveryStage(task, delivery.status, delivery);
      taskStore.save(updatedTask);
      return res.status(202).json({ task: updatedTask, delivery });
    } catch (error) {
      return next(error);
    }
  });

  router.post("/model/debug", async (req, res, next) => {
    try {
      const content = req.body?.message || "ping";
      const result = await chatCompletion({
        ark: config.ark,
        messages: [
          { role: "system", content: "You are an AI orchestration debug endpoint." },
          { role: "user", content },
        ],
      });
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  return router;
}

function readEvalReports(projectRoot, configuredSecrets = []) {
  const root = path.resolve(projectRoot || process.cwd());
  const runsDirectory = path.join(root, ".ai-runs");
  let directoryStats;
  let realRoot;
  let realRunsDirectory;
  try {
    directoryStats = fs.lstatSync(runsDirectory);
    if (!directoryStats.isDirectory() || directoryStats.isSymbolicLink()) return [];
    realRoot = fs.realpathSync(root);
    realRunsDirectory = fs.realpathSync(runsDirectory);
    const relativeRunsDirectory = path.relative(realRoot, realRunsDirectory);
    if (!relativeRunsDirectory || relativeRunsDirectory === ".." || relativeRunsDirectory.startsWith(`..${path.sep}`) || path.isAbsolute(relativeRunsDirectory)) return [];
  } catch {
    return [];
  }

  const entries = [];
  try {
    for (const entry of fs.readdirSync(realRunsDirectory, { withFileTypes: true })) {
      if (!entry.isFile() || !/^eval-[A-Za-z0-9._-]+\.json$/.test(entry.name)) continue;
      const filePath = path.join(realRunsDirectory, entry.name);
      try {
        const stats = fs.lstatSync(filePath);
        if (!stats.isFile() || stats.isSymbolicLink()) continue;
        const realFilePath = fs.realpathSync(filePath);
        if (path.dirname(realFilePath) !== realRunsDirectory) continue;
        entries.push({ filePath: realFilePath, mtimeMs: stats.mtimeMs, name: entry.name });
      } catch {
        // Ignore a report that disappears or changes type while the directory is read.
      }
    }
  } catch {
    return [];
  }
  entries.sort((left, right) => right.mtimeMs - left.mtimeMs || right.name.localeCompare(left.name, "en"));

  const reports = [];
  for (const entry of entries) {
    try {
      const report = JSON.parse(fs.readFileSync(entry.filePath, "utf8"));
      if (!isEvalReportShape(report)) continue;
      reports.push(projectEvalReport(report, entry.name, configuredSecrets));
      if (reports.length >= 20) break;
    } catch {
      // Corrupt reports are omitted so one bad file cannot break the read-only endpoint.
    }
  }
  return reports;
}

function isEvalReportShape(report) {
  if (!report || typeof report !== "object" || Array.isArray(report) || !["live", "scripted"].includes(report.mode)) return false;
  if (report.runner === "codingEvalRunner") return Boolean(report.metrics && typeof report.metrics === "object" && !Array.isArray(report.metrics)
    && Object.keys(report.metrics).some((key) => METRIC_FIELDS.includes(key)) && Array.isArray(report.results));
  if (report.runner !== "ablationRunner" || !Array.isArray(report.arms) || report.arms.length === 0
    || !report.arms.every((arm) => SUPPORTED_ABLATION_ARMS.includes(arm))) return false;
  const byArmValid = report.byArm && typeof report.byArm === "object" && !Array.isArray(report.byArm)
    && Object.entries(report.byArm).some(([arm, suite]) => SUPPORTED_ABLATION_ARMS.includes(arm) && suite && typeof suite === "object"
      && suite.metrics && typeof suite.metrics === "object" && Array.isArray(suite.results));
  const comparisonValid = Array.isArray(report.comparison) && report.comparison.some((row) => row && SUPPORTED_ABLATION_ARMS.includes(row.arm)
    && row.metrics && typeof row.metrics === "object");
  return Boolean(byArmValid || comparisonValid);
}

const SUPPORTED_ABLATION_ARMS = ["single-shot", "search-edit", "full-repair"];
const METRIC_FIELDS = ["mode", "model", "arm", "trials", "taskCount", "verifiedCount", "acceptedCount", "passedCount", "passAt1", "passPowK", "firstPatchPassCount", "firstPatchPassRate", "repairTriggeredCount", "repairSuccessCount", "repairSuccessRate", "regressionFailureCount", "regressionRate", "medianLatencyMs", "p95LatencyMs", "totalLatencyMs", "totalTokens", "cachedTokens", "tokensPerSuccess", "avgTurns", "avgToolCalls", "scopeViolations"];

function safeString(value, secrets = []) {
  if (typeof value !== "string") return undefined;
  return secrets.filter((secret) => typeof secret === "string" && secret.length).reduce((text, secret) => text.split(secret).join("[redacted]"), value).slice(0, 500);
}
function finiteNumber(value) { return typeof value === "number" && Number.isFinite(value) ? value : undefined; }
function boolean(value) { return typeof value === "boolean" ? value : undefined; }
function projectFields(source, fields, secrets = []) {
  if (!source || typeof source !== "object" || Array.isArray(source)) return {};
  const output = {};
  for (const field of fields) {
    const value = source[field];
    if (typeof value === "string") output[field] = safeString(value, secrets);
    else if (typeof value === "boolean") output[field] = value;
    else if (typeof value === "number" && Number.isFinite(value)) output[field] = value;
  }
  return output;
}
function projectTypedFields(source, strings, numbers, booleans, secrets = []) {
  if (!source || typeof source !== "object" || Array.isArray(source)) return {};
  const output = {};
  for (const field of strings) if (typeof source[field] === "string") output[field] = safeString(source[field], secrets);
  for (const field of numbers) if (typeof source[field] === "number" && Number.isFinite(source[field])) output[field] = source[field];
  for (const field of booleans) if (typeof source[field] === "boolean") output[field] = source[field];
  return output;
}

function projectMetrics(metrics, secrets = []) {
  const projected = {};
  for (const key of METRIC_FIELDS) {
    if (!Object.hasOwn(metrics || {}, key)) continue;
    const value = metrics[key];
    if (["mode", "model", "arm"].includes(key)) {
      if (typeof value === "string" && (key !== "arm" || SUPPORTED_ABLATION_ARMS.includes(value))) projected[key] = safeString(value, secrets);
    } else if (["passAt1", "passPowK"].includes(key)) {
      const summary = projectFields(value, ["k", "ratio", "numerator", "denominator"]);
      projected[key] = Object.fromEntries(Object.entries(summary).filter(([, item]) => typeof item === "number" && Number.isFinite(item)));
    } else if (typeof value === "number" && Number.isFinite(value)) projected[key] = value;
  }
  return projected;
}

function projectResults(results = [], secrets = []) {
  if (!Array.isArray(results)) return [];
  return results.filter((result) => result && typeof result === "object" && !Array.isArray(result)).map((result) => {
    const output = projectTypedFields(result,
      ["title", "category", "status", "internalStatus", "errorCode"],
      ["trial", "turns", "toolCalls", "tokens", "cachedTokens", "cacheHitPct", "latencyMs", "durationMs", "repairCycles", "repairRounds", "scopeViolations"],
      ["passed", "verified", "internalVerified", "receiptValid", "publicPassed", "hiddenPassed", "accepted"], secrets);
    if (typeof result.arm === "string" && SUPPORTED_ABLATION_ARMS.includes(result.arm)) output.arm = result.arm;
    const id = safeString(result.taskId ?? result.id, secrets);
    if (id !== undefined) { output.taskId = id; output.id = id; }
    const assignNumber = (name, value) => { const number = finiteNumber(value); if (number !== undefined) output[name] = number; };
    const assignBoolean = (name, value) => { const bit = boolean(value); if (bit !== undefined) output[name] = bit; };
    assignNumber("durationMs", result.durationMs ?? result.latencyMs);
    assignNumber("latencyMs", result.latencyMs ?? result.durationMs);
    assignNumber("turns", result.turns ?? result.usage?.turns);
    assignNumber("toolCalls", result.toolCalls ?? result.usage?.toolCalls);
    assignNumber("tokens", result.tokens ?? result.usage?.totalTokens);
    assignNumber("cachedTokens", result.cachedTokens ?? result.usage?.cachedTokens);
    assignNumber("cacheHitPct", result.cacheHitPct ?? result.usage?.cacheHitPct);
    assignNumber("repairRounds", result.repairRounds ?? result.repairCycles);
    assignNumber("repairCycles", result.repairCycles ?? result.repairRounds);
    assignBoolean("publicPassed", result.publicPassed ?? result.publicRegression?.passed);
    assignBoolean("hiddenPassed", result.hiddenPassed ?? result.hiddenAcceptance?.passed);
    assignBoolean("accepted", result.accepted ?? result.hiddenAcceptance?.passed ?? result.hiddenPassed);
    assignBoolean("verified", result.verified);
    assignBoolean("internalVerified", result.internalVerified ?? result.verified);
    assignBoolean("receiptValid", result.receiptValid);
    const errorCode = safeString(result.errorCode ?? result.error?.code, secrets);
    if (errorCode !== undefined) output.errorCode = errorCode;
    return output;
  });
}

function projectEvalReport(report, fileName, secrets = []) {
  const fields = ["runner", "mode", "arm", "arms", "model", "trials", "memoryEnabled", "startedAt", "finishedAt", "createdAt", "taskIds"];
  const projected = { fileName: safeString(fileName, secrets), ...projectFields(report, fields, secrets) };
  if (report.metrics) projected.metrics = projectMetrics(report.metrics, secrets);
  for (const key of ["runner", "mode", "arm", "model", "startedAt", "finishedAt", "createdAt"]) if (projected[key] !== undefined && typeof projected[key] !== "string") delete projected[key];
  if (projected.arm !== undefined && !SUPPORTED_ABLATION_ARMS.includes(report.arm)) delete projected.arm;
  for (const key of ["trials"]) if (projected[key] !== undefined && (!Number.isFinite(projected[key]) || projected[key] < 0)) delete projected[key];
  if (projected.memoryEnabled !== undefined && typeof projected.memoryEnabled !== "boolean") delete projected.memoryEnabled;
  for (const key of ["arms", "taskIds"]) if (Array.isArray(report[key])) projected[key] = report[key].filter((item) => typeof item === "string" && (key !== "arms" || SUPPORTED_ABLATION_ARMS.includes(item))).map((item) => safeString(item, secrets)).filter(Boolean);
  if (Array.isArray(report.comparison)) projected.comparison = report.comparison.filter((row) => row && SUPPORTED_ABLATION_ARMS.includes(row.arm)).map((row) => ({ arm: row.arm, metrics: projectMetrics(row.metrics, secrets) }));
  if (Array.isArray(report.matrix)) projected.matrix = report.matrix.filter((row) => row && typeof row === "object").map((row) => ({ ...projectTypedFields(row, ["taskId", "title", "status"], [], [], secrets), arms: row.arms && typeof row.arms === "object" ? Object.fromEntries(Object.entries(row.arms).filter(([arm]) => SUPPORTED_ABLATION_ARMS.includes(arm)).map(([arm, cell]) => [arm, projectTypedFields(cell, ["status"], ["repairRounds", "turns", "totalTokens", "durationMs"], ["passed", "verified", "accepted"], secrets)])) : {} }));
  if (report.byArm && typeof report.byArm === "object" && !Array.isArray(report.byArm)) projected.byArm = Object.fromEntries(Object.entries(report.byArm).filter(([arm, suite]) => SUPPORTED_ABLATION_ARMS.includes(arm) && suite && typeof suite === "object" && !Array.isArray(suite)).map(([arm, suite]) => [arm, { metrics: projectMetrics(suite.metrics, secrets), results: projectResults(suite.results, secrets) }]));
  if (Array.isArray(report.results)) projected.results = projectResults(report.results, secrets);
  return projected;
}

function isAlgorithmTask(task) {
  return task?.taskMode === TASK_MODES.ALGORITHM_COMPETITION;
}

function getAfterSequence(req) {
  const header = typeof req.get === "function" ? req.get("Last-Event-ID") : null;
  const value = header || req.headers?.["last-event-id"] || req.query?.afterSeq || 0;
  const sequence = Number(value);
  return Number.isFinite(sequence) && sequence > 0 ? Math.floor(sequence) : 0;
}

function isTerminalEvent(type) {
  return [
    "run.committed",
    "run.pr_created",
    "run.failed",
    "run.stalled",
    "run.cancelled",
    "run.interrupted",
    "approval.rejected",
  ].includes(type);
}

function attachDeliveryStage(task, status, delivery) {
  const updatedTask = {
    ...task,
    status,
    delivery,
    stages: [
      ...task.stages,
      {
        name: "pr-delivery",
        status,
        completedAt: new Date().toISOString(),
        output: delivery,
      },
    ],
  };
  return updatedTask;
}

module.exports = { createAiRouter };
