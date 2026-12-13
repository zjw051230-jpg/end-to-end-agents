const path = require("node:path");
const { createScriptedProvider } = require("../../model");
const { runHiddenAcceptance } = require("./acceptanceRunner");
const { aggregateEvalMetrics } = require("./metrics");
const { runCodingEvalSuite } = require("./codingEvalRunner");

const projectRoot = path.resolve(__dirname, "../../../../..");
const baselineWorkspace = path.join(projectRoot, "fixtures/patchboard");
const acceptanceRoot = path.join(projectRoot, "fixtures/coding-eval/acceptance");

describe("coding agent evaluation harness", () => {
  it("fails all hidden suites against the unchanged Patchboard baseline", async () => {
    for (const id of ["T01", "T03", "T04"]) {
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

  it("aggregates pass, repair, failure, latency, and token metrics", () => {
    const metrics = aggregateEvalMetrics({
      mode: "scripted",
      model: "metrics-test",
      results: [
        {
          status: "verified", accepted: true, publicRegression: { passed: true }, repairRounds: 0, durationMs: 100,
          usage: { turns: 2, toolCalls: 3, totalTokens: 20, cachedTokens: 5 },
        },
        {
          status: "verified", hiddenAcceptance: { passed: true }, publicRegression: { passed: true }, repairRounds: 2, durationMs: 300,
          usage: { turns: 4, toolCalls: 7, totalTokens: 40, cachedTokens: 10 },
        },
        {
          status: "verified", hiddenAcceptance: { passed: false }, publicRegression: { passed: false }, repairRounds: 1, durationMs: 200,
          usage: { turns: 3, toolCalls: 5, totalTokens: 10, cachedTokens: 1 },
        },
      ],
    });

    expect(metrics).toMatchObject({
      taskCount: 3,
      verifiedCount: 3,
      acceptedCount: 2,
      passedCount: 2,
      passAt1: { ratio: 2 / 3, numerator: 2, denominator: 3 },
      firstPatchPassCount: 1,
      repairTriggeredCount: 2,
      repairSuccessCount: 1,
      regressionFailureCount: 1,
      medianLatencyMs: 200,
      totalLatencyMs: 600,
      totalTokens: 70,
      cachedTokens: 16,
      tokensPerSuccess: 35,
      avgTurns: 3,
      avgToolCalls: 5,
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
