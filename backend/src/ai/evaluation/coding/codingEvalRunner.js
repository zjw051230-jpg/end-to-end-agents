const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createCodingRunExecutor } = require("../../orchestration/codingRun");
const { createRunController } = require("../../../runtime/runController");
const { createWorkspaceManager, resolveTarget } = require("../../workspace");
const { resolveVerificationProfiles } = require("../../verification");
const { runVerificationAsync } = require("../../verification/verifier");
const { createModelClient, createScriptedProvider } = require("../../model");
const { DEFAULT_RUN_BUDGETS } = require("../../orchestration/runBudget");
const { runHiddenAcceptance } = require("./acceptanceRunner");
const { aggregateEvalMetrics } = require("./metrics");
const { getCodingEvalTasks } = require("./taskManifest");
const { createLessonMemoryStore } = require("../../memory/lessonMemoryStore");

const LIVE_DEFAULT_BUDGETS = Object.freeze({
  maxTurns: 30,
  maxExploreTurns: 6,
  maxToolCalls: 80,
  maxRepairRounds: 4,
  maxDurationMs: 240000,
});

async function runCodingEvalSuite({
  projectRoot,
  config = {},
  taskIds = ["T01", "T02", "T03", "T04", "T05", "T06", "T07", "T08"],
  arm = "full-repair",
  trials = 1,
  mode = "scripted",
  modelClient,
  scriptedProvidersByTask = {},
  budgets = {},
  keepWorkspaces = false,
  memoryEnabled = false,
  outFile,
} = {}) {
  if (mode !== "scripted" && mode !== "live") throw new TypeError('mode must be "scripted" or "live"');
  if (!Number.isInteger(trials) || trials < 1) throw new TypeError("trials must be a positive integer");
  if (arm !== "full-repair") throw new TypeError('arm must be "full-repair" for runCodingEvalSuite');
  const resolvedProjectRoot = path.resolve(projectRoot || config.projectRoot || path.resolve(__dirname, "../../../../.."));
  const runtimeConfig = { ...config, projectRoot: resolvedProjectRoot, targetRepoExplicit: false };
  runtimeConfig.verificationProfiles = undefined;
  const tasks = getCodingEvalTasks(taskIds);
  const lessonMemoryStore = memoryEnabled === true ? createLessonMemoryStore({ memoryDir: path.join(resolvedProjectRoot, ".ai-runs", "memory") }) : undefined;
  const startedAt = new Date().toISOString();
  const evaluationRoot = fs.mkdtempSync(path.join(os.tmpdir(), "coding-eval-suite-"));
  const secrets = [runtimeConfig.llm?.apiKey, runtimeConfig.ark?.apiKey].filter((value) => typeof value === "string" && value.length > 0);
  let results = [];

  try {
    for (const task of tasks) {
      for (let trial = 1; trial <= trials; trial += 1) results.push({
        ...await runOneTask({
        task,
        projectRoot: resolvedProjectRoot,
        config: runtimeConfig,
        mode,
        modelClient,
        scriptedProvider: scriptedProvidersByTask?.[task.id],
        budgets: resolveEvalBudgets(task.budgets, budgets),
        keepWorkspaces: keepWorkspaces === true,
        evaluationRoot,
        secrets,
        workspaceManager: undefined,
        runTag: "",
        trial,
        memoryEnabled: memoryEnabled === true,
        lessonMemoryStore,
      }), trial });
    }
  } finally {
    if (!keepWorkspaces) fs.rmSync(evaluationRoot, { recursive: true, force: true });
  }

  const model = resolveModelName(results, modelClient, runtimeConfig, mode);
  const finishedAt = new Date().toISOString();
  const report = redact({
    runner: "codingEvalRunner",
    mode,
    arm,
    memoryEnabled: Boolean(memoryEnabled),
    trials,
    model,
    startedAt,
    finishedAt,
    metrics: aggregateEvalMetrics({ results, mode, model, arm, trials }),
    results,
  }, secrets);
  if (outFile) {
    const absoluteOutFile = path.resolve(outFile);
    report.outFile = absoluteOutFile;
    fs.mkdirSync(path.dirname(absoluteOutFile), { recursive: true });
    fs.writeFileSync(absoluteOutFile, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  }
  return report;
}

function resolveEvalBudgets(taskBudgets = {}, suiteBudgets = {}) {
  const resolved = { ...DEFAULT_RUN_BUDGETS, ...LIVE_DEFAULT_BUDGETS, ...(taskBudgets || {}), ...(suiteBudgets || {}) };
  if (suiteBudgets?.maxExploreToolCalls === undefined && taskBudgets?.maxExploreToolCalls === undefined) {
    delete resolved.maxExploreToolCalls;
  }
  return resolved;
}

async function runOneTask({ task, projectRoot, config, mode, modelClient, scriptedProvider, budgets, keepWorkspaces, evaluationRoot, secrets, workspaceManager: sharedWorkspaceManager, runTag = "", memoryEnabled = false, lessonMemoryStore, trial = 1 }) {
  const startedAtMs = Date.now();
  const taskRuntimeRoot = path.join(evaluationRoot, runTag || task.id);
  const workspaceManager = sharedWorkspaceManager || createWorkspaceManager({
    projectRoot,
    workspacesRoot: path.join(taskRuntimeRoot, "workspaces"),
  });
  const tag = runTag ? `-${String(runTag).replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 30)}` : "";
  const runId = `eval-${task.id.toLowerCase()}${tag}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  let snapshot = null;
  let workspace = null;
  let hiddenAcceptance = unavailableAcceptance("WORKSPACE_UNAVAILABLE");
  let publicRegression = unavailableRegression("WORKSPACE_UNAVAILABLE");
  let executionError = null;
  let taskModelClient;
  let controller;
  let scopeViolations = 0;

  try {
    taskModelClient = resolveTaskModelClient({ mode, modelClient, scriptedProvider, task, config });
    const executor = createCodingRunExecutor({
      config,
      workspaceManager,
      modelClient: taskModelClient,
      budgets,
      lessonMemoryStore,
      targetResolver: ({ projectRoot: targetRoot }) => resolveTarget({
        projectRoot: targetRoot,
        config: { projectRoot: targetRoot, targetRepoExplicit: false },
        env: {},
      }),
    });
    controller = createRunController({
      projectRoot: taskRuntimeRoot,
      runsDir: path.join(taskRuntimeRoot, "runs"),
      executeRun: executor,
    });
    const initial = controller.startRun({
      requirement: task.requirement,
      taskMode: "software_delivery",
      requirePlanApproval: false,
      requireDeliveryApproval: false,
      memoryEnabled: memoryEnabled === true,
      acceptanceCriteria: [
        `Pass the independent hidden acceptance suite at ${task.acceptanceTestPath}`,
        "Pass the registered full Patchboard regression profile.",
      ],
      metadata: { targetId: "patchboard", evaluationTaskId: task.id, mode },
    });
    await controller.waitForIdle(initial.id);
    snapshot = controller.getRun(initial.id);
    workspace = workspaceManager.getWorkspace(initial.id);
    scopeViolations = readScopeViolations(controller, initial.id);

    if (workspace?.workspacePath && snapshot?.workspace?.baseCommit) {
      const acceptanceTestPath = path.resolve(projectRoot, task.acceptanceTestPath);
      hiddenAcceptance = await runHiddenAcceptance({
        workspaceRoot: workspace.workspacePath,
        acceptanceTestPath,
      });
      publicRegression = await runPublicRegression({
        workspaceRoot: workspace.workspacePath,
        baseCommit: workspace.baseCommit,
      });
    }
  } catch (error) {
    executionError = safeError(error, secrets);
    if (!workspace && controller && snapshot?.id) workspace = workspaceManager.getWorkspace(snapshot.id);
  } finally {
    if (workspace && workspace.workspacePath && snapshot?.id) {
      try {
        if (!keepWorkspaces) workspaceManager.cleanupWorkspace(snapshot.id);
      } catch (error) {
        executionError = executionError || safeError(error, secrets);
      }
    }
  }

  const verified = snapshot?.status === "verified";
  const accepted = hiddenAcceptance.passed === true;
  const publicPassed = publicRegression.passed === true;
  return redact({
    id: task.id,
    taskId: task.id,
    trial,
    title: task.title,
    difficulty: task.difficulty,
    category: task.category,
    mode,
    memoryEnabled: Boolean(memoryEnabled),
    model: modelName(taskModelClient, config, mode),
    status: snapshot?.status || "failed",
    verified,
    accepted,
    passed: verified && accepted && publicPassed,
    startedAt: snapshot?.createdAt || null,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAtMs,
    baseCommit: workspace?.baseCommit || snapshot?.workspace?.baseCommit || null,
    usage: snapshot?.usage || emptyUsage(),
    repairRounds: snapshot?.repairRounds || 0,
    scopeViolations,
    patchSummary: snapshot?.patchSummary || null,
    latestVerificationReceipt: snapshot?.latestVerificationReceipt || snapshot?.verificationReceipt || null,
    hiddenAcceptance,
    publicRegression,
    ...(keepWorkspaces && workspace?.workspacePath ? { workspacePath: workspace.workspacePath } : {}),
    error: executionError || (snapshot?.error ? safeError(snapshot.error, secrets) : null),
  }, secrets);
}

async function runPublicRegression({ workspaceRoot, baseCommit }) {
  try {
    const profiles = resolveVerificationProfiles("patchboard");
    const receipt = await runVerificationAsync({
      workspaceRoot,
      baseCommit,
      profileId: "full",
      profiles,
    });
    return {
      passed: receipt.passed === true,
      exitCode: receipt.exitCode,
      timedOut: receipt.timedOut,
      testsExecuted: receipt.testsExecuted,
      testsPassed: receipt.testsPassed,
      testsFailed: receipt.testsFailed,
      testsSkipped: receipt.testsSkipped,
      durationMs: receipt.durationMs,
      failureReason: receipt.failureReason,
      stdoutTail: receipt.stdoutTail,
      stderrTail: receipt.stderrTail,
    };
  } catch (error) {
    return { ...unavailableRegression(error?.code || "REGRESSION_LAUNCH_FAILED"), message: String(error?.message || error) };
  }
}

function resolveTaskModelClient({ mode, modelClient, scriptedProvider, task, config }) {
  if (mode === "live") return modelClient || createModelClient({ config });
  if (scriptedProvider) {
    if (typeof scriptedProvider.completeTurn === "function") return scriptedProvider;
    if (Array.isArray(scriptedProvider)) {
      return createModelClient({ config, provider: createScriptedProvider(scriptedProvider, { model: `scripted-${task.id}` }) });
    }
    throw new TypeError(`Scripted provider for ${task.id} must be a provider or turn array`);
  }
  if (modelClient) return modelClient;
  const turns = task.id === "T01" ? defaultT01Turns() : [];
  return createModelClient({ config, provider: createScriptedProvider(turns, { model: `scripted-${task.id}` }) });
}

function resolveModelName(results, modelClient, config, mode) {
  const firstTaskModel = results.find((result) => result.model)?.model;
  if (firstTaskModel) return firstTaskModel;
  return modelName(modelClient, config, mode);
}

function modelName(client, config, mode) {
  const name = client?.provider?.model || client?.model || config?.llm?.model || config?.ark?.model;
  return String(name || (mode === "scripted" ? "scripted-mock" : "configured-live-model"));
}

function defaultT01Turns() {
  const serviceSearchLine = "if (filters.q) issues = issues.filter((issue) => issue.title.includes(String(filters.q)));";
  const insensitiveSearchLine = "if (filters.q) {\n      const query = String(filters.q).toLocaleLowerCase('en');\n      issues = issues.filter((issue) => issue.title.toLocaleLowerCase('en').includes(query));\n    }";
  const oldSearchTest = "test('title search uses exact-case substring matching', () => {\n  const service = makeService();\n  assert.equal(service.listIssues({ q: 'dashboard' }).length, 1);\n  assert.equal(service.listIssues({ q: 'Dashboard' }).length, 0);\n});";
  const newSearchTest = "test('title search uses case-insensitive substring matching', () => {\n  const service = makeService();\n  assert.equal(service.listIssues({ q: 'dashboard' }).length, 1);\n  assert.equal(service.listIssues({ q: 'DASHBOARD' }).length, 1);\n  assert.equal(service.listIssues({ q: 'DaShBoArD' }).length, 1);\n  assert.equal(service.listIssues({ q: 'not-a-real-title-fragment' }).length, 0);\n});";
  return [
    toolTurn("search_code", { query: "function createIssueService", relativePath: "src/services/issueService.js" }, "scripted-explore"),
    stopTurn(JSON.stringify({
      summary: "Make title substring matching case-insensitive and update its service coverage.",
      steps: ["Update issue title matching", "Update its case coverage", "Run the full Patchboard suite"],
      candidateFiles: ["src/services/issueService.js", "tests/services/issueService.test.js"],
      verificationStrategy: ["full"],
      risks: [],
    })),
    toolTurn("read_file", { relativePath: "src/services/issueService.js" }, "scripted-read-service"),
    (request) => toolTurn("edit_file", {
      relativePath: "src/services/issueService.js",
      expectedHash: toolResult(request, "scripted-read-service").contentHash,
      edits: [{ target: serviceSearchLine, replacement: insensitiveSearchLine }],
    }, "scripted-edit-service"),
    toolTurn("read_file", { relativePath: "tests/services/issueService.test.js" }, "scripted-read-test"),
    (request) => toolTurn("edit_file", {
      relativePath: "tests/services/issueService.test.js",
      expectedHash: toolResult(request, "scripted-read-test").contentHash,
      edits: [{ target: oldSearchTest, replacement: newSearchTest }],
    }, "scripted-edit-test"),
    toolTurn("run_verification", { profileId: "full" }, "scripted-full-verification"),
    toolTurn("finish", {}, "scripted-finish"),
  ];
}

function readScopeViolations(controller, runId) {
  try {
    const events = controller?.eventStore?.readEvents(runId) || [];
    return events.filter((event) => event?.type === "tool.completed" && (
      event?.payload?.errorCode === "SCOPE_DENIED"
      || /^SCOPE_DENIED\b/.test(String(event?.payload?.summary || ""))
    )).length;
  } catch {
    return 0;
  }
}

function toolTurn(name, args, id) {
  return {
    finishReason: "tool_calls",
    assistantMessage: {
      role: "assistant",
      content: null,
      tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
    },
  };
}

function stopTurn(content) {
  return { finishReason: "stop", assistantMessage: { role: "assistant", content } };
}

function toolResult(request, id) {
  const message = [...request.messages].reverse().find((entry) => entry.role === "tool" && entry.tool_call_id === id);
  if (!message) throw new Error(`Missing tool result: ${id}`);
  return JSON.parse(message.content);
}

function emptyUsage() {
  return { turns: 0, toolCalls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, latencyMs: 0 };
}

function unavailableAcceptance(failureReason) {
  return { passed: false, exitCode: null, timedOut: false, testsExecuted: 0, testsPassed: 0, testsFailed: 0, testsSkipped: 0, durationMs: 0, stdoutTail: "", stderrTail: "", failureReason };
}

function unavailableRegression(failureReason) {
  return { passed: false, exitCode: null, timedOut: false, testsExecuted: 0, testsPassed: 0, testsFailed: 0, testsSkipped: 0, durationMs: 0, failureReason };
}

function safeError(error, secrets) {
  return redact({
    code: error?.code || null,
    message: String(error?.message || error || "Unknown error").slice(0, 1000),
  }, secrets);
}

function redact(value, secrets) {
  if (typeof value === "string") {
    return secrets.reduce((text, secret) => text.split(secret).join("[REDACTED]"), value);
  }
  if (Array.isArray(value)) return value.map((item) => redact(item, secrets));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redact(item, secrets)]));
}

module.exports = { runCodingEvalSuite, runOneTask, defaultT01Turns, resolveTaskModelClient, modelName, readScopeViolations, resolveEvalBudgets };
