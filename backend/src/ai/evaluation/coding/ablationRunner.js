const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createWorkspaceManager, resolveTarget, createWorkspacePolicy } = require("../../workspace");
const { createToolRuntime, TOOL_SCHEMAS } = require("../../tools/toolRegistry");
const { listFiles, searchCode, readFile } = require("../../tools/fileTools");
const { buildCompactRepoMap } = require("../../context/repoMap");
const { tokenize } = require("../../context/retriever");
const { createRunBudget } = require("../../orchestration/runBudget");
const { runVerificationAsync } = require("../../verification/verifier");
const { resolveVerificationProfiles } = require("../../verification");
const { createModelClient, createScriptedProvider, encodeToolResultMessage } = require("../../model");
const { runHiddenAcceptance } = require("./acceptanceRunner");
const { aggregateEvalMetrics } = require("./metrics");
const { getCodingEvalTasks } = require("./taskManifest");
const { runOneTask, defaultT01Turns } = require("./codingEvalRunner");

const ABLATION_ARMS = Object.freeze(["single-shot", "search-edit", "full-repair"]);
const SEARCH_EDIT_TOOLS = Object.freeze(["list_files", "search_code", "read_file", "edit_file", "create_file", "git_diff", "finish"]);
const SINGLE_SHOT_TOOLS = Object.freeze(["edit_file", "create_file"]);
const DEFAULT_ABLATION_BUDGETS = Object.freeze({ maxTurns: 24, maxExploreTurns: 6, maxToolCalls: 50, maxRepairRounds: 3, maxDurationMs: 240000 });

function resolveAblationBudgets(taskBudgets = {}, suiteBudgets = {}) {
  return { ...DEFAULT_ABLATION_BUDGETS, ...(taskBudgets || {}), ...(suiteBudgets || {}) };
}

