const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { createScriptedProvider } = require("../../model");
const { runHiddenAcceptance } = require("./acceptanceRunner");
const { aggregateEvalMetrics } = require("./metrics");
const { runCodingEvalSuite } = require("./codingEvalRunner");
const { runAblationSuite, ABLATION_ARMS } = require("./ablationRunner");
const { createAiRouter } = require("../../../routes/aiRoutes");
const { TaskStore } = require("../../../runtime/taskStore");
const { spawnSync } = require("node:child_process");

const projectRoot = path.resolve(__dirname, "../../../../..");
const baselineWorkspace = path.join(projectRoot, "fixtures/patchboard");
const acceptanceRoot = path.join(projectRoot, "fixtures/coding-eval/acceptance");

describe("coding agent evaluation harness", () => {
  it("fails all hidden suites against the unchanged Patchboard baseline", async () => {
    for (const id of ["T01", "T02", "T03", "T04", "T05", "T06", "T07", "T08"]) {
      const result = await runHiddenAcceptance({
        workspaceRoot: baselineWorkspace,
        acceptanceTestPath: path.join(acceptanceRoot, `${id}.acceptance.test.js`),
      });
      expect(result.passed).toBe(false);
      expect(result.testsExecuted).toBeGreaterThan(0);
    }
  }, 60000);

  it("runs a scripted T01 agent, hidden acceptance, and public regression", async () => {
    const result = await runCodingEvalSuite({
      projectRoot,
      config: { projectRoot },
      taskIds: ["T01"],
      mode: "scripted",
      scriptedProvidersByTask: {
        T01: createScriptedProvider(t01Turns(), { model: "coding-eval-test-script" }),
      },
    });

    expect(result.mode).toBe("scripted");
    expect(result.results).toHaveLength(1);
    expect(result.results[0]).toMatchObject({
      id: "T01",
      verified: true,
      accepted: true,
      passed: true,
      hiddenAcceptance: { passed: true },
      publicRegression: { passed: true },
    });
    expect(result.metrics.passedCount).toBe(1);
  }, 120000);

  it("runs two standalone trials and rejects unsupported suite options", async () => {
    const result = await runCodingEvalSuite({ projectRoot, config: { projectRoot }, taskIds: ["T01"], trials: 2, mode: "scripted" });
    expect(result.results.map((item) => item.trial)).toEqual([1, 2]);
    expect(result.metrics.passPowK).toMatchObject({ k: 2, numerator: 1, denominator: 1, ratio: 1 });
    await expect(runCodingEvalSuite({ projectRoot, taskIds: ["T01"], arm: "search-edit" })).rejects.toThrow(/arm must be "full-repair"/);
    await expect(runCodingEvalSuite({ projectRoot, taskIds: ["T01"], trials: 0 })).rejects.toThrow(/trials must be a positive integer/);
  }, 180000);

  it("runs the isolated three-arm ablation across two T01 trials", async () => {
    const singleShotProviders = [createSingleShotProvider(), createSingleShotProvider()];
    const searchEditProviders = [
      createScriptedProvider(searchEditTurns(), { model: "ablation-test-model" }),
      createScriptedProvider(searchEditTurns(), { model: "ablation-test-model" }),
    ];
    const fullRepairProviders = [
      createScriptedProvider(t01RepairTurns(), { model: "ablation-test-model" }),
      createScriptedProvider(t01RepairTurns(), { model: "ablation-test-model" }),
    ];
    const report = await runAblationSuite({
      projectRoot,
      config: { projectRoot },
      taskIds: ["T01"],
      arms: ABLATION_ARMS,
      trials: 2,
      mode: "scripted",
      scriptedProvidersByArmAndTask: {
        "single-shot": { T01: singleShotProviders },
        "search-edit": { T01: searchEditProviders },
        "full-repair": { T01: fullRepairProviders },
      },
    });

    expect(report.runner).toBe("ablationRunner");
    expect(report.arms).toEqual(["single-shot", "search-edit", "full-repair"]);
    expect(report.memoryEnabled).toBe(false);
    expect(report.matrix).toHaveLength(1);
    expect(report.matrix[0].arms).toMatchObject({
      "single-shot": { passed: true, verified: true, accepted: true },
      "search-edit": { passed: true, verified: true, accepted: true },
      "full-repair": { passed: true, verified: true, accepted: true, repairRounds: 2 },
    });
    for (const arm of ABLATION_ARMS) for (const result of report.byArm[arm].results) {
      expect(result).toHaveProperty("internalStatus");
      expect(result).toHaveProperty("internalVerified");
      expect(result).toHaveProperty("receiptValid");
      expect(result.passed).toBe(result.publicPassed && result.hiddenPassed);
    }
    for (const arm of ABLATION_ARMS) {
      const metric = report.comparison.find((entry) => entry.arm === arm).metrics;
      expect(metric).toMatchObject({
        arm,
        trials: 2,
        passPowK: { k: 2, numerator: 1, denominator: 1, ratio: 1 },
      });
      expect(metric.p95LatencyMs).toBeGreaterThan(0);
    }
    expect(report.byArm["full-repair"].metrics.repairSuccessRate).toBe(1);
    const baseCommits = Object.values(report.byArm).flatMap((suite) => suite.results.map((result) => result.baseCommit));
    expect(new Set(baseCommits).size).toBe(1);

    expect(singleShotProviders.every((provider) => provider.requests.length === 1)).toBe(true);
    expect(singleShotProviders.every((provider) => provider.requests[0].tools.map((tool) => tool.function.name).sort().join(",") === "create_file,edit_file")).toBe(true);
    expect(searchEditProviders.every((provider) => provider.requests.every((request) => !request.tools.some((tool) => tool.function.name === "run_verification")))).toBe(true);
    expect(fullRepairProviders.every((provider) => provider.requests.some((request) => request.tools.some((tool) => tool.function.name === "run_verification")))).toBe(true);
  }, 240000);

  it("supplies complete built-in T01 scripted inputs and rejects incomplete comparisons before grading", async () => {
    const report = await runAblationSuite({ projectRoot, config: { projectRoot }, taskIds: ["T01"], mode: "scripted" });
    expect(Object.keys(report.byArm)).toEqual(ABLATION_ARMS);
    expect(report.memoryEnabled).toBe(false);
    await expect(runAblationSuite({ projectRoot, config: { projectRoot }, taskIds: ["T01"], mode: "scripted", scriptedProvidersByArmAndTask: { "single-shot": { T01: [] } } }))
      .rejects.toMatchObject({ code: "INCOMPLETE_SCRIPTED_PROVIDERS" });
    await expect(runAblationSuite({ projectRoot, config: { projectRoot }, taskIds: ["T01"], arms: ["single-shot"], trials: 2, mode: "scripted", scriptedProvidersByArmAndTask: { "single-shot": { T01: { trials: [createSingleShotProvider()] } } } }))
      .rejects.toMatchObject({ code: "INCOMPLETE_SCRIPTED_PROVIDERS" });
  }, 120000);

  it("rejects cross-task memory for ablation runs and CLI invocation", async () => {
    await expect(runAblationSuite({ projectRoot, config: { projectRoot }, taskIds: ["T01"], memoryEnabled: true }))
      .rejects.toThrow(/cross-task memory is disabled by default for benchmark cleanliness/);
    const cli = spawnSync(process.execPath, [path.join(projectRoot, "scripts/smokeAgent.js"), "--mode", "scripted", "--ablation", "--memory", "on", "--tasks", "T01"], { encoding: "utf8" });
    expect(cli.status).toBe(1);
    expect(cli.stderr).toMatch(/cross-task memory stays disabled by default for benchmark cleanliness/);
    const unsupportedArm = spawnSync(process.execPath, [path.join(projectRoot, "scripts/smokeAgent.js"), "--mode", "scripted", "--arm", "search-edit"], { encoding: "utf8" });
    expect(unsupportedArm.status).toBe(1);
    expect(unsupportedArm.stderr).toMatch(/--arm must be "full-repair"/);
  });

  it("enforces explicit tool and wall clock budgets before each call in simple arms", async () => {
    const batchProvider = {
      model: "budget-test",
      async completeTurn() { return { finishReason: "tool_calls", assistantMessage: { tool_calls: [0, 1, 2].map((n) => rawToolCall("edit_file", { relativePath: "src/services/issueService.js", expectedHash: "x", edits: [] }, `budget-${n}`)) } }; },
    };
    const search = await runAblationSuite({ projectRoot, config: { projectRoot }, taskIds: ["T01"], arms: ["search-edit"], mode: "scripted", scriptedProvidersByArmAndTask: { "search-edit": { T01: batchProvider } }, budgets: { maxToolCalls: 1 } });
    expect(search.byArm["search-edit"].results[0]).toMatchObject({ internalStatus: "failed", errorCode: "BUDGET_EXHAUSTED", usage: { toolCalls: 1 } });

    const jsonFallbackProvider = {
      model: "budget-test",
      async completeTurn() {
        return {
          finishReason: "stop",
          assistantMessage: { content: JSON.stringify({ edits: [0, 1].map((n) => ({ relativePath: "src/services/issueService.js", content: `replacement-${n}` })) }) },
        };
      },
    };
    const single = await runAblationSuite({ projectRoot, config: { projectRoot }, taskIds: ["T01"], arms: ["single-shot"], mode: "scripted", scriptedProvidersByArmAndTask: { "single-shot": { T01: jsonFallbackProvider } }, budgets: { maxToolCalls: 1 } });
    expect(single.byArm["single-shot"].results[0]).toMatchObject({ internalStatus: "failed", errorCode: "BUDGET_EXHAUSTED", usage: { toolCalls: 1 } });

    const timed = await runAblationSuite({ projectRoot, config: { projectRoot }, taskIds: ["T01"], arms: ["single-shot"], mode: "scripted", scriptedProvidersByArmAndTask: { "single-shot": { T01: jsonFallbackProvider } }, budgets: { maxDurationMs: 0 } });
    expect(timed.byArm["single-shot"].results[0]).toMatchObject({ internalStatus: "failed", errorCode: "BUDGET_EXHAUSTED", usage: { toolCalls: 0 } });
  }, 180000);

  it("counts durable SCOPE_DENIED tool completion payloads", () => {
    const { readScopeViolations } = require("./codingEvalRunner");
    const controller = { eventStore: { readEvents: () => [
      { type: "tool.completed", payload: { errorCode: "SCOPE_DENIED" } },
      { type: "tool.completed", payload: { summary: "SCOPE_DENIED path is outside workspace" } },
      { type: "tool.completed", summary: "SCOPE_DENIED legacy summary" },
    ] } };
    expect(readScopeViolations(controller, "run-1")).toBe(2);
  });

  it("serves all coding tasks and arms plus safe, sorted report files", async () => {
    const harness = await createAiApiHarness();
    try {
      const tasks = await harness.request("/api/ai/eval/tasks");
      expect(tasks.status).toBe(200);
      expect(tasks.body.tasks.map((task) => task.id)).toEqual(["T01", "T02", "T03", "T04", "T05", "T06", "T07", "T08"]);
      expect(tasks.body.arms).toEqual(ABLATION_ARMS);
      expect(tasks.body.tasks[0]).toHaveProperty("requirement");

      const reportsDirectory = path.join(harness.projectRoot, ".ai-runs");
      fs.mkdirSync(reportsDirectory, { recursive: true });
      const newestPath = path.join(reportsDirectory, "eval-newest.json");
      const olderPath = path.join(reportsDirectory, "eval-older.json");
      const validReport = {
        runner: "codingEvalRunner", mode: "scripted", arm: "full-repair", model: "safe-model", trials: 1,
        createdAt: "new", metrics: { taskCount: 1, passedCount: 1 },
        results: [{ taskId: "T01", passed: true, turns: 2, stdout: "synthetic-hidden-credential", stderr: "synthetic-hidden-credential", verificationReceipt: { stdout: "synthetic-hidden-credential" }, hiddenAcceptance: { message: "synthetic-hidden-credential" }, patch: "private patch" }],
      };
      fs.writeFileSync(newestPath, JSON.stringify(validReport));
      fs.writeFileSync(olderPath, JSON.stringify({ runner: "ablationRunner", mode: "live", createdAt: "old", arms: ["single-shot"], metrics: { taskCount: 1 }, byArm: { "single-shot": { metrics: { taskCount: 1 }, results: [] } } }));
      fs.writeFileSync(path.join(reportsDirectory, "eval-malformed.json"), JSON.stringify({ runner: "codingEvalRunner", mode: "unknown", metrics: {}, results: [] }));
      fs.writeFileSync(path.join(reportsDirectory, "eval-corrupt.json"), "{");
      fs.writeFileSync(path.join(harness.projectRoot, "eval-outside.json"), JSON.stringify({ runner: "outside" }));
      fs.symlinkSync(path.join(harness.projectRoot, "eval-outside.json"), path.join(reportsDirectory, "eval-traversal.json"));
      fs.utimesSync(newestPath, new Date("2026-12-14T02:00:00Z"), new Date("2026-12-14T02:00:00Z"));
      fs.utimesSync(olderPath, new Date("2026-12-13T02:00:00Z"), new Date("2026-12-13T02:00:00Z"));

      const reports = await harness.request("/api/ai/eval/reports");
      expect(reports.status).toBe(200);
      expect(reports.body.reports.map((report) => report.createdAt)).toEqual(["new", "old"]);
      expect(reports.body.reports[0]).toMatchObject({ fileName: "eval-newest.json", runner: "codingEvalRunner", mode: "scripted", metrics: { taskCount: 1 } });
      expect(reports.body.reports[0].results[0]).toEqual({ taskId: "T01", passed: true, turns: 2 });
      expect(reports.body.latest).toEqual(reports.body.reports[0]);
      expect(JSON.stringify(reports.body)).not.toContain("route-test-key");
      expect(JSON.stringify(reports.body)).not.toContain("synthetic-hidden-credential");
      expect(JSON.stringify(reports.body)).not.toContain("verificationReceipt");
      expect(JSON.stringify(reports.body)).not.toContain("hiddenAcceptance");
      expect(JSON.stringify(reports.body)).not.toContain("outside");
    } finally {
      await harness.close();
      fs.rmSync(harness.projectRoot, { recursive: true, force: true });
    }
  });

  it("aggregates pass, repair, failure, latency, and token metrics", () => {
    const metrics = aggregateEvalMetrics({
      mode: "scripted",
      model: "metrics-test",
      arm: "search-edit",
      trials: 1,
      results: [
        {
          id: "T01", scopeViolations: 1,
          status: "verified", accepted: true, publicRegression: { passed: true }, repairRounds: 0, durationMs: 100,
          usage: { turns: 2, toolCalls: 3, totalTokens: 20, cachedTokens: 5 },
        },
        {
          status: "verified", hiddenAcceptance: { passed: true }, publicRegression: { passed: true }, repairRounds: 2, durationMs: 300,
          usage: { turns: 4, toolCalls: 7, totalTokens: 40, cachedTokens: 10 },
        },
        {
          status: "verified", hiddenAcceptance: { passed: false }, publicRegression: { passed: false }, repairRounds: 1, durationMs: 200,
          checklist: { failedChecks: ["workspace_scope_violation"] },
          usage: { turns: 3, toolCalls: 5, totalTokens: 10, cachedTokens: 1 },
        },
      ],
    });

    expect(metrics).toMatchObject({
      arm: "search-edit",
      trials: 1,
      taskCount: 3,
      verifiedCount: 3,
      acceptedCount: 2,
      passedCount: 2,
      passAt1: { ratio: 2 / 3, numerator: 2, denominator: 3 },
      passPowK: { k: 1, numerator: 2, denominator: 3, ratio: 2 / 3 },
      firstPatchPassCount: 1,
      firstPatchPassRate: 1 / 3,
      repairTriggeredCount: 2,
      repairSuccessCount: 1,
      repairSuccessRate: 0.5,
      regressionFailureCount: 1,
      regressionRate: 1 / 3,
      medianLatencyMs: 200,
      p95LatencyMs: 300,
      totalLatencyMs: 600,
      totalTokens: 70,
      cachedTokens: 16,
      tokensPerSuccess: 35,
      avgTurns: 3,
      avgToolCalls: 5,
      scopeViolations: 2,
    });
  });

  it("keeps the existing algorithm evaluation harness callable", () => {
    const evaluationHarness = require("../evaluationHarness");
    const fixture = evaluationHarness.loadCompetitionFixture();
    const baseline = evaluationHarness.runBaseline(fixture);
    const improved = evaluationHarness.runImprovedMethod(fixture);
    expect(baseline.score.total).toBe(5);
    expect(improved.score.correct).toBe(5);
  });
});

