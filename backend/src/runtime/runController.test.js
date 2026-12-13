const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { TaskStore } = require("./taskStore");
const { createEventStore } = require("./eventStore");
const { createRunStore } = require("./runStore");
const { createRunController } = require("./runController");
const { createAiRouter } = require("../routes/aiRoutes");

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function createHarness({ executeRun, agentMode = "legacy" } = {}) {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "durable-run-controller-"));
  const runsDir = path.join(projectRoot, ".ai-runs");
  const eventStore = createEventStore({ runsDir });
  const runStore = createRunStore({ runsDir, eventStore });
  const runController = createRunController({ projectRoot, runsDir, eventStore, runStore, executeRun });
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

describe("durable run runtime", () => {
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
      expect(response.body.eventsUrl).toBe("/api/ai/tasks/" + response.body.run.id + "/events");
      const context = await entered.promise;
      const fetched = invokeRoute(harness.router, "GET", "/tasks/" + context.runId);
      expect(fetched.response.statusCode).toBe(200);
      expect(fetched.response.body.run.id).toBe(context.runId);
      expect(harness.runController.isActive(context.runId)).toBe(true);

      release.resolve();
      await harness.runController.waitForIdle(context.runId);
      expect(harness.runController.getRun(context.runId).status).toBe("verified");
    } finally {
      release.resolve();
      cleanup(harness);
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
        context.emit("run.committed", { delivery: { commit: "abc123" } });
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

  test("restart recovery preserves verified and approval runs, interrupts in-flight runs, and replays identically", () => {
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
      executeRun: async () => {},
    });
    try {
      controller.recoverInterruptedRuns();
      expect(controller.getRun("verified-run").status).toBe("verified");
      expect(controller.getRun("approval-run").status).toBe("awaiting_plan_approval");
      expect(controller.getRun("active-run")).toMatchObject({
        status: "interrupted",
        error: { message: "Service restarted while run was in progress" },
      });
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
});