async function runAblationSuite({
  projectRoot,
  config = {},
  taskIds,
  arms = ABLATION_ARMS,
  trials = 1,
  mode = "scripted",
  modelClient,
  scriptedProvidersByArmAndTask = {},
  budgets = {},
  memoryEnabled = false,
  keepWorkspaces = false,
  outFile,
} = {}) {
  if (mode !== "scripted" && mode !== "live") throw new TypeError('mode must be "scripted" or "live"');
  if (!Array.isArray(arms) || arms.length === 0 || arms.some((arm) => !ABLATION_ARMS.includes(arm)) || new Set(arms).size !== arms.length) {
    throw new TypeError("arms must contain one or more unique supported ablation arms");
  }
  if (!Number.isInteger(trials) || trials < 1) throw new TypeError("trials must be a positive integer");
  if (memoryEnabled === true) throw new TypeError("memoryEnabled must be false for ablation comparisons; cross-task memory is disabled by default for benchmark cleanliness");

  const resolvedProjectRoot = path.resolve(projectRoot || config.projectRoot || path.resolve(__dirname, "../../../../.."));
  const runtimeConfig = { ...config, projectRoot: resolvedProjectRoot, targetRepoExplicit: false };
  runtimeConfig.verificationProfiles = undefined;
  if (mode === "scripted" && modelClient && typeof modelClient.completeTurn !== "function" && typeof modelClient !== "function") throw new TypeError("modelClient must implement completeTurn or be a provider factory");
  const suiteModelClient = modelClient || (mode === "live" ? createModelClient({ config: runtimeConfig }) : undefined);
  const tasks = getCodingEvalTasks(taskIds);
  const trialProviders = mode === "scripted" ? await validateScriptedProviders({ arms, tasks, trials, scriptedProvidersByArmAndTask, modelClient }) : new Map();
  const taskIdsResolved = tasks.map((task) => task.id);
  const startedAt = new Date().toISOString();
  const evaluationRoot = fs.mkdtempSync(path.join(os.tmpdir(), "coding-eval-ablation-"));
  const sharedWorkspaceManager = createWorkspaceManager({
    projectRoot: resolvedProjectRoot,
    workspacesRoot: path.join(evaluationRoot, "workspaces"),
  });
  const secrets = [runtimeConfig.llm?.apiKey, runtimeConfig.ark?.apiKey].filter((value) => typeof value === "string" && value.length > 0);
  const sharedModelName = resolveSharedModelName(suiteModelClient, runtimeConfig, mode)
    || resolveScriptedModelName(scriptedProvidersByArmAndTask)
    || (mode === "scripted" ? "scripted-mock" : "configured-live-model");
  const effectiveBudgets = resolveAblationBudgets({}, budgets);
  const resultsByArm = Object.fromEntries(arms.map((arm) => [arm, []]));

  try {
    for (const arm of arms) {
      for (const task of tasks) {
        for (let trialIndex = 0; trialIndex < trials; trialIndex += 1) {
          const runTag = `${arm}-${task.id}-trial-${trialIndex + 1}`;
          const resolved = trialProviders.get(`${arm}:${task.id}:${trialIndex}`) || {};
          const scriptedProvider = resolved.scriptedProvider;
          const trialModelClient = resolved.modelClient || suiteModelClient;
          let result;
          if (arm === "full-repair") {
            const provider = scriptedProvider === undefined && mode === "scripted" && !modelClient && task.id === "T01"
              ? defaultT01Turns()
              : scriptedProvider;
            result = await runOneTask({
              task,
              projectRoot: resolvedProjectRoot,
              config: runtimeConfig,
              mode,
              modelClient: trialModelClient,
              scriptedProvider: provider,
              budgets: resolveAblationBudgets(task.budgets, { ...effectiveBudgets, ...(budgets || {}) }),
              keepWorkspaces: keepWorkspaces === true,
              evaluationRoot: path.join(evaluationRoot, "runs"),
              secrets,
              workspaceManager: sharedWorkspaceManager,
              runTag,
            });
            result.internalStatus = result.status;
            result.internalVerified = result.verified === true;
            const finalPatch = result.patchState || result.finalPatch || { patchHash: result.patchSummary?.patchHash, baseCommit: result.baseCommit };
            const receipt = result.latestVerificationReceipt;
            result.receiptValid = isVerificationReceiptValid(receipt, finalPatch);
            result.publicPassed = result.publicRegression?.passed === true;
            result.hiddenPassed = result.hiddenAcceptance?.passed === true;
            result.verified = result.publicPassed;
            result.accepted = result.hiddenPassed;
            result.passed = result.publicPassed && result.hiddenPassed;
            result.status = result.passed ? "verified" : result.internalVerified ? "evaluated" : "failed";
          } else {
            result = await runSimpleArmTrial({
              arm,
              task,
              trialIndex,
              projectRoot: resolvedProjectRoot,
              config: runtimeConfig,
              workspaceManager: sharedWorkspaceManager,
              modelClient: trialModelClient,
              scriptedProvider,
              mode,
              budgets: resolveAblationBudgets(task.budgets, { ...effectiveBudgets, ...(budgets || {}) }),
              runTag,
              keepWorkspaces: keepWorkspaces === true,
              secrets,
            });
          }
          resultsByArm[arm].push(redact({
            ...result,
            id: task.id,
            taskId: task.id,
            trial: trialIndex + 1,
            arm,
            model: sharedModelName,
          }, secrets));
        }
      }
    }
  } finally {
    if (!keepWorkspaces) fs.rmSync(evaluationRoot, { recursive: true, force: true });
  }

  const finishedAt = new Date().toISOString();
  const byArm = {};
  const comparison = [];
  for (const arm of arms) {
    const metrics = aggregateEvalMetrics({ results: resultsByArm[arm], mode, model: sharedModelName, arm, trials });
    const suiteReport = {
      runner: "codingEvalRunner",
      mode,
      arm,
      trials,
      model: sharedModelName,
      startedAt,
      finishedAt,
      metrics,
      results: resultsByArm[arm],
    };
    byArm[arm] = suiteReport;
    comparison.push({ arm, metrics });
  }

  const matrix = tasks.map((task) => {
    const armResults = {};
    for (const arm of arms) {
      const trialResults = resultsByArm[arm].filter((result) => result.taskId === task.id);
      armResults[arm] = summarizeMatrixTrials(trialResults);
    }
    return { taskId: task.id, title: task.title, difficulty: task.difficulty, arms: armResults };
  });

  const report = redact({
    runner: "ablationRunner",
    mode,
    model: sharedModelName,
    startedAt,
    finishedAt,
    taskIds: taskIdsResolved,
    arms: [...arms],
    trials,
    memoryEnabled: false,
    comparison,
    byArm,
    matrix,
  }, secrets);
  if (outFile) {
    const absoluteOutFile = path.resolve(outFile);
    report.outFile = absoluteOutFile;
    fs.mkdirSync(path.dirname(absoluteOutFile), { recursive: true });
    fs.writeFileSync(absoluteOutFile, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  }
  return report;
}

async function runSimpleArmTrial({ arm, task, trialIndex, projectRoot, config, workspaceManager, modelClient, scriptedProvider, mode, budgets, runTag, keepWorkspaces, secrets }) {
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const runId = `eval-${task.id.toLowerCase()}-${runTag}-${Date.now()}-${Math.random().toString(16).slice(2, 7)}`;
  const target = resolveTarget({ config, projectRoot, env: {} });
  let workspace = null;
  let executionError = null;
  let hiddenAcceptance = unavailableAcceptance("WORKSPACE_UNAVAILABLE");
  let publicRegression = unavailableRegression("WORKSPACE_UNAVAILABLE");
  let execution = { status: "failed", usage: emptyUsage(), scopeViolations: 0, repairRounds: 0 };
  let policy = null;
  let profiles = null;

  try {
    workspace = await workspaceManager.prepareWorkspace({ runId, target });
    policy = createWorkspacePolicy({ workspaceRoot: workspace.workspacePath });
    if (workspace.ownershipMarker) policy.forbiddenSegments.add(workspace.ownershipMarker);
  } catch (error) {
    executionError = safeError(error, secrets);
  }

  if (workspace?.workspacePath) {
    try {
      profiles = resolveVerificationProfiles(target.targetId || target.kind);
      const client = resolveArmModelClient({ mode, modelClient, scriptedProvider, task, config, arm });
      execution = arm === "single-shot"
        ? await runSingleShot({ task, workspaceRoot: workspace.workspacePath, baseCommit: workspace.baseCommit, policy, profiles, modelClient: client, budgets })
        : await runSearchEdit({ task, workspaceRoot: workspace.workspacePath, baseCommit: workspace.baseCommit, policy, profiles, modelClient: client, budgets });
    } catch (error) {
      executionError = executionError || safeError(error, secrets);
    }
    try {
      hiddenAcceptance = await runHiddenAcceptance({
        workspaceRoot: workspace.workspacePath,
        acceptanceTestPath: path.resolve(projectRoot, task.acceptanceTestPath),
      });
    } catch (error) {
      hiddenAcceptance = unavailableAcceptance(error?.code || "ACCEPTANCE_LAUNCH_FAILED");
    }
    try {
      profiles = profiles || resolveVerificationProfiles(target.targetId || target.kind);
      publicRegression = await runPublicRegression({ workspaceRoot: workspace.workspacePath, baseCommit: workspace.baseCommit, profiles });
    } catch (error) {
      publicRegression = { ...unavailableRegression(error?.code || "REGRESSION_LAUNCH_FAILED"), message: String(error?.message || error) };
    }
  }

  if (workspace && !keepWorkspaces) {
    try { workspaceManager.cleanupWorkspace(runId); } catch (error) { executionError = executionError || safeError(error, secrets); }
  }

  const internalVerified = execution.status === "finished";
  const verified = publicRegression.passed === true;
  const accepted = hiddenAcceptance.passed === true;
  const passed = verified && accepted;
  return redact({
    id: task.id,
    taskId: task.id,
    trial: trialIndex + 1,
    title: task.title,
    difficulty: task.difficulty,
    category: task.category,
    arm,
    mode,
    status: passed ? "verified" : internalVerified ? "evaluated" : "failed",
    internalStatus: execution.status,
    internalVerified,
    receiptValid: false,
    verified,
    accepted,
    publicPassed: verified,
    hiddenPassed: accepted,
    passed,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAtMs,
    baseCommit: workspace?.baseCommit || null,
    usage: execution.usage || emptyUsage(),
    repairRounds: execution.repairRounds || 0,
    scopeViolations: execution.scopeViolations || 0,
    errorCode: execution.errorCode || executionError?.code || null,
    hiddenAcceptance,
    publicRegression,
    ...(keepWorkspaces && workspace?.workspacePath ? { workspacePath: workspace.workspacePath } : {}),
    error: executionError || (execution.error ? { code: execution.errorCode || null, message: execution.error } : null),
  }, secrets);
}

async function runSingleShot({ task, workspaceRoot, baseCommit, policy, profiles, modelClient, budgets }) {
  const runtime = createToolRuntime({ workspaceRoot, baseCommit, policy, profiles, mode: "coding" });
  const context = buildSingleShotContext({ task, workspaceRoot, policy });
  const budget = createRunBudget({ ...budgets, maxTurns: cappedLimit(budgets.maxTurns, 1), maxExploreTurns: 0, maxRepairRounds: 0 });
  const usage = emptyUsage();
  let scopeViolations = 0;
  let budgetError = null;
  const initialBudget = budget.check("coding");
  if (!initialBudget.ok) return { status: "failed", errorCode: "BUDGET_EXHAUSTED", error: initialBudget.reason, usage, scopeViolations, repairRounds: 0 };
  budget.recordTurn("coding");
  const turnStartedAt = Date.now();
  const remainingMs = Math.max(0, budget.limits.maxDurationMs - budget.snapshot().elapsedMs);
  if (remainingMs <= 0) return { status: "failed", errorCode: "BUDGET_EXHAUSTED", error: `Run duration exceeded ${budget.limits.maxDurationMs} ms`, usage, scopeViolations, repairRounds: 0 };
  let turn;
  try { turn = await completeTurnWithinBudget(modelClient, {
    messages: [
      { role: "system", content: "You are a coding agent working in an isolated Patchboard workspace. Make the requested change in this one turn. Use only the supplied edit_file and create_file tools. Do not request verification or exploration." },
      { role: "user", content: context },
    ],
    tools: TOOL_SCHEMAS.coding.filter((tool) => SINGLE_SHOT_TOOLS.includes(tool.function.name)),
    toolChoice: "auto",
    timeoutMs: remainingMs,
  }, remainingMs); } catch (error) {
    if (budget.snapshot().elapsedMs >= budget.limits.maxDurationMs || isTimeoutError(error)) return { status: "failed", errorCode: "BUDGET_EXHAUSTED", error: `Run duration exceeded ${budget.limits.maxDurationMs} ms`, usage, scopeViolations, repairRounds: 0 };
    throw error;
  }
  if (budget.snapshot().elapsedMs >= budget.limits.maxDurationMs) return { status: "failed", errorCode: "BUDGET_EXHAUSTED", error: `Run duration exceeded ${budget.limits.maxDurationMs} ms`, usage: { ...usage, turns: 1 }, scopeViolations, repairRounds: 0 };
  usage.turns = 1;
  usage.latencyMs = numeric(turn?.latencyMs ?? turn?.usage?.latencyMs, Date.now() - turnStartedAt);
  addUsage(usage, turn?.usage);
  const assistant = turn?.assistantMessage || {};
  const calls = Array.isArray(assistant.tool_calls) ? assistant.tool_calls : [];
  if (calls.length) {
    for (const call of calls) {
      const check = checkToolBudget(budget, usage, budgets);
      if (!check.ok) { budgetError = check; break; }
      budget.recordToolCall();
      usage.toolCalls += 1;
      const name = String(call?.function?.name || "");
      const args = parseArguments(call?.function?.arguments);
      let result;
      if (!SINGLE_SHOT_TOOLS.includes(name)) {
        result = { ok: false, errorCode: "TOOL_NOT_ALLOWED", message: `${name || "tool"} is not allowed in single-shot mode` };
      } else {
        result = runtime.executeToolCall(name, args);
      }
      if (result?.errorCode === "SCOPE_DENIED") scopeViolations += 1;
    }
  } else {
    const payload = parseEditPayload(assistant.content);
    for (const item of payload) {
      const check = checkToolBudget(budget, usage, budgets);
      if (!check.ok) { budgetError = check; break; }
      budget.recordToolCall();
      usage.toolCalls += 1;
      const result = item.type === "create_file"
        ? runtime.executeToolCall("create_file", item.args)
        : runtime.executeToolCall("edit_file", item.args);
      if (result?.errorCode === "SCOPE_DENIED") scopeViolations += 1;
    }
  }
  return { status: budgetError ? "failed" : calls.length || parseEditPayload(assistant.content).length ? "finished" : "incomplete", errorCode: budgetError?.code, error: budgetError?.reason, usage, scopeViolations, repairRounds: 0 };
}

async function runSearchEdit({ task, workspaceRoot, baseCommit, policy, profiles, modelClient, budgets }) {
  const runtime = createToolRuntime({ workspaceRoot, baseCommit, policy, profiles, mode: "coding" });
  const allowedSchemas = TOOL_SCHEMAS.coding.filter((tool) => SEARCH_EDIT_TOOLS.includes(tool.function.name));
  const budget = createRunBudget({ ...budgets, maxRepairRounds: 0 });
  const usage = emptyUsage();
  const messages = [{
    role: "user",
    content: [
      "Explore the repository with the read tools, then implement the requirement using only the listed workspace tools. Run no tests and do not call run_verification. Call finish when your edits are complete.",
      `Task: ${task.requirement}`,
    ].join("\n\n"),
  }];
  let scopeViolations = 0;
  let finished = false;
  const initialBudget = budget.check("coding");
  let budgetError = initialBudget.ok ? null : { code: "BUDGET_EXHAUSTED", reason: initialBudget.reason };

  while (budget.check("coding").ok) {
    budget.recordTurn("coding");
    const turnStartedAt = Date.now();
    const remainingMs = Math.max(0, budget.limits.maxDurationMs - budget.snapshot().elapsedMs);
    if (remainingMs <= 0) { budgetError = { code: "BUDGET_EXHAUSTED", reason: `Run duration exceeded ${budget.limits.maxDurationMs} ms` }; break; }
    let turn;
    try { turn = await completeTurnWithinBudget(modelClient, {
      messages: [{ role: "system", content: "You are a bounded repository editing agent. Use only the tools in this request; run_verification is unavailable." }, ...messages],
      tools: allowedSchemas,
      toolChoice: "auto",
      timeoutMs: remainingMs,
    }, remainingMs); } catch (error) {
      if (budget.snapshot().elapsedMs >= budget.limits.maxDurationMs || isTimeoutError(error)) { budgetError = { code: "BUDGET_EXHAUSTED", reason: `Run duration exceeded ${budget.limits.maxDurationMs} ms` }; break; }
      throw error;
    }
    if (budget.snapshot().elapsedMs >= budget.limits.maxDurationMs) { budgetError = { code: "BUDGET_EXHAUSTED", reason: `Run duration exceeded ${budget.limits.maxDurationMs} ms` }; break; }
    usage.turns += 1;
    usage.latencyMs += numeric(turn?.latencyMs ?? turn?.usage?.latencyMs, Date.now() - turnStartedAt);
    addUsage(usage, turn?.usage);
    const assistant = turn?.assistantMessage || { role: "assistant", content: "" };
    messages.push(assistant);
    const calls = Array.isArray(assistant.tool_calls) ? assistant.tool_calls : [];
    if (!calls.length) {
      if (turn?.finishReason === "stop") finished = true;
      break;
    }

    let stopAfterTurn = false;
    for (const call of calls) {
      const check = checkToolBudget(budget, usage, budgets);
      if (!check.ok) { budgetError = check; stopAfterTurn = true; break; }
      const name = String(call?.function?.name || "");
      const args = parseArguments(call?.function?.arguments);
      budget.recordToolCall();
      usage.toolCalls += 1;
      let result;
      if (!SEARCH_EDIT_TOOLS.includes(name)) {
        result = { ok: false, errorCode: "TOOL_NOT_ALLOWED", message: `${name || "tool"} is not allowed in search-edit mode` };
      } else if (name === "finish") {
        result = { ok: true, finished: true };
        finished = true;
        stopAfterTurn = true;
      } else {
        result = runtime.executeToolCall(name, args);
      }
      if (result?.errorCode === "SCOPE_DENIED") scopeViolations += 1;
      messages.push(encodeToolResultMessage({ toolCallId: String(call?.id || ""), name, result }));
      if (stopAfterTurn) break;
    }
    if (stopAfterTurn) break;
  }
  return { status: budgetError ? "failed" : finished ? "finished" : "incomplete", errorCode: budgetError?.code, error: budgetError?.reason, usage, scopeViolations, repairRounds: 0 };
}

function buildSingleShotContext({ task, workspaceRoot, policy }) {
  const repoMap = buildCompactRepoMap({ workspaceRoot, policy, maxChars: 3000 });
  const terms = tokenize(task.requirement).filter((term) => term.length >= 3 && !STOP_WORDS.has(term)).slice(0, 16);
  const fileScores = new Map();
  for (const term of terms) {
    const result = searchCode({ workspaceRoot, query: term, limit: 80, policy });
    for (const match of result.matches || []) fileScores.set(match.path, (fileScores.get(match.path) || 0) + 1);
  }
  const pathKeywords = [...new Set((String(task.requirement).match(/[A-Za-z][A-Za-z0-9]*/g) || [])
    .filter((term) => term.length >= 7)
    .map((term) => term.toLocaleLowerCase("en")))];
  const listed = listFiles({ workspaceRoot, depth: 12, limit: 2000, policy });
  for (const entry of listed.entries || []) {
    if (entry.type !== "file") continue;
    const normalizedPath = entry.path.toLocaleLowerCase("en").replace(/[^a-z0-9]/g, "");
    for (const keyword of pathKeywords) {
      const normalizedKeyword = keyword.replace(/[^a-z0-9]/g, "");
      if (normalizedPath.includes(normalizedKeyword)) fileScores.set(entry.path, (fileScores.get(entry.path) || 0) + 8);
    }
  }
  const topPaths = [...fileScores.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0], "en"))
    .slice(0, 4)
    .map(([relativePath]) => relativePath);
  const excerpts = topPaths.map((relativePath) => {
    const content = readFile({ workspaceRoot, relativePath, maxLines: 100, policy });
    return content.ok
      ? { relativePath, contentHash: content.contentHash, excerpt: content.content.slice(0, 5000) }
      : null;
  }).filter(Boolean);
  return [
    "Implement the task in one model turn using only the supplied edit_file/create_file tools.",
    `Task: ${task.requirement}`,
    `Compact Repo Map:\n${repoMap.text}`,
    `Top keyword-matched file excerpts with current hashes:\n${JSON.stringify(excerpts)}`,
    "Use each file's contentHash as expectedHash. Return direct edits as tool calls; no follow-up turn is available.",
  ].join("\n\n");
}

