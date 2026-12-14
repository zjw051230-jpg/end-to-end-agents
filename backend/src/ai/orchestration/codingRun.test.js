const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRunController } = require("../../runtime/runController");
const { createWorkspaceManager, resolveTarget, createWorkspacePolicy } = require("../workspace");
const { normalizePlan } = require("./codingRun");

describe("plan normalization", () => {
  it("formats structured plan entries and truncates summaries at readable boundaries", () => {
    const plan = normalizePlan({
      summary: `${"Readable words. ".repeat(150)}`,
      steps: [{ title: "Update", action: "change", detail: "service behavior", file: "src/a.js" }],
      candidateFiles: [{ path: "src/a.js", role: "implementation", why: "handles requests" }],
      risks: [{ risk: "Compatibility", mitigation: "keep defaults" }],
      assumptions: [{ text: "Existing API remains stable" }],
      outOfScope: [{ title: "UI redesign" }],
    });
    expect(plan.steps[0]).toBe("Update — service behavior [src/a.js]");
    expect(plan.candidateFiles[0]).toBe("src/a.js (implementation): handles requests");
    expect(plan.risks[0]).toBe("Compatibility（缓解：keep defaults）");
    expect(plan.assumptions).toEqual(["Existing API remains stable"]);
    expect(plan.outOfScope).toEqual(["UI redesign"]);
    for (const item of [...plan.steps, ...plan.candidateFiles, ...plan.risks, ...plan.assumptions, ...plan.outOfScope]) expect(item).not.toMatch(/^\s*\{/);
    expect(plan.summary.length).toBeLessThanOrEqual(1800);
    expect(plan.summary.endsWith("…")).toBe(true);
  });
});

describe("workspace instruction prompts", () => {
  it("includes root AGENTS.md guidance in Explore and Coding prompts", async () => {
    const harness = createHarness(happyTurns(caseInsensitiveSearchLine), { workspaceInstructions: "Keep API behavior stable. Prefer focused edits." });
    const run = harness.controller.startRun({ requirement: "Make title search case insensitive", requirePlanApproval: false, requireDeliveryApproval: false });
    await harness.controller.waitForIdle(run.id);
    const explore = harness.provider.requests[0].messages.map((message) => message.content || "").join("\n");
    const coding = harness.provider.requests[2].messages.map((message) => message.content || "").join("\n");
    expect(explore).toContain("Workspace Instructions (AGENTS.md):\nKeep API behavior stable. Prefer focused edits.");
    expect(coding).toContain("Workspace Instructions (AGENTS.md):\nKeep API behavior stable. Prefer focused edits.");
  });
});
const { resolveVerificationProfiles } = require("../verification/verificationProfiles");
const { computeWorkspacePatchState } = require("../tools/diffTool");
const { createScriptedProvider } = require("../model");
const { createCodingRunExecutor, buildPublicPatchView } = require("./codingRun");
const { createRunBudget } = require("./runBudget");
const { runBoundedAgentLoop } = require("./agentLoop");
const { previewRunDelivery, commitRunDelivery } = require("../delivery/runDeliveryGate");

const projectRoot = path.resolve(__dirname, "../../../../");
const originalSearchLine = "if (filters.q) issues = issues.filter((issue) => issue.title.includes(String(filters.q)));";
const caseInsensitiveSearchLine = "if (filters.q) issues = issues.filter((issue) => (filters.caseInsensitive ? issue.title.toLocaleLowerCase('en').includes(String(filters.q).toLocaleLowerCase('en')) : issue.title.includes(String(filters.q))));";
const trimmedSearchLine = "if (filters.q) issues = issues.filter((issue) => issue.title.includes(String(filters.q).trim()));";
const brokenSearchLine = "if (filters.q) issues = issues.filter(() => false);";
const temporaryRoots = new Set();

describe("run budget explore tool sub-budget", () => {
  it("does not execute provider tool calls on the final Explore turn", async () => {
    const executeToolCall = vi.fn();
    const result = await runBoundedAgentLoop({
      phase: "explore", modelClient: { completeTurn: async () => ({ assistantMessage: { role: "assistant", tool_calls: [{ id: "call-1", function: { name: "read_file", arguments: "{}" } }] } }) },
      toolRuntime: { getToolSchemas: () => [], executeToolCall }, budget: createRunBudget({ maxExploreTurns: 1 }),
    });
    expect(executeToolCall).not.toHaveBeenCalled();
    expect(result.errorCode).toBe("BUDGET_EXHAUSTED");
  });

  it("returns global exhaustion when the final Explore tool call also exhausts the global tool budget", async () => {
    let tick = 0;
    const budget = createRunBudget({ maxExploreTurns: 1, maxToolCalls: 1, maxExploreToolCalls: 1, nowImpl: () => tick++ });
    budget.recordToolCall("coding");
    const result = await runBoundedAgentLoop({
      phase: "explore", modelClient: { completeTurn: async () => ({ assistantMessage: { role: "assistant", tool_calls: [{ id: "call-1", function: { name: "read_file", arguments: "{}" } }] } }) },
      toolRuntime: { getToolSchemas: () => [], executeToolCall: vi.fn() }, budget,
    });
    expect(result.errorCode).toBe("BUDGET_EXHAUSTED");
  });
  it("tracks Explore calls, derives a safe default, and honors explicit limits", () => {
    const derived = createRunBudget({ maxToolCalls: 50 });
    expect(derived.limits.maxExploreToolCalls).toBe(16);
    derived.recordToolCall("explore");
    derived.recordToolCall("coding");
    expect(derived.snapshot()).toMatchObject({ toolCalls: 2, exploreToolCalls: 1 });

    expect(createRunBudget({ maxToolCalls: 0 }).limits.maxExploreToolCalls).toBe(0);
    expect(createRunBudget({ maxToolCalls: 5 }).limits.maxExploreToolCalls).toBe(2);
    expect(createRunBudget({ maxToolCalls: 50, maxExploreToolCalls: 23 }).limits.maxExploreToolCalls).toBe(23);
    expect(() => createRunBudget({ maxExploreToolCalls: -1 })).toThrow(/maxExploreToolCalls/);
    expect(() => createRunBudget({ maxExploreToolCalls: Infinity })).toThrow(/maxExploreToolCalls/);
  });

  it("uses a tool-free plan turn when the Explore tool allowance is zero", async () => {
    const harness = createHarness([
      planTurn("Plan from the supplied repository context."),
      readCodingTurn(),
      (request) => editTurn(request, originalSearchLine, trimmedSearchLine, "zero-explore-edit"),
      toolTurn("run_verification", { profileId: "full" }, "zero-explore-verification"),
      toolTurn("finish", {}, "zero-explore-finish"),
    ], { budgets: { maxToolCalls: 10, maxExploreToolCalls: 0 } });
    const run = harness.controller.startRun({ requirement: "Trim search input", requirePlanApproval: false, requireDeliveryApproval: false });
    await harness.controller.waitForIdle(run.id);
    expect(harness.controller.getRun(run.id).status).toBe("verified");
    expect(harness.provider.requests[0].tools).toBeUndefined();
  });

  it("admits one final tool-free Explore turn without exhausting its own turn budget", async () => {
    const harness = createHarness([
      planTurn("Plan from the supplied repository context."),
      readCodingTurn(),
      (request) => editTurn(request, originalSearchLine, trimmedSearchLine, "one-explore-edit"),
      toolTurn("run_verification", { profileId: "full" }, "one-explore-verification"),
      toolTurn("finish", {}, "one-explore-finish"),
    ], { budgets: { maxExploreTurns: 1, maxToolCalls: 10 } });
    const run = harness.controller.startRun({ requirement: "Trim search input", requirePlanApproval: false, requireDeliveryApproval: false });
    await harness.controller.waitForIdle(run.id);
    expect(harness.controller.getRun(run.id).status).toBe("verified");
    expect(harness.provider.requests[0].tools).toBeUndefined();
  });

  it("enforces global tool exhaustion even when the explicit Explore allowance is larger", async () => {
    const harness = createHarness([
      multiReadExploreTurn(),
      planTurn("Use the available exploration evidence."),
    ], { budgets: { maxToolCalls: 1, maxExploreToolCalls: 5 } });
    const run = harness.controller.startRun({ requirement: "Inspect service files", requirePlanApproval: false, requireDeliveryApproval: false });
    await harness.controller.waitForIdle(run.id);
    expect(harness.controller.getRun(run.id)).toMatchObject({ status: "failed", error: { code: "BUDGET_EXHAUSTED" } });
    expect(harness.controller.getRun(run.id).error.code).not.toBe("EXPLORE_TOOL_BUDGET_REACHED");
    expect(harness.controller.getRun(run.id).error.code).not.toBe("SCOPE_DENIED");
  });
});

afterEach(() => {
  for (const directory of temporaryRoots) fs.rmSync(directory, { recursive: true, force: true });
  temporaryRoots.clear();
});

describe("bounded coding-verify-repair executor", () => {
  it("continues a verified Patchboard run in its original workspace and requires fresh delivery approval", async () => {
    const harness = createHarness([
      ...happyTurns(caseInsensitiveSearchLine),
      readCodingTurn(),
      (request) => editTurn(request, caseInsensitiveSearchLine, trimmedSearchLine, "followup-edit"),
      toolTurn("run_verification", { profileId: "full" }, "followup-verification"),
      toolTurn("finish", {}, "followup-finish"),
      toolTurn("run_verification", { profileId: "full" }, "second-followup-verification"),
      toolTurn("finish", {}, "second-followup-finish"),
    ]);
    const initial = harness.controller.startRun({
      requirement: "Add optional case-insensitive issue title search via a caseInsensitive filter",
      requirePlanApproval: false,
      requireDeliveryApproval: true,
    });
    await waitForStatus(harness.controller, initial.id, "awaiting_delivery_approval");
    const before = harness.controller.getRun(initial.id);
    const oldHash = before.pendingGate.patchHash;
    const workspacePath = before.workspace.workspacePath;
    const baseCommit = before.workspace.baseCommit;
    const previousPatch = harness.controller.eventStore.readArtifact(initial.id, "patch.diff");

    const continued = harness.controller.continueRun(initial.id, { instruction: "Trim surrounding whitespace from the case-insensitive query." });
    expect(continued.approvals).not.toHaveProperty("delivery");
    await waitForStatus(harness.controller, initial.id, "awaiting_delivery_approval");
    const after = harness.controller.getRun(initial.id);
    expect(after.workspace).toMatchObject({ workspacePath, baseCommit });
    expect(after.pendingGate.patchHash).not.toBe(oldHash);
    expect(after.approvals).not.toHaveProperty("delivery");
    expect(after.patchSummary.patchHash).not.toBe(oldHash);
    expect(harness.controller.eventStore.readArtifact(initial.id, "patch.diff")).not.toBe(previousPatch);
    expect(harness.controller.eventStore.readArtifact(initial.id, "patch.diff")).toContain("String(filters.q).trim()");
    const followupPrompt = harness.provider.requests.at(-4).messages.map((message) => message.content || "").join("\n");
    expect(followupPrompt).toContain("Original requirement:");
    expect(followupPrompt).toContain("New user follow-up instruction:");
    expect(harness.controller.getRun(initial.id).messages.some((message) => message.role === "assistant" && message.seq > before.lastSeq)).toBe(true);

    expect(() => harness.controller.approveRun(initial.id, { gate: "delivery", expectedPatchHash: oldHash }))
      .toThrow(expect.objectContaining({ code: "STALE_PATCH_HASH" }));
    harness.controller.approveRun(initial.id, { gate: "delivery", expectedPatchHash: after.pendingGate.patchHash });
    await harness.controller.waitForIdle(initial.id);
    expect(harness.controller.getRun(initial.id).status).toBe("verified");
    expect(harness.provider.requests.at(-4).messages.map((message) => message.content || "").join("\n")).toContain("New user follow-up instruction:");

    const secondInstruction = "Use the earlier review decision and keep the same behavior.";
    harness.controller.continueRun(initial.id, { instruction: secondInstruction });
    await waitForStatus(harness.controller, initial.id, "awaiting_delivery_approval");
    const secondPrompt = harness.provider.requests.at(-2).messages.map((message) => message.content || "").join("\n");
    const history = secondPrompt.split("Prior conversation turns (oldest first):")[1] || "";
    expect(history).toContain("user: Trim surrounding whitespace from the case-insensitive query.");
    expect(history).toContain("assistant: Host verification passed.");
    expect(secondPrompt.split(secondInstruction).length - 1).toBe(1);
    harness.controller.approveRun(initial.id, { gate: "delivery", expectedPatchHash: harness.controller.getRun(initial.id).pendingGate.patchHash });
    await harness.controller.waitForIdle(initial.id);
  });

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
    const editCompletion = harness.controller.eventStore.readEvents(initial.id).find((event) => event.type === "tool.completed" && event.payload.tool === "edit_file");
    expect(editCompletion.payload.relativePath).toBe("src/services/issueService.js");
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

  it("hands explored file hashes and excerpts to coding for a direct first-turn edit", async () => {
    let codingTurnOne;
    let exploredEvidence;
    const harness = createHarness([
      toolTurn("read_file", { relativePath: "src/services/issueService.js" }, "handoff-explore-read"),
      planTurn("Use the inspected issue service and its current hash.", ["src/services/issueService.js"]),
      (request) => {
        codingTurnOne = request;
        const userMessage = request.messages.find((message) => message.role === "user");
        expect(userMessage.content).toContain("Do NOT re-read unchanged files already provided in full");
        exploredEvidence = parseExploredEvidenceDigest(userMessage.content);
        const issueService = exploredEvidence.files.find((file) => file.relativePath === "src/services/issueService.js");
        expect(issueService).toMatchObject({ contentHash: expect.any(String), excerpt: expect.any(String) });
        expect(issueService.excerpt).toContain("if (filters.q)");
        return toolTurn("edit_file", {
          relativePath: issueService.relativePath,
          expectedHash: issueService.contentHash,
          edits: [{ target: originalSearchLine, replacement: trimmedSearchLine }],
        }, "handoff-direct-edit");
      },
      toolTurn("run_verification", { profileId: "full" }, "handoff-verification"),
      toolTurn("finish", {}, "handoff-finish"),
    ]);
    const run = harness.controller.startRun({
      requirement: "Trim surrounding whitespace from Patchboard issue title search queries",
      requirePlanApproval: false,
      requireDeliveryApproval: false,
    });
    await harness.controller.waitForIdle(run.id);

    const completed = harness.controller.getRun(run.id);
    expect(completed.status).toBe("verified");
    expect(exploredEvidence.files.find((file) => file.relativePath === "src/services/issueService.js").contentHash).toEqual(expect.any(String));
    expect(codingTurnOne.messages.filter((message) => message.role === "tool")).toHaveLength(0);
    const codingTools = completed.timeline.filter((entry) => entry.kind === "tool" && entry.phase === "coding").map((entry) => entry.tool);
    expect(codingTools[0]).toBe("edit_file");
    expect(codingTools).not.toContain("read_file");
    expect(completed.usage.byPhase.explore.turns).toBeGreaterThanOrEqual(1);
    expect(completed.usage.byPhase.coding.turns).toBeGreaterThanOrEqual(1);
    expect(completed.spans.length).toBeGreaterThan(0);
  });

  it("caps parallel Explore reads, preserves every tool-call pairing, and hands off to Coding", async () => {
    const harness = createHarness([
      multiReadExploreTurn(),
      planTurn("The focused reads reached the Explore limit.", ["src/services/issueService.js"]),
      readCodingTurn(),
      (request) => editTurn(request, originalSearchLine, trimmedSearchLine, "sub-budget-edit"),
      toolTurn("run_verification", { profileId: "full" }, "sub-budget-verification"),
      toolTurn("finish", {}, "sub-budget-finish"),
    ]);
    const run = harness.controller.startRun({
      requirement: "Trim surrounding whitespace from Patchboard issue title search queries",
      budgets: { maxToolCalls: 8, maxExploreToolCalls: 2 },
      requirePlanApproval: false,
      requireDeliveryApproval: false,
    });
    await harness.controller.waitForIdle(run.id);

    const completed = harness.controller.getRun(run.id);
    expect(completed.status).toBe("verified");
    const afterExplore = harness.provider.requests[1];
    expect(afterExplore.tools).toBeUndefined();
    expect(afterExplore.messages.filter((message) => message.role === "tool")).toHaveLength(4);
    for (const id of ["parallel-read-1", "parallel-read-2", "parallel-read-3", "parallel-read-4"]) {
      expect(afterExplore.messages.filter((message) => message.role === "tool" && message.tool_call_id === id)).toHaveLength(1);
    }
    expect(toolResult(afterExplore, "parallel-read-3")).toMatchObject({ ok: false, errorCode: "EXPLORE_TOOL_BUDGET_REACHED" });
    expect(toolResult(afterExplore, "parallel-read-4")).toMatchObject({ ok: false, errorCode: "EXPLORE_TOOL_BUDGET_REACHED" });
    const exploreEvents = harness.controller.eventStore.readEvents(run.id)
      .filter((event) => event.type === "tool.completed" && event.payload.phase === "explore")
      .map((event) => event.payload);
    expect(exploreEvents).toHaveLength(4);
    expect(exploreEvents.filter((entry) => entry.status === "skipped")).toHaveLength(2);
    const finalBudget = JSON.parse(harness.controller.eventStore.readArtifact(run.id, "verification.json")).budget;
    expect(finalBudget).toMatchObject({ toolCalls: 6, exploreToolCalls: 2 });
  });

  it("omits explored evidence whose workspace file changed before coding", async () => {
    let harness;
    let run;
    const turns = [
      toolTurn("read_file", { relativePath: "src/services/issueService.js" }, "stale-evidence-read"),
      () => {
        const workspacePath = harness.controller.getRun(run.id).workspace.workspacePath;
        const filePath = path.join(workspacePath, "src/services/issueService.js");
        fs.appendFileSync(filePath, "\n// changed after exploration\n");
        return planTurn("The inspected file changed before coding.");
      },
      (request) => {
        const userMessage = request.messages.find((message) => message.role === "user");
        const evidence = parseExploredEvidenceDigest(userMessage.content);
        expect(evidence.files.some((file) => file.relativePath === "src/services/issueService.js")).toBe(false);
        return toolTurn("run_verification", { profileId: "full" }, "stale-evidence-verification");
      },
      toolTurn("finish", {}, "stale-evidence-finish"),
    ];
    harness = createHarness(turns);
    run = harness.controller.startRun({ requirement: "Verify stale exploration evidence is omitted", requirePlanApproval: false, requireDeliveryApproval: false });
    await harness.controller.waitForIdle(run.id);
    expect(harness.controller.getRun(run.id).status).toBe("verified");
  });

  it("keeps canonical verification receipts durable when tool observations are truncated and supports on-demand delivery approval", async () => {
    const harness = createHarness(happyTurns(trimmedSearchLine), { maxOutputChars: 48 });
    try {
      const initial = harness.controller.startRun({
        requirement: "Trim whitespace from title search queries",
        requirePlanApproval: false,
        requireDeliveryApproval: false,
      });
      await harness.controller.waitForIdle(initial.id);
      const verified = harness.controller.getRun(initial.id);
      expect(verified.status).toBe("verified");
      expect(verified.latestVerificationReceipt).toMatchObject({ receiptId: expect.any(String), patchHash: verified.patchSummary.patchHash, passed: true });

      const observationRequest = harness.provider.requests.find((request) => request.messages.some((message) => message.role === "tool" && message.tool_call_id === "happy-verification"));
      expect(toolResult(observationRequest, "happy-verification")).toMatchObject({ outputTruncated: true });
      const verificationEvent = harness.controller.eventStore.readEvents(initial.id).findLast((event) => event.type === "verification.completed");
      expect(verificationEvent.payload.receipt).toMatchObject({
        receiptId: verified.latestVerificationReceipt.receiptId,
        patchHash: verified.patchSummary.patchHash,
      });
      expect(verificationEvent.payload.receipt.outputTruncated).toBe(false);

      harness.controller.approveRun(initial.id, { gate: "delivery", decision: "approve", expectedPatchHash: verified.patchSummary.patchHash });
      const approved = harness.controller.getRun(initial.id);
      const policy = createWorkspacePolicy({ workspaceRoot: approved.workspace.workspacePath });
      expect(previewRunDelivery({ run: approved, policy })).toMatchObject({ canCommit: true, status: "delivery_ready" });
      const committed = commitRunDelivery({ run: approved, runController: harness.controller, policy });
      expect(committed.task.status).toBe("committed");
      expect(committed.delivery.commitHash).toMatch(/^[a-f0-9]{40}$/);
    } finally {
      // afterEach removes the harness workspace and run store.
    }
  });

  it("cancels an active verification child without blocking the event loop", async () => {
    const startedPath = path.join(os.tmpdir(), `verification-child-started-${process.pid}-${Date.now()}`);
    const terminatedPath = path.join(os.tmpdir(), `verification-child-terminated-${process.pid}-${Date.now()}`);
    const slowProfile = {
      id: "full",
      command: process.execPath,
      args: ["-e", [
        "const fs = require('node:fs');",
        `fs.writeFileSync(${JSON.stringify(startedPath)}, String(process.pid));`,
        `process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(terminatedPath)}, 'terminated'); process.exit(0); });`,
        "setInterval(() => {}, 1000);",
      ].join(" ")],
      timeoutMs: 30000,
      maxOutputBytes: 1024,
    };
    const profiles = resolveVerificationProfiles("custom", [slowProfile]);
    const harness = createHarness([], { profiles });
    try {
      const run = harness.controller.startRun({ requirement: "Cancel during baseline verification", requirePlanApproval: false });
      await waitForFile(startedPath);
      const childPid = Number(fs.readFileSync(startedPath, "utf8"));
      harness.controller.cancelRun(run.id, { reason: "Stop slow verification" });
      const heartbeat = await Promise.race([
        new Promise((resolve) => setImmediate(() => resolve(true))),
        new Promise((resolve) => setTimeout(() => resolve(false), 1000)),
      ]);
      await harness.controller.waitForIdle(run.id);

      expect(heartbeat).toBe(true);
      expect(harness.controller.getRun(run.id).status).toBe("cancelled");
      expect(fs.readFileSync(terminatedPath, "utf8")).toBe("terminated");
      expect(() => process.kill(childPid, 0)).toThrow();
      expect(harness.controller.eventStore.readEvents(run.id).map((event) => event.type)).not.toContain("baseline.completed");
      expect(harness.controller.eventStore.readEvents(run.id).map((event) => event.type)).not.toContain("verification.completed");
    } finally {
      fs.rmSync(startedPath, { force: true });
      fs.rmSync(terminatedPath, { force: true });
      // afterEach removes the harness workspace and run store.
    }
  });

  it("filters forbidden files from public patch artifacts while retaining the internal patch hash", async () => {
    const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "public-patch-filter-"));
    temporaryRoots.add(temporaryRoot);
    const manager = createWorkspaceManager({ projectRoot, workspacesRoot: path.join(temporaryRoot, "workspaces") });
    const workspace = await manager.prepareWorkspace({
      runId: "public-patch-filter",
      target: resolveTarget({ projectRoot, env: {} }),
    });
    try {
      fs.mkdirSync(path.join(workspace.workspacePath, "private"));
      fs.writeFileSync(path.join(workspace.workspacePath, "private", "hidden.txt"), "private patch content\n");
      fs.writeFileSync(path.join(workspace.workspacePath, "README.md"), "visible patch content\n");
      const policy = createWorkspacePolicy({
        workspaceRoot: workspace.workspacePath,
        forbiddenSegments: [".git", "node_modules", ".env", ".env.local", "key", "private"],
      });
      const patchState = computeWorkspacePatchState({ workspaceRoot: workspace.workspacePath, baseCommit: workspace.baseCommit });
      const view = buildPublicPatchView({ workspaceRoot: workspace.workspacePath, baseCommit: workspace.baseCommit, policy, patchState });
      expect(patchState.changedFiles).toContain("private/hidden.txt");
      expect(view.changedFiles).not.toContain("private/hidden.txt");
      expect(view.patchText).toContain("visible patch content");
      expect(view.patchText).not.toContain("private patch content");
      expect(view.patchText).not.toContain("private/hidden.txt");
      expect(view.patchHash).toBe(patchState.patchHash);
    } finally {
      fs.rmSync(temporaryRoot, { recursive: true, force: true });
      temporaryRoots.delete(temporaryRoot);
    }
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

  it("revalidates explored evidence after plan approval", async () => {
    const harness = createHarness(happyTurns(trimmedSearchLine));
    const run = harness.controller.startRun({ requirement: "Trim whitespace from title search queries", requirePlanApproval: true, requireDeliveryApproval: false });
    await waitForStatus(harness.controller, run.id, "awaiting_plan_approval");
    const workspaceParent = path.join(harness.temporaryRoot, "runtime-workspaces");
    const workspaceName = fs.readdirSync(workspaceParent).find((name) => fs.existsSync(path.join(workspaceParent, name, "src/services/issueService.js")));
    const sourcePath = path.join(workspaceParent, workspaceName, "src/services/issueService.js");
    const changed = fs.readFileSync(sourcePath, "utf8").replace(originalSearchLine, `${originalSearchLine}\n  // changed while plan approval was pending`);
    fs.writeFileSync(sourcePath, changed);
    harness.controller.approveRun(run.id, { gate: "plan", decision: "approve" });
    await harness.controller.waitForIdle(run.id);
    const firstCoding = harness.provider.requests[2].messages.map((message) => message.content || "").join("\n");
    expect(firstCoding).not.toContain("Explored Evidence Digest:\n- src/services/issueService.js");
  });
});

function createHarness(turns, options = {}) {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "coding-run-integration-"));
  temporaryRoots.add(temporaryRoot);
  const provider = createScriptedProvider(turns);
  const config = { projectRoot, targetRepoExplicit: false };
  const baseWorkspaceManager = createWorkspaceManager({
    projectRoot,
    workspacesRoot: path.join(temporaryRoot, "runtime-workspaces"),
  });
  const workspaceManager = options.workspaceInstructions ? {
    ...baseWorkspaceManager,
    async prepareWorkspace(args) {
      const workspace = await baseWorkspaceManager.prepareWorkspace(args);
      fs.writeFileSync(path.join(workspace.workspacePath, "AGENTS.md"), options.workspaceInstructions);
      return workspace;
    },
  } : baseWorkspaceManager;
  const executeRun = createCodingRunExecutor({
    config,
    workspaceManager,
    modelClient: provider,
    profiles: options.profiles,
    budgets: options.budgets,
    maxToolOutputChars: options.maxOutputChars,
  });
  const controller = createRunController({
    projectRoot: temporaryRoot,
    runsDir: path.join(temporaryRoot, "runs"),
    verifyWorkspace: baseWorkspaceManager.verifyWorkspaceOwnership,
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

function multiReadExploreTurn() {
  const toolCalls = [1, 2, 3, 4].map((index) => ({
    id: `parallel-read-${index}`,
    type: "function",
    function: { name: "read_file", arguments: JSON.stringify({ relativePath: "src/services/issueService.js" }) },
  }));
  return { finishReason: "tool_calls", assistantMessage: { role: "assistant", content: null, tool_calls: toolCalls } };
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

function parseExploredEvidenceDigest(content) {
  const marker = "Explored Evidence Digest:\n";
  const markerIndex = content.indexOf(marker);
  if (markerIndex < 0) throw new Error("Missing explored evidence digest");
  const start = markerIndex + marker.length;
  const end = content.indexOf("\n\nRegistered verification profiles:", start);
  if (end < 0) throw new Error("Missing end of explored evidence digest");
  return JSON.parse(content.slice(start, end));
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

async function waitForFile(filePath) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`File was not created: ${filePath}`);
}
