const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRunController } = require("../../runtime/runController");
const { createWorkspaceManager } = require("../workspace");
const { createScriptedProvider } = require("../model");
const { createCodingRunExecutor } = require("./codingRun");

const projectRoot = path.resolve(__dirname, "../../../../");
const originalSearchLine = "if (filters.q) issues = issues.filter((issue) => issue.title.includes(String(filters.q)));";
const caseInsensitiveSearchLine = "if (filters.q) issues = issues.filter((issue) => (filters.caseInsensitive ? issue.title.toLocaleLowerCase('en').includes(String(filters.q).toLocaleLowerCase('en')) : issue.title.includes(String(filters.q))));";
const trimmedSearchLine = "if (filters.q) issues = issues.filter((issue) => issue.title.includes(String(filters.q).trim()));";
const brokenSearchLine = "if (filters.q) issues = issues.filter(() => false);";
const temporaryRoots = new Set();

afterEach(() => {
  for (const directory of temporaryRoots) fs.rmSync(directory, { recursive: true, force: true });
  temporaryRoots.clear();
});

describe("bounded coding-verify-repair executor", () => {
  it("runs search, read, edit, verification, and finish in an isolated Patchboard workspace", async () => {
    const harness = createHarness(happyTurns(caseInsensitiveSearchLine), { requireDeliveryApproval: true });
    const initial = harness.controller.startRun({
      requirement: "Add optional case-insensitive issue title search via a caseInsensitive filter",
      requirePlanApproval: false,
      requireDeliveryApproval: true,
    });
    await waitForStatus(harness.controller, initial.id, "awaiting_delivery_approval");

    const pending = harness.controller.getRun(initial.id);
    expect(pending.status).toBe("awaiting_delivery_approval");
    expect(pending.verificationReceipt).toMatchObject({ passed: true, testsPassed: 35 });
    expect(pending.artifacts.map((artifact) => artifact.name).sort()).toEqual(["patch.diff", "plan.json", "verification.json"]);
    expect(harness.controller.eventStore.readArtifact(initial.id, "patch.diff")).toContain(caseInsensitiveSearchLine);
    expect(JSON.parse(harness.controller.eventStore.readArtifact(initial.id, "plan.json"))).toMatchObject({
      summary: expect.any(String), steps: expect.any(Array), candidateFiles: expect.any(Array),
    });
    expect(JSON.parse(harness.controller.eventStore.readArtifact(initial.id, "verification.json")).verificationReceipt.testsPassed).toBe(35);

    harness.controller.approveRun(initial.id, { gate: "delivery", expectedPatchHash: pending.pendingGate.patchHash });
    await harness.controller.waitForIdle(initial.id);
    expect(harness.controller.getRun(initial.id).status).toBe("verified");
    expect(harness.provider.requests.length).toBeGreaterThan(0);
    expect(harness.controller.eventStore.readEvents(initial.id).map((event) => event.type)).toContain("baseline.completed");
  });

  it("feeds a real failure summary into a repair edit and verifies the repaired workspace", async () => {
    const turns = [
      exploreSearchTurn(),
      planTurn("Repair a broken issue search implementation."),
      searchCodingTurn(),
      readCodingTurn(),
      (request) => editTurn(request, originalSearchLine, brokenSearchLine, "break-edit"),
      toolTurn("run_verification", { profileId: "full" }, "failed-verification"),
      (request) => {
        const failure = toolResult(request, "failed-verification");
        expect(failure.passed).toBe(false);
        expect(failure.failureSummary).toMatchObject({ profileId: "full", testsFailed: expect.any(Number) });
        expect(JSON.stringify(failure.failureSummary)).toContain("TESTS_FAILED");
        return editTurn(request, brokenSearchLine, caseInsensitiveSearchLine, "repair-edit", toolResult(request, "break-edit").newHash);
      },
      toolTurn("run_verification", { profileId: "full" }, "repaired-verification"),
      toolTurn("finish", {}, "repair-finish"),
    ];
    const harness = createHarness(turns);
    const run = harness.controller.startRun({ requirement: "Repair issue search behavior", requirePlanApproval: false, requireDeliveryApproval: false });
    await harness.controller.waitForIdle(run.id);

    const completed = harness.controller.getRun(run.id);
    expect(completed.status).toBe("verified");
    expect(completed.repairRounds).toBeGreaterThanOrEqual(1);
    expect(completed.verificationReceipt).toMatchObject({ passed: true, testsPassed: 35 });
    expect(harness.provider.requests.some((request) => request.messages.some((message) => message.role === "tool" && message.content.includes("failureSummary")))).toBe(true);
  });

  it("warns and stalls when identical invalid edits repeat without workspace progress", async () => {
    const invalidEdit = (_request, index) => toolTurn("edit_file", {
      relativePath: "src/services/issueService.js",
      expectedHash: "stale-hash",
      edits: [{ target: originalSearchLine, replacement: trimmedSearchLine }],
    }, `invalid-edit-${index}`);
    const harness = createHarness([
      exploreSearchTurn(),
      planTurn("Repeated invalid edits should stall."),
      invalidEdit,
      invalidEdit,
      invalidEdit,
      invalidEdit,
      invalidEdit,
    ]);
    const run = harness.controller.startRun({ requirement: "Exercise a bounded doom loop", requirePlanApproval: false, requireDeliveryApproval: false });
    await harness.controller.waitForIdle(run.id);

    const completed = harness.controller.getRun(run.id);
    expect(completed.status).toBe("stalled");
    expect(harness.controller.eventStore.readEvents(run.id).some((event) => event.type === "run.stalled")).toBe(true);
    expect(harness.provider.requests.some((request) => request.messages.some((message) => String(message.content || "").includes("loop_correction")))).toBe(true);
  });

  it("fails cleanly when the shared turn budget is exhausted", async () => {
    const harness = createHarness([exploreSearchTurn(), planTurn("The turn budget is intentionally tiny.")], { budgets: { maxTurns: 1 } });
    const run = harness.controller.startRun({ requirement: "Stop at the configured turn limit", requirePlanApproval: false, requireDeliveryApproval: false });
    await harness.controller.waitForIdle(run.id);

    expect(harness.controller.getRun(run.id)).toMatchObject({ status: "failed", error: { code: "BUDGET_EXHAUSTED" } });
  });

  it("rejects an unverified finish, then accepts finish after host verification", async () => {
    const harness = createHarness([
      exploreSearchTurn(),
      planTurn("The host will reject an unverified finish."),
      searchCodingTurn(),
      readCodingTurn(),
      (request) => editTurn(request, originalSearchLine, trimmedSearchLine, "pre-finish-edit"),
      toolTurn("finish", {}, "early-finish"),
      (request) => {
        const result = toolResult(request, "early-finish");
        expect(result).toMatchObject({ ok: false, errorCode: "PRE_COMPLETION_CHECKLIST_FAILED" });
        return toolTurn("run_verification", { profileId: "full" }, "finish-verification");
      },
      toolTurn("finish", {}, "accepted-finish"),
    ]);
    const run = harness.controller.startRun({ requirement: "Require host verification before finish", requirePlanApproval: false, requireDeliveryApproval: false });
    await harness.controller.waitForIdle(run.id);

    expect(harness.controller.getRun(run.id).status).toBe("verified");
    expect(harness.controller.getRun(run.id).verificationReceipt).toMatchObject({ passed: true, testsPassed: 35 });
  });

  it("allows a novel unmatched requirement to explore, edit, and verify", async () => {
    const harness = createHarness(happyTurns(trimmedSearchLine));
    const run = harness.controller.startRun({
      requirement: "Trim surrounding whitespace from Patchboard issue title search queries",
      skillHints: [],
      requirePlanApproval: false,
      requireDeliveryApproval: false,
    });
    await harness.controller.waitForIdle(run.id);

    expect(harness.controller.getRun(run.id).status).toBe("verified");
    expect(harness.controller.getRun(run.id).verificationReceipt).toMatchObject({ passed: true, testsPassed: 35 });
    const taskRequest = harness.provider.requests.find((request) => request.messages.some((message) => String(message.content || "").includes("skillHintsAdvisory")));
    expect(taskRequest).toBeDefined();
    expect(JSON.stringify(taskRequest.messages)).toContain("skillHintsAdvisory");
  });

  it("pauses for plan approval, resumes after approval, and cancels another pending run", async () => {
    const approvedHarness = createHarness(happyTurns(trimmedSearchLine));
    const approvalRun = approvedHarness.controller.startRun({
      requirement: "Trim whitespace from title search queries",
      requirePlanApproval: true,
      requireDeliveryApproval: false,
    });
    await waitForStatus(approvedHarness.controller, approvalRun.id, "awaiting_plan_approval");
    expect(approvedHarness.controller.getRun(approvalRun.id).plan.summary).toContain("Patchboard");
    approvedHarness.controller.approveRun(approvalRun.id, { gate: "plan", decision: "approve" });
    await approvedHarness.controller.waitForIdle(approvalRun.id);
    expect(approvedHarness.controller.getRun(approvalRun.id).status).toBe("verified");

    const cancelledHarness = createHarness([exploreSearchTurn(), planTurn("Wait for approval before coding.")]);
    const cancelRun = cancelledHarness.controller.startRun({
      requirement: "Cancel while waiting for plan approval",
      requirePlanApproval: true,
      requireDeliveryApproval: false,
    });
    await waitForStatus(cancelledHarness.controller, cancelRun.id, "awaiting_plan_approval");
    cancelledHarness.controller.cancelRun(cancelRun.id, { reason: "Test cancellation" });
    await cancelledHarness.controller.waitForIdle(cancelRun.id);
    expect(cancelledHarness.controller.getRun(cancelRun.id).status).toBe("cancelled");
    expect(cancelledHarness.controller.eventStore.readEvents(cancelRun.id).some((event) => event.type === "run.failed")).toBe(false);
  });
});