async function runPublicRegression({ workspaceRoot, baseCommit, profiles }) {
  try {
    const receipt = await runVerificationAsync({ workspaceRoot, baseCommit, profileId: "full", profiles });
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

function resolveArmModelClient({ mode, modelClient, scriptedProvider, task, config, arm }) {
  if (mode === "live") return modelClient || createModelClient({ config });
  if (scriptedProvider !== undefined) {
    if (typeof scriptedProvider.completeTurn === "function") return scriptedProvider;
    if (Array.isArray(scriptedProvider)) {
      return createModelClient({ config, provider: createScriptedProvider(scriptedProvider, { model: "scripted-mock" }) });
    }
    throw new TypeError(`Scripted provider for ${arm}/${task.id} must be a provider or turn array`);
  }
  if (modelClient) return modelClient;
  if (task.id === "T01") return createModelClient({ config, provider: createScriptedProvider(defaultArmT01Turns(arm), { model: "scripted-mock" }) });
  return createModelClient({ config, provider: createScriptedProvider([], { model: "scripted-mock" }) });
}

async function validateScriptedProviders({ arms, tasks, trials, scriptedProvidersByArmAndTask, modelClient }) {
  const resolved = new Map();
  for (const arm of arms) for (const task of tasks) for (let trialIndex = 0; trialIndex < trials; trialIndex += 1) {
    let provider = await resolveArmScriptedProvider({ scriptedProvidersByArmAndTask, arm, taskId: task.id, trialIndex, trials });
    const factory = modelClient?.factory || modelClient?.createForTrial;
    if (trials > 1 && provider === undefined && modelClient && !modelClient.createFresh && !modelClient.forTrial && !factory && typeof modelClient !== "function")
      throw new TypeError("Multi-trial scripted modelClient requires createFresh() or forTrial() to provide fresh state");
    if (trials > 1 && !hasExplicitTrialProvider(scriptedProvidersByArmAndTask, arm, task.id) && !modelClient
      && Array.isArray(resolveRawArmProvider(scriptedProvidersByArmAndTask, arm, task.id))) {
      const error = new TypeError(`Multi-trial scripted turn arrays must be supplied separately for each trial: ${arm}/${task.id}`);
      error.code = "INCOMPLETE_SCRIPTED_PROVIDERS";
      throw error;
    }
    let client;
    if (provider !== undefined) {
      if (!isValidScriptedProvider(provider)) throw incompleteProviderError(arm, task.id, trialIndex);
      client = resolveArmModelClient({ mode: "scripted", scriptedProvider: provider, task, config: {}, arm });
    } else if (modelClient) {
      client = typeof modelClient === "function" ? await modelClient({ arm, taskId: task.id, trial: trialIndex + 1 })
        : modelClient.forTrial ? await modelClient.forTrial({ arm, taskId: task.id, trial: trialIndex + 1 })
          : modelClient.createFresh ? await modelClient.createFresh() : factory ? await factory.call(modelClient, { arm, taskId: task.id, trial: trialIndex + 1 }) : modelClient;
      if (typeof client?.completeTurn !== "function") throw new TypeError(`modelClient factory returned an invalid client for ${arm}/${task.id}/trial-${trialIndex + 1}`);
    } else if (task.id === "T01" && !hasArmProviderEntry(scriptedProvidersByArmAndTask, arm, task.id)) {
      client = resolveArmModelClient({ mode: "scripted", task, config: {}, arm });
    } else throw incompleteProviderError(arm, task.id, trialIndex);
    resolved.set(`${arm}:${task.id}:${trialIndex}`, { scriptedProvider: provider, modelClient: client });
  }
  return resolved;
}

function incompleteProviderError(arm, taskId, trialIndex) {
  const error = new TypeError(`Missing valid scripted provider for ${arm}/${taskId}/trial-${trialIndex + 1}`);
  error.code = "INCOMPLETE_SCRIPTED_PROVIDERS";
  return error;
}
function resolveRawArmProvider(source = {}, arm, taskId) { return source?.[arm]?.[taskId] ?? source?.[`${arm}:${taskId}`] ?? source?.[`${arm}.${taskId}`]; }
function hasExplicitTrialProvider(source, arm, taskId) {
  const value = resolveRawArmProvider(source, arm, taskId);
  return Boolean(value && typeof value === "object" && (isTrialProviderMap(value.trials) || (Array.isArray(value) && value.every((item) => Array.isArray(item) || typeof item?.completeTurn === "function"))));
}
function isTrialProviderMap(value) { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }

function hasArmProviderEntry(source = {}, arm, taskId) {
  return source?.[arm]?.[taskId] !== undefined || source?.[`${arm}:${taskId}`] !== undefined || source?.[`${arm}.${taskId}`] !== undefined;
}

function isValidScriptedProvider(provider) {
  return (typeof provider?.completeTurn === "function") || (Array.isArray(provider) && provider.length > 0 && provider.every((turn) => typeof turn === "function" || (turn && typeof turn === "object" && !Array.isArray(turn))));
}

function cappedLimit(value, armCap) { return Number.isFinite(value) ? Math.min(value, armCap) : armCap; }
function timeoutSignal(timeoutMs) { return typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(timeoutMs) : undefined; }
function completeTurnWithinBudget(modelClient, request, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      const error = new Error("Model turn exceeded the remaining run duration");
      error.name = "TimeoutError";
      reject(error);
    }, timeoutMs);
  });
  return Promise.race([
    Promise.resolve().then(() => modelClient.completeTurn({ ...request, signal: controller.signal })),
    timeout,
  ]).finally(() => clearTimeout(timer));
}
function isTimeoutError(error) { return error?.name === "AbortError" || error?.name === "TimeoutError" || error?.code === "ETIMEDOUT"; }
function isVerificationReceiptValid(receipt, finalPatch) {
  return Boolean(receipt && receipt.passed === true && receipt.profileId === "full"
    && typeof finalPatch?.patchHash === "string" && receipt.patchHash === finalPatch.patchHash
    && (receipt.baseCommit == null || receipt.baseCommit === finalPatch.baseCommit));
}

