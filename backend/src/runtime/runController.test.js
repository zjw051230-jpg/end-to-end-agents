const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { TaskStore } = require("./taskStore");
const { createEventStore } = require("./eventStore");
const { createRunStore } = require("./runStore");
const { createRunController } = require("./runController");
const { reduceRunEvents } = require("./runReducer");
const { createAiRouter } = require("../routes/aiRoutes");
const { resolveTarget } = require("../ai/workspace/targetResolver");
const { resolveVerificationProfiles } = require("../ai/verification/verificationProfiles");
const { runBoundedAgentLoop } = require("../ai/orchestration/agentLoop");
const { createRunBudget } = require("../ai/orchestration/runBudget");
const { createWorkspaceManager } = require("../ai/workspace/workspaceManager");

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function createHarness({ executeRun, agentMode = "legacy", verifyWorkspace } = {}) {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "durable-run-controller-"));
  const runsDir = path.join(projectRoot, ".ai-runs");
  const eventStore = createEventStore({ runsDir });
  const runStore = createRunStore({ runsDir, eventStore });
  const runController = createRunController({ projectRoot, runsDir, eventStore, runStore, executeRun, verifyWorkspace });
  const taskStore = new TaskStore(projectRoot);
  const router = createAiRouter({
    config: {
      projectRoot,
      conduitRepoPath: path.join(projectRoot, "missing-target"),
      targetRepoPath: path.join(projectRoot, "missing-target"),
      agentMode,
      ark: { baseUrl: "", model: "", apiKey: "" },
    },
    taskStore,
    runController,
  });
  return { projectRoot, runsDir, eventStore, runStore, runController, router };
}

function invokeRoute(router, method, url, { body = {}, headers = {}, query = {} } = {}) {
  const routeAndParams = findRoute(router, method.toLowerCase(), url);
  if (!routeAndParams) throw new Error("No route found for " + method + " " + url);
  const request = new EventEmitter();
  request.method = method.toUpperCase();
  request.url = url;
  request.path = url.split("?")[0];
  request.params = routeAndParams.params;
  request.body = body;
  request.headers = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  request.query = query;
  request.get = (name) => request.headers[String(name).toLowerCase()];

  const response = new EventEmitter();
  response.statusCode = 200;
  response.headers = {};
  response.chunks = [];
  response.writableEnded = false;
  response.status = function status(code) {
    response.statusCode = code;
    return response;
  };
  response.json = function json(value) {
    response.body = value;
    response.writableEnded = true;
    return response;
  };
  response.set = function set(name, value) {
    if (typeof name === "object") Object.assign(response.headers, name);
    else response.headers[name.toLowerCase()] = value;
    return response;
  };
  response.setHeader = function setHeader(name, value) {
    response.headers[name.toLowerCase()] = value;
    return response;
  };
  response.write = function write(value) {
    response.chunks.push(String(value));
    return true;
  };
  response.end = function end(value) {
    if (value !== undefined) response.chunks.push(String(value));
    response.writableEnded = true;
    return response;
  };

  const handler = routeAndParams.route.stack[0].handle;
  handler(request, response, (error) => {
    if (error) response.status(error.statusCode || 500).json({ error: error.message, code: error.code });
  });
  return { request, response };
}

function findRoute(router, method, url) {
  const cleanUrl = url.split("?")[0];
  for (const layer of router.stack) {
    if (!layer.route?.methods?.[method]) continue;
    const routePath = layer.route.path;
    const names = [];
    const expression = routePath.split("/").map((segment) => {
      if (segment.startsWith(":")) {
        names.push(segment.slice(1));
        return "([^/]+)";
      }
      return segment;
    }).join("/");
    const match = cleanUrl.match(new RegExp("^" + expression + "$"));
    if (!match) continue;
    const params = {};
    names.forEach((name, index) => { params[name] = decodeURIComponent(match[index + 1]); });
    return { route: layer.route, params };
  }
  return null;
}

function cleanup(harness) {
  fs.rmSync(harness.projectRoot, { recursive: true, force: true });
}

function waitForEvent(eventStore, runId, type) {
  if (eventStore.readEvents(runId).some((event) => event.type === type)) return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = eventStore.subscribe(runId, (event) => {
      if (event.type !== type) return;
      unsubscribe();
      resolve();
    });
  });
}