function createHarness(turns, options = {}) {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "coding-run-integration-"));
  temporaryRoots.add(temporaryRoot);
  const provider = createScriptedProvider(turns);
  const config = { projectRoot, targetRepoExplicit: false };
  const workspaceManager = createWorkspaceManager({
    projectRoot,
    workspacesRoot: path.join(temporaryRoot, "runtime-workspaces"),
  });
  const executeRun = createCodingRunExecutor({
    config,
    workspaceManager,
    modelClient: provider,
    budgets: options.budgets,
  });
  const controller = createRunController({
    projectRoot: temporaryRoot,
    runsDir: path.join(temporaryRoot, "runs"),
    executeRun,
  });
  return { controller, provider, temporaryRoot };
}

function happyTurns(replacement) {
  return [
    exploreSearchTurn(),
    planTurn("Patchboard issue title search can be extended safely.", ["src/services/issueService.js"]),
    searchCodingTurn(),
    readCodingTurn(),
    (request) => editTurn(request, originalSearchLine, replacement, "search-edit"),
    toolTurn("run_verification", { profileId: "full" }, "happy-verification"),
    toolTurn("finish", {}, "happy-finish"),
  ];
}

function exploreSearchTurn() {
  return toolTurn("search_code", { query: "function createIssueService", relativePath: "src/services" }, "explore-search");
}