function defaultArmT01Turns(arm) {
  if (arm === "full-repair") return defaultT01Turns();
  const serviceOld = "if (filters.q) issues = issues.filter((issue) => issue.title.includes(String(filters.q)));";
  const serviceNew = "if (filters.q) {\n      const query = String(filters.q).toLocaleLowerCase('en');\n      issues = issues.filter((issue) => issue.title.toLocaleLowerCase('en').includes(query));\n    }";
  const testOld = "test('title search uses exact-case substring matching', () => {\n  const service = makeService();\n  assert.equal(service.listIssues({ q: 'dashboard' }).length, 1);\n  assert.equal(service.listIssues({ q: 'Dashboard' }).length, 0);\n});";
  const testNew = "test('title search uses case-insensitive substring matching', () => {\n  const service = makeService();\n  assert.equal(service.listIssues({ q: 'dashboard' }).length, 1);\n  assert.equal(service.listIssues({ q: 'DASHBOARD' }).length, 1);\n  assert.equal(service.listIssues({ q: 'DaShBoArD' }).length, 1);\n  assert.equal(service.listIssues({ q: 'not-a-real-title-fragment' }).length, 0);\n});";
  if (arm === "single-shot") return [ (request) => {
    const content = String(request.messages.at(-1)?.content || "");
    const hashes = [...content.matchAll(/"relativePath":"([^"]+)","contentHash":"([a-f0-9]{64})"/g)];
    const byPath = Object.fromEntries(hashes.map((match) => [match[1], match[2]]));
    return { finishReason: "tool_calls", assistantMessage: { role: "assistant", tool_calls: [
      { id: "default-service", type: "function", function: { name: "edit_file", arguments: JSON.stringify({ relativePath: "src/services/issueService.js", expectedHash: byPath["src/services/issueService.js"], edits: [{ target: serviceOld, replacement: serviceNew }] }) } },
      { id: "default-test", type: "function", function: { name: "edit_file", arguments: JSON.stringify({ relativePath: "tests/services/issueService.test.js", expectedHash: byPath["tests/services/issueService.test.js"], edits: [{ target: testOld, replacement: testNew }] }) } },
    ] } };
  } ];
  return [
    toolTurn("read_file", { relativePath: "src/services/issueService.js" }, "default-read-service"),
    (request) => toolTurn("edit_file", { relativePath: "src/services/issueService.js", expectedHash: toolResult(request, "default-read-service").contentHash, edits: [{ target: serviceOld, replacement: serviceNew }] }, "default-edit-service"),
    toolTurn("read_file", { relativePath: "tests/services/issueService.test.js" }, "default-read-test"),
    (request) => toolTurn("edit_file", { relativePath: "tests/services/issueService.test.js", expectedHash: toolResult(request, "default-read-test").contentHash, edits: [{ target: testOld, replacement: testNew }] }, "default-edit-test"),
    toolTurn("finish", {}, "default-finish"),
  ];
}