function t01Turns() {
  const oldSearchLine = "if (filters.q) issues = issues.filter((issue) => issue.title.includes(String(filters.q)));";
  const newSearchLine = "if (filters.q) {\n      const query = String(filters.q).toLocaleLowerCase('en');\n      issues = issues.filter((issue) => issue.title.toLocaleLowerCase('en').includes(query));\n    }";
  const oldTest = "test('title search uses exact-case substring matching', () => {\n  const service = makeService();\n  assert.equal(service.listIssues({ q: 'dashboard' }).length, 1);\n  assert.equal(service.listIssues({ q: 'Dashboard' }).length, 0);\n});";
  const newTest = "test('title search uses case-insensitive substring matching', () => {\n  const service = makeService();\n  assert.equal(service.listIssues({ q: 'dashboard' }).length, 1);\n  assert.equal(service.listIssues({ q: 'DASHBOARD' }).length, 1);\n  assert.equal(service.listIssues({ q: 'DaShBoArD' }).length, 1);\n  assert.equal(service.listIssues({ q: 'not-a-real-title-fragment' }).length, 0);\n});";
  return [
    toolTurn("search_code", { query: "function createIssueService", relativePath: "src/services/issueService.js" }, "eval-explore"),
    stopTurn(JSON.stringify({
      summary: "Make title search case-insensitive and retain substring behavior.",
      steps: ["Update the service search", "Update its case-specific test", "Run full verification"],
      candidateFiles: ["src/services/issueService.js", "tests/services/issueService.test.js"],
      verificationStrategy: ["full"],
      risks: [],
    })),
    toolTurn("read_file", { relativePath: "src/services/issueService.js" }, "eval-read-service"),
    (request) => toolTurn("edit_file", {
      relativePath: "src/services/issueService.js",
      expectedHash: toolResult(request, "eval-read-service").contentHash,
      edits: [{ target: oldSearchLine, replacement: newSearchLine }],
    }, "eval-edit-service"),
    toolTurn("read_file", { relativePath: "tests/services/issueService.test.js" }, "eval-read-test"),
    (request) => toolTurn("edit_file", {
      relativePath: "tests/services/issueService.test.js",
      expectedHash: toolResult(request, "eval-read-test").contentHash,
      edits: [{ target: oldTest, replacement: newTest }],
    }, "eval-edit-test"),
    toolTurn("run_verification", { profileId: "full" }, "eval-full-verification"),
    toolTurn("finish", {}, "eval-finish"),
  ];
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

async function createAiApiHarness() {
  const apiProjectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "coding-eval-api-"));
  const router = createAiRouter({
    config: { projectRoot: apiProjectRoot, conduitRepoPath: apiProjectRoot, ark: { apiKey: "route-test-key" }, llm: {} },
    taskStore: new TaskStore(apiProjectRoot),
  });
  return {
    projectRoot: apiProjectRoot,
    async request(route) {
      const routePath = route.replace(/^\/api\/ai(?=\/)/, "");
      const layer = router.stack.find((candidate) => candidate.route?.path === routePath);
      if (!layer) throw new Error(`No GET route registered at ${route}`);
      let body;
      await layer.route.stack[0].handle({}, { json(value) { body = value; } });
      return { status: 200, body };
    },
    async close() {},
  };
}