function searchCodingTurn() {
  return toolTurn("search_code", { query: "issue.title.includes(String(filters.q))", relativePath: "src/services/issueService.js" }, "coding-search");
}

function readCodingTurn() {
  return toolTurn("read_file", { relativePath: "src/services/issueService.js" }, "coding-read");
}

function editTurn(request, target, replacement, id, expectedHash) {
  const readResult = toolResult(request, "coding-read");
  return toolTurn("edit_file", {
    relativePath: "src/services/issueService.js",
    expectedHash: expectedHash || readResult.contentHash,
    edits: [{ target, replacement }],
  }, id);
}

function planTurn(summary, candidateFiles = ["src/services/issueService.js"]) {
  return stopTurn(JSON.stringify({
    summary,
    steps: ["Inspect issue search behavior", "Make a focused service change", "Run full verification"],
    candidateFiles,
    verificationStrategy: ["full"],
    risks: [],
  }));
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
  if (!message) throw new Error(`Missing tool result ${id}`);
  return JSON.parse(message.content);
}

async function waitForStatus(controller, runId, status) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const current = controller.getRun(runId);
    if (current?.status === status) return current;
    if (current && ["failed", "stalled", "cancelled"].includes(current.status)) {
      throw new Error(`Run ended as ${current.status} while waiting for ${status}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Run did not reach ${status}`);
}