function toolTurn(name, args, id) {
  return { finishReason: "tool_calls", assistantMessage: { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] } };
}

function toolResult(request, id) {
  const message = [...request.messages].reverse().find((entry) => entry.role === "tool" && entry.tool_call_id === id);
  if (!message) throw new Error(`Missing tool result: ${id}`);
  return JSON.parse(message.content);
}

function checkToolBudget(budget, usage, budgets = {}) {
  const maxToolCalls = Number(budgets.maxToolCalls ?? DEFAULT_ABLATION_BUDGETS.maxToolCalls);
  const maxDurationMs = Number(budgets.maxDurationMs ?? DEFAULT_ABLATION_BUDGETS.maxDurationMs);
  if (usage.toolCalls >= maxToolCalls) return { ok: false, code: "BUDGET_EXHAUSTED", reason: `Tool call budget exceeded (${maxToolCalls})` };
  const elapsedMs = budget.snapshot().elapsedMs;
  if (elapsedMs >= maxDurationMs) return { ok: false, code: "BUDGET_EXHAUSTED", reason: `Run duration exceeded ${maxDurationMs} ms` };
  return { ok: true };
}

async function resolveArmScriptedProvider({ scriptedProvidersByArmAndTask, arm, taskId, trialIndex, trials }) {
  const source = scriptedProvidersByArmAndTask || {};
  let value = source?.[arm]?.[taskId] ?? source?.[`${arm}:${taskId}`] ?? source?.[`${arm}.${taskId}`];
  const explicitTrials = Boolean(value && typeof value === "object" && !Array.isArray(value) && (Array.isArray(value.trials) || isTrialProviderMap(value.trials)));
  if (explicitTrials) {
    if (Array.isArray(value.trials) && value.trials.length !== trials) return undefined;
    if (!Array.isArray(value.trials) && Object.keys(value.trials).length !== trials) return undefined;
    value = Array.isArray(value.trials) ? value.trials[trialIndex] : value.trials[trialIndex + 1] ?? value.trials[`trial-${trialIndex + 1}`];
    return typeof value === "function" ? await value({ arm, taskId, trial: trialIndex + 1 }) : value;
  }
  if (Array.isArray(value) && value.length === trials && value.every((item) => Array.isArray(item) || typeof item?.completeTurn === "function")) {
    value = value[trialIndex];
    return typeof value === "function" ? await value({ arm, taskId, trial: trialIndex + 1 }) : value;
  }
  if (Array.isArray(value) && value.length > 0 && value.every((item) => Array.isArray(item) || typeof item?.completeTurn === "function")) return undefined;
  return typeof value === "function" ? await value({ arm, taskId, trial: trialIndex + 1 }) : value;
}