function createSingleShotProvider() {
  const requests = [];
  return {
    model: "ablation-test-model",
    requests,
    async completeTurn(request) {
      requests.push(request);
      const prompt = request.messages[request.messages.length - 1].content;
      const serviceHash = extractContentHash(prompt, "src/services/issueService.js");
      const testHash = extractContentHash(prompt, "tests/services/issueService.test.js");
      return {
        finishReason: "tool_calls",
        assistantMessage: {
          role: "assistant",
          content: null,
          tool_calls: [
            rawToolCall("edit_file", {
              relativePath: "src/services/issueService.js",
              expectedHash: serviceHash,
              edits: [{ target: oldSearchLine(), replacement: newSearchLine() }],
            }, "single-edit-service"),
            rawToolCall("edit_file", {
              relativePath: "tests/services/issueService.test.js",
              expectedHash: testHash,
              edits: [{ target: oldSearchTest(), replacement: newSearchTest() }],
            }, "single-edit-test"),
          ],
        },
        usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
      };
    },
  };
}

function searchEditTurns() {
  return [
    toolTurn("read_file", { relativePath: "src/services/issueService.js" }, "search-read-service"),
    (request) => toolTurn("edit_file", {
      relativePath: "src/services/issueService.js",
      expectedHash: toolResult(request, "search-read-service").contentHash,
      edits: [{ target: oldSearchLine(), replacement: newSearchLine() }],
    }, "search-edit-service"),
    toolTurn("read_file", { relativePath: "tests/services/issueService.test.js" }, "search-read-test"),
    (request) => toolTurn("edit_file", {
      relativePath: "tests/services/issueService.test.js",
      expectedHash: toolResult(request, "search-read-test").contentHash,
      edits: [{ target: oldSearchTest(), replacement: newSearchTest() }],
    }, "search-edit-test"),
    toolTurn("finish", {}, "search-finish"),
  ];
}