describe("durable run runtime", () => {
  it("retains the starting durable sequence on tool timeline entries", () => {
    const run = reduceRunEvents([
      { seq: 1, runId: "seq-run", type: "run.created", timestamp: "2026-01-01T00:00:00.000Z", payload: {} },
      { seq: 17, runId: "seq-run", type: "tool.started", timestamp: "2026-01-01T00:00:01.000Z", payload: { tool: "read_file", toolCallId: "seq-call" } },
      { seq: 18, runId: "seq-run", type: "tool.completed", timestamp: "2026-01-01T00:00:01.000Z", payload: { tool: "read_file", toolCallId: "seq-call" } },
    ]);
    expect(run.timeline.find((entry) => entry.kind === "tool")).toMatchObject({ seq: 17, status: "completed" });
  });

  it("emits structured error codes on durable tool.completed events", async () => {
    const runTool = async (result, id) => {
      const events = [];
      const turn = { finishReason: "tool_calls", assistantMessage: { role: "assistant", tool_calls: [{ id, type: "function", function: { name: "read_file", arguments: "{}" } }] } };
      let callCount = 0;
      await runBoundedAgentLoop({
        phase: "explore", messages: [], modelClient: { completeTurn: async () => ++callCount === 1 ? turn : { finishReason: "stop", assistantMessage: { role: "assistant", content: "done" } } },
        toolRuntime: { getToolSchemas: () => [], executeToolCall: () => result },
        budget: createRunBudget(), emit: (type, payload) => events.push({ type, payload }),
      });
      return events.find((event) => event.type === "tool.completed").payload.errorCode;
    };
    expect(await runTool({ ok: false, errorCode: "SCOPE_DENIED", message: "denied" }, "denied")).toBe("SCOPE_DENIED");
    expect(await runTool({ ok: true }, "allowed")).toBeNull();
  });
  test("reconstructs cache, phase, compaction, and span telemetry from events", async () => {
    const harness = createHarness({
      executeRun: async (context) => {
        context.emit("model.completed", {
          phase: "explore",
          promptTokens: 100,
          completionTokens: 20,
          totalTokens: 120,
          cachedTokens: 25,
          latencyMs: 10,
          compactedObservations: 2,
          compactionSavedChars: 300,
        });
        context.emit("tool.started", { phase: "explore", tool: "read_file", toolCallId: "trace-read" });
        context.emit("tool.completed", { phase: "explore", tool: "read_file", toolCallId: "trace-read", durationMs: 17 });
        context.emit("model.completed", {
          phase: "coding",
          usage: { promptTokens: 200, completionTokens: 40, totalTokens: 240, cachedTokens: 50 },
          latencyMs: 30,
          compactedObservations: 1,
          compactionSavedChars: 40,
        });
        context.emit("run.verified", { verificationReceipt: { status: "passed" } });
      },
    });
    try {
      const run = harness.runController.startRun({ requirement: "Rebuild telemetry from persisted events" });
      await harness.runController.waitForIdle(run.id);
      const events = harness.eventStore.readEvents(run.id);
      const reduced = reduceRunEvents(events);
      const replayed = harness.runController.runStore.replayFromEvents(run.id);

      expect(reduced).toEqual(replayed);
      expect(reduced.usage).toMatchObject({
        cacheHitPct: 25,
        compactedObservations: 3,
        compactionSavedChars: 340,
        compactionEvents: 2,
        byPhase: {
          explore: { turns: 1, promptTokens: 100, completionTokens: 20, totalTokens: 120, cachedTokens: 25, latencyMs: 10 },
          coding: { turns: 1, promptTokens: 200, completionTokens: 40, totalTokens: 240, cachedTokens: 50, latencyMs: 30 },
        },
      });
      expect(reduced.timeline.find((entry) => entry.identity === "trace-read")).toMatchObject({
        phase: "explore",
        startedAt: expect.any(String),
        completedAt: expect.any(String),
        durationMs: 17,
      });
      expect(reduced.spans).toHaveLength(2);
      expect(reduced.spans).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "model", phase: "explore", latencyMs: 10, totalTokens: 120, cachedTokens: 25, seq: expect.any(Number), timestamp: expect.any(String) }),
        expect.objectContaining({ kind: "model", phase: "coding", latencyMs: 30, totalTokens: 240, cachedTokens: 50, seq: expect.any(Number), timestamp: expect.any(String) }),
      ]));
    } finally {
      cleanup(harness);
    }
  });

  test("accepts an autonomous task immediately and keeps task reads responsive", async () => {
    const entered = deferred();
    const release = deferred();
    const harness = createHarness({
      executeRun: async (context) => {
        entered.resolve(context);
        await release.promise;
        context.emit("run.verified", { verificationReceipt: { status: "passed" } });
      },
    });
    try {
      const { response } = invokeRoute(harness.router, "POST", "/tasks", {
        body: { requirement: "Add a durable run", executionMode: "autonomous" },
      });

      expect(response.statusCode).toBe(202);
      expect(response.body.run).toMatchObject({ status: "queued", requirement: "Add a durable run" });
      expect(response.body.run.lastSeq).toBe(1);
      expect(response.body.eventsUrl).toBe("/api/ai/tasks/" + response.body.run.id + "/events");
      const context = await entered.promise;
      const fetched = invokeRoute(harness.router, "GET", "/tasks/" + context.runId);
      expect(fetched.response.statusCode).toBe(200);
      expect(fetched.response.body.run.id).toBe(context.runId);
      expect(harness.runController.isActive(context.runId)).toBe(true);

      release.resolve();
      await harness.runController.waitForIdle(context.runId);
      expect(harness.runController.getRun(context.runId).status).toBe("verified");
      expect(harness.runController.getRun(context.runId).lastSeq).toBe(harness.eventStore.readEvents(context.runId).at(-1).seq);
    } finally {
      release.resolve();
      cleanup(harness);
    }
  });

  test("autonomous submissions without targetPath resolve to Patchboard and its full profile", () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "autonomous-default-target-"));
    let startRequest;
    const config = {
      projectRoot: path.resolve(__dirname, "../../../"),
      conduitRepoPath: path.join(tempRoot, "../conduit-realworld-example-app"),
      targetRepoPath: path.join(tempRoot, "../conduit-realworld-example-app"),
      targetRepoExplicit: false,
      agentMode: "autonomous",
    };
    const router = createAiRouter({
      config,
      taskStore: new TaskStore(tempRoot),
      runController: {
        startRun(request) {
          startRequest = request;
          return { id: "run-default-patchboard", status: "queued" };
        },
      },
    });
    try {
      const { response } = invokeRoute(router, "POST", "/tasks", { body: { requirement: "Use the default target" } });
      expect(response.statusCode).toBe(202);
      expect(startRequest).not.toHaveProperty("targetPath");
      const target = resolveTarget({ config, projectRoot: config.projectRoot, explicitTargetPath: startRequest.targetPath, env: {} });
      expect(target).toMatchObject({ kind: "builtin_fixture", targetId: "patchboard", displayName: "Patchboard" });
      expect(resolveVerificationProfiles(target.targetId).find((profile) => profile.id === "full")).toMatchObject({ id: "full", runner: "node-test-harness" });
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("persists before notifying subscribers and replays then streams SSE without duplicates", async () => {
    const entered = deferred();
    const release = deferred();
    const harness = createHarness({
      executeRun: async (context) => {
        context.emit("workspace.ready", { workspace: { id: "workspace-1" } });
        entered.resolve(context);
        await release.promise;
      },
    });
    try {
      const run = harness.runController.startRun({ requirement: "Stream events" });
      const context = await entered.promise;
      const seenAfterPersist = [];
      const unsubscribe = harness.eventStore.subscribe(run.id, (event) => {
        const events = harness.eventStore.readEvents(run.id);
        expect(events.some((persisted) => persisted.seq === event.seq)).toBe(true);
        seenAfterPersist.push(event.seq);
      });

      const stream = invokeRoute(harness.router, "GET", "/tasks/" + run.id + "/events", {
        headers: { "Last-Event-ID": "1" },
      });
      expect(stream.response.headers["content-type"]).toBe("text/event-stream");
      expect(stream.response.chunks.join("")).toContain("id: 2\nevent: workspace.ready\n");

      context.emit("baseline.completed", { receipt: { status: "passed" } });
      expect(stream.response.chunks.join("")).toContain("id: 3\nevent: baseline.completed\n");
      const ids = [...stream.response.chunks.join("").matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]));
      expect(ids).toEqual([2, 3]);
      expect(seenAfterPersist).toEqual([3]);
      stream.request.emit("close");
      unsubscribe();
      release.resolve();
      await harness.runController.waitForIdle(run.id);
    } finally {
      release.resolve();
      cleanup(harness);
    }
  });

  test("serves coding run artifacts and keeps algorithm competition tasks on the legacy workflow", async () => {
    const written = deferred();
    const release = deferred();
    const harness = createHarness({
      agentMode: "autonomous",
      executeRun: async (context) => {
        const artifact = context.writeArtifact("reports/summary.txt", "run output");
        written.resolve({ context, artifact });
        await release.promise;
      },
    });
    try {
      const run = harness.runController.startRun({ requirement: "Write a report" });
      const { context, artifact } = await written.promise;
      const artifacts = invokeRoute(harness.router, "GET", "/tasks/" + run.id + "/artifacts");
      expect(artifacts.response.body.artifacts).toContainEqual(artifact);
      const content = invokeRoute(harness.router, "GET", "/tasks/" + run.id + "/artifacts/reports%2Fsummary.txt");
      expect(content.response.statusCode).toBe(200);
      expect(content.response.body.content).toBe("run output");

      const algorithm = invokeRoute(harness.router, "POST", "/tasks", {
        body: { requirement: "算法比赛任务：设计方案", taskMode: "algorithm_competition" },
      });
      expect(algorithm.response.statusCode).toBe(201);
      expect(algorithm.response.body.task.taskMode).toBe("algorithm_competition");
      const legacyArtifacts = invokeRoute(harness.router, "GET", "/tasks/" + algorithm.response.body.task.id + "/artifacts");
      expect(legacyArtifacts.response.body.artifacts).toHaveLength(16);

      release.resolve();
      await harness.runController.waitForIdle(context.runId);
    } finally {
      release.resolve();
      cleanup(harness);
    }
  });

  test("pauses for approvals, makes duplicate approvals idempotent, rejects stale patches, and invalidates changed delivery approval", async () => {
    const planRequested = deferred();
    const deliveryRequested = deferred();
    const changedPatch = deferred();
    const allowCommit = deferred();
    let executorRuns = 0;
    const harness = createHarness({
      executeRun: async (context) => {
        executorRuns += 1;
        await context.waitForApproval("plan", { summary: "Review the plan" });
        context.emit("patch.updated", { patchHash: "patch-v1", changedFiles: ["src/app.js"], additions: 4, deletions: 1 });
        await context.waitForApproval("delivery", { patchHash: "patch-v1", summary: "Review delivery" });
        context.emit("patch.updated", { patchHash: "patch-v2", changedFiles: ["src/app.js"], additions: 5, deletions: 1 });
        changedPatch.resolve(context.getSnapshot());
        await allowCommit.promise;
        harness.runController.commitDelivery(context.runId, { commit: "abc123" });
      },
    });
    try {
      const run = harness.runController.startRun({ requirement: "Build with approval" });
      const unsubscribe = harness.eventStore.subscribe(run.id, (event) => {
        if (event.type !== "approval.requested") return;
        if (event.payload.gate === "plan") planRequested.resolve();
        if (event.payload.gate === "delivery") deliveryRequested.resolve();
      });

      await planRequested.promise;
      expect(harness.runController.getRun(run.id).status).toBe("awaiting_plan_approval");
      const firstApproval = harness.runController.approveRun(run.id, { gate: "plan" });
      const duplicateApproval = harness.runController.approveRun(run.id, { gate: "plan" });
      expect(firstApproval.idempotent).toBe(false);
      expect(duplicateApproval).toMatchObject({ idempotent: true, status: "already_approved" });
      await deliveryRequested.promise;

      const stale = invokeRoute(harness.router, "POST", "/tasks/" + run.id + "/approve", {
        body: { gate: "delivery", expectedPatchHash: "old-patch" },
      });
      expect(stale.response.statusCode).toBe(409);
      expect(stale.response.body.code).toBe("STALE_PATCH_HASH");

      expect(harness.runController.approveRun(run.id, { gate: "delivery", expectedPatchHash: "patch-v1" }).idempotent).toBe(false);
      const updatedSnapshot = await changedPatch.promise;
      expect(updatedSnapshot.approvals.delivery).toBeUndefined();
      expect(executorRuns).toBe(1);
      allowCommit.resolve();
      await harness.runController.waitForIdle(run.id);
      expect(harness.runController.getRun(run.id).status).toBe("committed");
      expect(executorRuns).toBe(1);
      unsubscribe();
    } finally {
      allowCommit.resolve();
      cleanup(harness);
    }
  });

  test("an approved delivery run cannot be committed after cancellation", async () => {
    const requested = deferred();
    const released = deferred();
    const harness = createHarness({
      executeRun: async (context) => {
        await context.waitForApproval("delivery", { patchHash: "patch-v1", summary: "Review delivery" });
        requested.resolve();
        await released.promise;
      },
    });
    try {
      const run = harness.runController.startRun({ requirement: "Cancel an approved run" });
      await waitForEvent(harness.eventStore, run.id, "approval.requested");
      harness.runController.approveRun(run.id, { gate: "delivery", expectedPatchHash: "patch-v1" });
      await requested.promise;
      expect(harness.runController.getRun(run.id).status).toBe("verified");
      harness.runController.cancelRun(run.id, { reason: "Cancel after approval" });
      expect(() => harness.runController.commitDelivery(run.id, { commitHash: "abc" }))
        .toThrow(expect.objectContaining({ code: "RUN_NOT_COMMIT_ELIGIBLE", statusCode: 409 }));
    } finally {
      released.resolve();
      cleanup(harness);
    }
  });

  test("live SSE closes and unsubscribes when approval.rejected is published", async () => {
    const requested = deferred();
    const harness = createHarness({
      executeRun: async (context) => {
        await context.waitForApproval("plan", { summary: "Review this plan" });
        requested.resolve();
      },
    });
    try {
      const run = harness.runController.startRun({ requirement: "Reject a plan" });
      await waitForEvent(harness.eventStore, run.id, "approval.requested");
      const stream = invokeRoute(harness.router, "GET", `/tasks/${run.id}/events`);
      harness.runController.approveRun(run.id, { gate: "plan", decision: "reject", reason: "Do not proceed" });
      await requested.promise;
      await harness.runController.waitForIdle(run.id);
      expect(stream.response.writableEnded).toBe(true);
      expect(stream.response.chunks.join("")).toContain("event: approval.rejected");
      const chunkCount = stream.response.chunks.length;
      harness.eventStore.append(run.id, "after.rejection", { ignored: true });
      expect(stream.response.chunks).toHaveLength(chunkCount);
    } finally {
      cleanup(harness);
    }
  });

  test("cancellation aborts a waiting executor and blocks its later writes", async () => {
    const gateRequested = deferred();
    const canceledInsideExecutor = deferred();
    let signalWasAborted = false;
    let lateWriteResult;
    const harness = createHarness({
      executeRun: async (context) => {
        context.signal.addEventListener("abort", () => { signalWasAborted = context.signal.aborted; }, { once: true });
        gateRequested.resolve();
        try {
          await context.waitForApproval("plan");
        } catch (error) {
          if (error.code !== "RUN_CANCELLED") throw error;
        }
        lateWriteResult = {
          event: context.emit("run.verified", { verificationReceipt: { status: "late" } }),
          artifact: context.writeArtifact("late.txt", "must not persist"),
        };
        canceledInsideExecutor.resolve();
      },
    });
    try {
      const run = harness.runController.startRun({ requirement: "Cancel me" });
      await gateRequested.promise;
      const result = harness.runController.cancelRun(run.id, { reason: "Stop requested" });
      expect(result.run.status).toBe("cancelled");
      await canceledInsideExecutor.promise;
      await harness.runController.waitForIdle(run.id);
      expect(signalWasAborted).toBe(true);
      expect(lateWriteResult).toEqual({ event: null, artifact: null });
      expect(harness.runController.getRun(run.id).status).toBe("cancelled");
      expect(harness.eventStore.readEvents(run.id).map((event) => event.type)).toContain("run.cancelled");
      expect(harness.eventStore.readEvents(run.id).map((event) => event.type)).not.toContain("run.verified");
    } finally {
      cleanup(harness);
    }
  });

  test("restart recovery interrupts orphaned plan approval and rerun starts a fresh execution", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "durable-run-recovery-"));
    const runsDir = path.join(projectRoot, ".ai-runs");
    const eventStore = createEventStore({ runsDir });
    const appendCreated = (runId) => eventStore.append(runId, "run.created", {
      requirement: "Recover " + runId,
      taskMode: "software_delivery",
      requirePlanApproval: true,
      requireDeliveryApproval: true,
    });
    appendCreated("verified-run");
    eventStore.append("verified-run", "run.verified", { verificationReceipt: { status: "passed" } });
    appendCreated("approval-run");
    eventStore.append("approval-run", "approval.requested", { gate: "plan", summary: "Review" });
    appendCreated("active-run");
    eventStore.append("active-run", "workspace.ready", { workspace: { id: "workspace-2" } });

    const recoveredStore = createRunStore({ runsDir, eventStore });
    const controller = createRunController({
      projectRoot,
      runsDir,
      eventStore,
      runStore: recoveredStore,
      executeRun: async (context) => context.emit("run.verified", { verificationReceipt: { status: "passed" } }),
    });
    try {
      controller.recoverInterruptedRuns();
      expect(controller.getRun("verified-run").status).toBe("verified");
      expect(controller.getRun("approval-run")).toMatchObject({
        status: "interrupted",
        error: { message: "Service restarted while awaiting plan approval; use rerun to start a fresh execution" },
      });
      expect(controller.getRun("approval-run").lastSeq).toBe(eventStore.readEvents("approval-run").at(-1).seq);
      expect(controller.getRun("active-run")).toMatchObject({
        status: "interrupted",
        error: { message: "Service restarted while run was in progress" },
      });
      expect(() => controller.approveRun("approval-run", { gate: "plan" }))
        .toThrow(expect.objectContaining({ code: "APPROVAL_NOT_PENDING" }));
      const orphanApprovalController = createRunController({
        projectRoot,
        runsDir,
        eventStore,
        runStore: recoveredStore,
        executeRun: async () => {},
      });
      eventStore.append("orphan-live", "run.created", { requirement: "Orphaned live plan" });
      eventStore.append("orphan-live", "approval.requested", { gate: "plan" });
      recoveredStore.replayFromEvents("orphan-live");
      expect(() => orphanApprovalController.approveRun("orphan-live", { gate: "plan" }))
        .toThrow(expect.objectContaining({ code: "PLAN_EXECUTOR_UNAVAILABLE", statusCode: 409 }));
      const rerun = controller.rerun("approval-run");
      await controller.waitForIdle(rerun.id);
      expect(controller.getRun(rerun.id)).toMatchObject({ status: "verified", parentRunId: "approval-run" });
      expect(controller.runStore.replayFromEvents("active-run")).toEqual(controller.getRun("active-run"));
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test("rerun creates a child run distinct from event replay", async () => {
    const harness = createHarness({
      executeRun: async (context) => context.emit("run.verified", { verificationReceipt: { status: "passed" } }),
    });
    try {
      const original = harness.runController.startRun({ requirement: "Original task" });
      await harness.runController.waitForIdle(original.id);
      const rerun = harness.runController.rerun(original.id, { metadata: { retry: true } });
      await harness.runController.waitForIdle(rerun.id);
      const replayedOriginal = harness.runController.runStore.replayFromEvents(original.id);

      expect(rerun.id).not.toBe(original.id);
      expect(harness.runController.getRun(rerun.id)).toMatchObject({
        parentRunId: original.id,
        requirement: "Original task",
        metadata: { retry: true },
      });
      expect(replayedOriginal.id).toBe(original.id);
      expect(replayedOriginal.parentRunId).toBeUndefined();
    } finally {
      cleanup(harness);
    }
  });

  test("continueRun records a follow-up, clears delivery approval, and rejects ineligible requests", async () => {
    const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), "durable-followup-workspace-"));
    let executions = 0;
    const harness = createHarness({ verifyWorkspace: () => true, executeRun: async (context) => {
      executions += 1;
      if (executions === 1) {
        context.emit("workspace.ready", { workspace: { workspacePath, baseCommit: "base" } });
        context.emit("patch.updated", { patchHash: "old-hash" });
        context.emit("run.verified", { summary: "Initial verified", patchHash: "old-hash" });
      } else {
        expect(context.request.followupInstruction).toBe("Add a regression test");
        expect(context.request.existingWorkspace.workspacePath).toBe(workspacePath);
        expect(context.request.writablePrefixes).toEqual(["src"]);
        context.emit("run.verified", { summary: "Follow-up verified", patchHash: "new-hash" });
      }
    } });
    try {
      const run = harness.runController.startRun({ requirement: "Improve behavior", requireDeliveryApproval: false, writablePrefixes: ["src"] });
      expect(run.writablePrefixes).toEqual(["src"]);
      await harness.runController.waitForIdle(run.id);
      harness.runController.approveRun(run.id, { gate: "delivery", expectedPatchHash: "old-hash" });
      expect(harness.runController.getRun(run.id).approvals.delivery.patchHash).toBe("old-hash");

      const continued = harness.runController.continueRun(run.id, { instruction: "  Add a regression test  " });
      expect(continued.status).toBe("running");
      expect(continued.followUps.at(-1)).toMatchObject({ instruction: "Add a regression test" });
      expect(continued.approvals).not.toHaveProperty("delivery");
      await harness.runController.waitForIdle(run.id);
      expect(harness.runController.getRun(run.id).messages.map((message) => message.text)).toEqual([
        "Improve behavior", "Initial verified", "Add a regression test", "Follow-up verified",
      ]);
      expect(harness.eventStore.readEvents(run.id).map((event) => event.type)).toContain("run.followup");
      expect(() => harness.runController.continueRun(run.id, { instruction: "   " })).toThrow(expect.objectContaining({ statusCode: 400, code: "INVALID_FOLLOWUP" }));

      for (const status of ["committed", "cancelled", "running"]) {
        const id = `ineligible-${status}`;
        harness.eventStore.append(id, "run.created", { requirement: "x" });
        if (status === "committed") harness.eventStore.append(id, "run.committed", {});
        else if (status === "cancelled") harness.eventStore.append(id, "run.cancelled", {});
        else harness.eventStore.append(id, "workspace.ready", { workspace: { workspacePath } });
        harness.runStore.replayFromEvents(id);
        expect(() => harness.runController.continueRun(id, { instruction: "Continue" }))
          .toThrow(expect.objectContaining({ statusCode: 409, code: "RUN_NOT_FOLLOWUP_ELIGIBLE" }));
      }
      const missing = "missing-workspace";
      harness.eventStore.append(missing, "run.created", { requirement: "x" });
      harness.eventStore.append(missing, "workspace.ready", { workspace: { workspacePath: path.join(workspacePath, "gone") } });
      harness.eventStore.append(missing, "run.verified", {});
      harness.runStore.replayFromEvents(missing);
      expect(() => harness.runController.continueRun(missing, { instruction: "Continue" }))
        .toThrow(expect.objectContaining({ statusCode: 409, code: "WORKSPACE_UNAVAILABLE" }));
    } finally {
      cleanup(harness);
      fs.rmSync(workspacePath, { recursive: true, force: true });
    }
  });

  test("event store validates ids and artifact paths and tolerates a truncated final event", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "durable-event-store-"));
    const runsDir = path.join(projectRoot, ".ai-runs");
    const eventStore = createEventStore({ runsDir });
    try {
      expect(() => eventStore.append("../bad", "run.created")).toThrow();
      expect(() => eventStore.writeArtifact("safe-run", "../escape.txt", "x")).toThrow();
      eventStore.append("safe-run", "run.created", { requirement: "Persist" });
      fs.appendFileSync(path.join(runsDir, "safe-run", "events.jsonl"), "{\"runId\":");
      expect(eventStore.readEvents("safe-run")).toHaveLength(1);
      const afterRestart = createEventStore({ runsDir });
      expect(afterRestart.append("safe-run", "workspace.ready").seq).toBe(2);
      expect(afterRestart.readEvents("safe-run").map((event) => event.type)).toEqual(["run.created", "workspace.ready"]);
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test("rejects delayed delivery decisions from a prior review even for an identical patch", async () => {
    const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), "review-generation-workspace-"));
    let execution = 0;
    const harness = createHarness({ verifyWorkspace: () => true, executeRun: async (context) => {
      execution += 1;
      if (execution === 1) context.emit("workspace.ready", { workspace: { workspacePath, baseCommit: "base" } });
      context.emit("patch.updated", { patchHash: "same-patch" });
      context.emit("run.verified", { summary: "same patch", patchSummary: { patchHash: "same-patch" } });
      await context.waitForApproval("delivery", { patchHash: "same-patch" });
    } });
    try {
      const run = harness.runController.startRun({ requirement: "Review changes", requirePlanApproval: false });
      await waitForEvent(harness.eventStore, run.id, "approval.requested");
      expect(harness.runController.getRun(run.id).pendingGate.reviewGeneration).toBe(1);
      harness.runController.approveRun(run.id, { gate: "delivery", expectedPatchHash: "same-patch", reviewGeneration: 1 });
      await harness.runController.waitForIdle(run.id);

      let resolveNext;
      const nextGate = new Promise((resolve) => { resolveNext = resolve; });
      const unsubscribe = harness.eventStore.subscribe(run.id, (event) => {
        if (event.type === "approval.requested" && event.payload.reviewGeneration === 2) { unsubscribe(); resolveNext(); }
      });
      harness.runController.continueRun(run.id, { instruction: "Review it again" });
      await nextGate;
      expect(harness.runController.getRun(run.id).pendingGate.reviewGeneration).toBe(2);
      expect(() => harness.runController.approveRun(run.id, { gate: "delivery", decision: "reject", expectedPatchHash: "same-patch", reviewGeneration: 1 }))
        .toThrow(expect.objectContaining({ code: "STALE_REVIEW_GENERATION", statusCode: 409 }));
      expect(harness.runController.getRun(run.id).pendingGate.reviewGeneration).toBe(2);
      harness.runController.approveRun(run.id, { gate: "delivery", expectedPatchHash: "same-patch", reviewGeneration: 2 });
      await harness.runController.waitForIdle(run.id);
    } finally { cleanup(harness); fs.rmSync(workspacePath, { recursive: true, force: true }); }
  });

  test("keeps a parked delivery gate when follow-up persistence fails", async () => {
    const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), "followup-persist-workspace-"));
    const harness = createHarness({ verifyWorkspace: () => true, executeRun: async (context) => {
      context.emit("workspace.ready", { workspace: { workspacePath, baseCommit: "base" } });
      context.emit("run.verified", { summary: "verified", patchSummary: { patchHash: "patch" } });
      await context.waitForApproval("delivery", { patchHash: "patch" });
    } });
    try {
      const run = harness.runController.startRun({ requirement: "Keep the gate", writablePrefixes: null });
      await waitForEvent(harness.eventStore, run.id, "approval.requested");
      const append = harness.eventStore.append.bind(harness.eventStore);
      harness.eventStore.append = (id, type, payload) => { if (type === "run.followup") throw new Error("disk unavailable"); return append(id, type, payload); };
      expect(() => harness.runController.continueRun(run.id, { instruction: "Continue" })).toThrow("disk unavailable");
      expect(harness.runController.getRun(run.id).pendingGate.gate).toBe("delivery");
      harness.eventStore.append = append;
      expect(harness.runController.approveRun(run.id, { gate: "delivery", expectedPatchHash: "patch" }).idempotent).toBe(false);
      await harness.runController.waitForIdle(run.id);
    } finally { cleanup(harness); fs.rmSync(workspacePath, { recursive: true, force: true }); }
  });

  test("rejects redirected workspace ownership before superseding its parked gate", async () => {
    const harness = createHarness();
    const source = path.join(harness.projectRoot, "source");
    fs.mkdirSync(source);
    execFileSync("git", ["init", "-q"], { cwd: source });
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "base"], { cwd: source });
    const manager = createWorkspaceManager({ projectRoot: harness.projectRoot });
    harness.runController = createRunController({
      projectRoot: harness.projectRoot, runsDir: harness.runsDir, eventStore: harness.eventStore, runStore: harness.runStore,
      verifyWorkspace: manager.verifyWorkspaceOwnership,
      executeRun: async (context) => {
        const workspace = await manager.prepareWorkspace({ runId: context.runId, target: { kind: "external_repo", repoPath: source, targetId: "external" } });
        context.emit("workspace.ready", { workspace, writablePrefixes: ["src"], targetKind: "external_repo" });
        context.emit("run.verified", { summary: "verified", patchSummary: { patchHash: "patch" } });
        await context.waitForApproval("delivery", { patchHash: "patch" });
      },
    });
    try {
      const run = harness.runController.startRun({ requirement: "Review a workspace", writablePrefixes: ["src"] });
      await waitForEvent(harness.eventStore, run.id, "approval.requested");
      const workspace = harness.runController.getRun(run.id).workspace;
      const moved = `${workspace.workspacePath}-moved`;
      fs.renameSync(workspace.workspacePath, moved);
      fs.symlinkSync(moved, workspace.workspacePath, "dir");
      expect(() => harness.runController.continueRun(run.id, { instruction: "Continue safely" }))
        .toThrow(expect.objectContaining({ statusCode: 409, code: "WORKSPACE_UNAVAILABLE" }));
      expect(harness.runController.getRun(run.id).pendingGate.gate).toBe("delivery");
      expect(harness.runController.getRun(run.id).reviewGeneration).toBe(1);
    } finally { harness.runController.cancelRun(harness.runController.listRuns()[0]?.id); cleanup(harness); }
  });

  test("restores persisted writable prefixes after a controller restart", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "restart-scope-run-"));
    const runsDir = path.join(projectRoot, ".ai-runs");
    const eventStore = createEventStore({ runsDir });
    const runStore = createRunStore({ runsDir, eventStore });
    const workspaceManager = createWorkspaceManager({ projectRoot });
    const source = path.join(projectRoot, "source");
    fs.mkdirSync(source);
    execFileSync("git", ["init", "-q"], { cwd: source });
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "base"], { cwd: source });
    let restoredPrefixes;
    const first = createRunController({ projectRoot, runsDir, eventStore, runStore, verifyWorkspace: workspaceManager.verifyWorkspaceOwnership,
      executeRun: async (context) => {
        const workspace = await workspaceManager.prepareWorkspace({ runId: context.runId, target: { kind: "external_repo", repoPath: source, targetId: "external" } });
        context.emit("workspace.ready", { workspace, targetKind: "external_repo", writablePrefixes: ["src"] });
        context.emit("run.verified", { summary: "first pass", patchSummary: { patchHash: "unchanged" } });
      },
    });
    try {
      const run = first.startRun({ requirement: "Edit source files", writablePrefixes: [" src "] });
      await first.waitForIdle(run.id);
      const restarted = createRunController({ projectRoot, runsDir, eventStore, runStore,
        executeRun: async (context) => { restoredPrefixes = context.request.writablePrefixes; context.emit("run.verified", { summary: "continued" }); },
      });
      const replayed = restarted.getRun(run.id);
      expect(replayed.writablePrefixes).toEqual(["src"]);
      restarted.continueRun(run.id, { instruction: "Continue within scope" });
      await restarted.waitForIdle(run.id);
      expect(restoredPrefixes).toEqual(["src"]);
      expect(restarted.getRun(run.id).targetKind).toBe("external_repo");
    } finally { fs.rmSync(projectRoot, { recursive: true, force: true }); }
  });
});