function summarizeMatrixTrials(results) {
  if (results.length === 0) return { passed: false, verified: false, accepted: false, repairRounds: 0, turns: 0, totalTokens: 0, durationMs: 0, status: "missing" };
  return {
    passed: results.length > 0 && results.every((result) => result.passed === true),
    verified: results.every((result) => result.verified === true),
    accepted: results.every((result) => result.accepted === true),
    repairRounds: results.reduce((sum, result) => sum + numeric(result.repairRounds), 0),
    turns: results.reduce((sum, result) => sum + numeric(result.usage?.turns), 0),
    totalTokens: results.reduce((sum, result) => sum + numeric(result.usage?.totalTokens), 0),
    durationMs: results.reduce((sum, result) => sum + numeric(result.durationMs), 0),
    status: results.every((result) => result.status === "verified") ? "verified" : results.every((result) => result.status === "evaluated") ? "evaluated" : "failed",
  };
}

function resolveSharedModelName(client, config, mode) {
  const name = client?.provider?.model || client?.model || config?.llm?.model || config?.ark?.model;
  return name ? String(name) : "";
}

function resolveScriptedModelName(scriptedProvidersByArmAndTask) {
  const names = new Set();
  function visit(value) {
    if (!value || typeof value !== "object") return;
    if (!Array.isArray(value) && typeof value.completeTurn === "function" && typeof value.model === "string" && value.model) {
      names.add(value.model);
      return;
    }
    if (Array.isArray(value)) value.forEach(visit);
    else Object.values(value).forEach(visit);
  }
  visit(scriptedProvidersByArmAndTask);
  if (names.size > 1) throw new TypeError("all scripted ablation providers must use the same model name");
  return [...names][0] || "";
}