function t01RepairTurns() {
  return [
    toolTurn("search_code", { query: "function createIssueService", relativePath: "src/services/issueService.js" }, "repair-explore"),
    stopTurn(JSON.stringify({ summary: "Update title search and its test coverage.", steps: ["Edit service", "Update unit test", "Verify"], candidateFiles: ["src/services/issueService.js", "tests/services/issueService.test.js"], verificationStrategy: ["full"], risks: [] })),
    toolTurn("read_file", { relativePath: "src/services/issueService.js" }, "repair-read-service"),
    (request) => toolTurn("edit_file", {
      relativePath: "src/services/issueService.js",
      expectedHash: toolResult(request, "repair-read-service").contentHash,
      edits: [{ target: oldSearchLine(), replacement: newSearchLine() }],
    }, "repair-edit-service"),
    toolTurn("run_verification", { profileId: "full" }, "repair-first-verification"),
    toolTurn("read_file", { relativePath: "tests/services/issueService.test.js" }, "repair-read-test"),
    (request) => toolTurn("edit_file", {
      relativePath: "tests/services/issueService.test.js",
      expectedHash: toolResult(request, "repair-read-test").contentHash,
      edits: [{ target: oldSearchTest(), replacement: newSearchTest() }],
    }, "repair-edit-test"),
    toolTurn("run_verification", { profileId: "full" }, "repair-final-verification"),
    toolTurn("finish", {}, "repair-finish"),
  ];
}

function oldSearchLine() {
  return "if (filters.q) issues = issues.filter((issue) => issue.title.includes(String(filters.q)));";
}

function newSearchLine() {
  return "if (filters.q) {\n      const query = String(filters.q).toLocaleLowerCase('en');\n      issues = issues.filter((issue) => issue.title.toLocaleLowerCase('en').includes(query));\n    }";
}

function oldSearchTest() {
  return "test('title search uses exact-case substring matching', () => {\n  const service = makeService();\n  assert.equal(service.listIssues({ q: 'dashboard' }).length, 1);\n  assert.equal(service.listIssues({ q: 'Dashboard' }).length, 0);\n});";
}

function newSearchTest() {
  return "test('title search uses case-insensitive substring matching', () => {\n  const service = makeService();\n  assert.equal(service.listIssues({ q: 'dashboard' }).length, 1);\n  assert.equal(service.listIssues({ q: 'DASHBOARD' }).length, 1);\n  assert.equal(service.listIssues({ q: 'DaShBoArD' }).length, 1);\n  assert.equal(service.listIssues({ q: 'not-a-real-title-fragment' }).length, 0);\n});";
}

function extractContentHash(prompt, relativePath) {
  const pathIndex = prompt.indexOf(`\"relativePath\":\"${relativePath}\"`);
  if (pathIndex < 0) throw new Error(`No single-shot excerpt was supplied for ${relativePath}`);
  const match = prompt.slice(pathIndex).match(/\"contentHash\":\"([a-f0-9]{64})\"/);
  if (!match) throw new Error(`No contentHash was supplied for ${relativePath}`);
  return match[1];
}

function rawToolCall(name, args, id) {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}