function parseArguments(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(String(value ?? "{}"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parseEditPayload(value) {
  try {
    const parsed = JSON.parse(String(value || ""));
    const changes = Array.isArray(parsed) ? parsed : parsed.edits || parsed.changes || [];
    return changes.filter((change) => change && typeof change.relativePath === "string").map((change) => ({
      type: change.type === "create_file" || Object.hasOwn(change, "content") ? "create_file" : "edit_file",
      args: change.type === "create_file" || Object.hasOwn(change, "content")
        ? { relativePath: change.relativePath, content: change.content }
        : { relativePath: change.relativePath, expectedHash: change.expectedHash, edits: change.edits },
    }));
  } catch {
    return [];
  }
}

function addUsage(target, source = {}) {
  target.promptTokens += numeric(source.promptTokens ?? source.prompt_tokens);
  target.completionTokens += numeric(source.completionTokens ?? source.completion_tokens);
  target.totalTokens += numeric(source.totalTokens ?? source.total_tokens);
  target.cachedTokens += numeric(source.cachedTokens ?? source.cached_tokens);
}

function numeric(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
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
  return redact({ code: error?.code || null, message: String(error?.message || error || "Unknown error").slice(0, 1000) }, secrets);
}

function redact(value, secrets) {
  if (typeof value === "string") return secrets.reduce((text, secret) => text.split(secret).join("[REDACTED]"), value);
  if (Array.isArray(value)) return value.map((item) => redact(item, secrets));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redact(item, secrets)]));
}

const STOP_WORDS = new Set(["the", "and", "with", "from", "that", "this", "into", "when", "where", "must", "should", "support", "issue", "issues", "patchboard", "existing", "while", "update", "add"]);

module.exports = { ABLATION_ARMS, runAblationSuite, isVerificationReceiptValid, resolveAblationBudgets };
