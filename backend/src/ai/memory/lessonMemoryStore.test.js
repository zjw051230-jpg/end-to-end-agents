const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createLessonMemoryStore, distillRunLesson } = require("./lessonMemoryStore");

const root = path.resolve(__dirname, "../../../..");
const temporaryRoots = new Set();
afterEach(() => {
  for (const dir of temporaryRoots) fs.rmSync(dir, { recursive: true, force: true });
  temporaryRoots.clear();
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lesson-memory-"));
  temporaryRoots.add(dir);
  return dir;
}

describe("distilled lesson memory", () => {
  it("distills verified self-repair and failed/stalled runs without raw traces or secrets", () => {
    const success = distillRunLesson({
      runId: "run-success", targetId: "patchboard", requirement: "Repair issue title search",
      status: "verified", changedFiles: ["src/services/issueService.js", "tests/issueService.test.js"], repairRounds: 1,
      error: { message: "trace with sk-abcdefghijklmnop" }, verificationReceipt: { stdout: "raw trace" },
    });
    const failure = distillRunLesson({
      runId: "run-failure", targetId: "patchboard", requirement: "Repair issue title search",
      status: "stalled", changedFiles: ["src/services/issueService.js"], failureReason: "TESTS_FAILED",
      error: { code: "AGENT_LOOP_STALLED", message: "raw log content" },
    });
    expect(success).toMatchObject({ outcome: "success", repairRounds: 1, pitfall: null });
    expect(success.takeaway).toContain("self-repair succeeded");
    expect(failure).toMatchObject({ outcome: "failure", pitfall: expect.stringContaining("TESTS_FAILED") });
    expect(failure.takeaway).toContain("Avoid repeating");
    for (const lesson of [success, failure]) {
      expect(JSON.stringify(lesson).length).toBeLessThanOrEqual(600);
      expect(JSON.stringify(lesson)).not.toMatch(/raw trace|raw log|sk-abcdefghijklmnop/);
    }
  });

  it("persists append-only lessons, ignores a truncated final line, scopes by target, and bounds retrieval", () => {
    const memoryDir = tempDir();
    const store = createLessonMemoryStore({ memoryDir });
    store.distillRunLesson({ runId: "a", targetId: "patchboard", requirement: "Issue title search", status: "verified", changedFiles: ["src/services/issueService.js"] });
    store.distillRunLesson({ runId: "b", targetId: "patchboard", requirement: "Issue title search test", status: "failed", failureReason: "TESTS_FAILED", changedFiles: ["tests/services/issueService.test.js"] });
    store.distillRunLesson({ runId: "c", targetId: "other-repo", requirement: "Issue title search", status: "verified", changedFiles: ["src/services/issueService.js"] });
    fs.appendFileSync(path.join(memoryDir, "lessons.jsonl"), "{truncated");

    const retrieved = store.retrieveRelevantLessons({ targetId: "patchboard", query: "issue title search", candidatePaths: ["src/services/issueService.js"], limit: 2, maxChars: 1200 });
    expect(retrieved.lessons).toHaveLength(2);
    expect(retrieved.lessons.map((lesson) => lesson.outcome)).toEqual(expect.arrayContaining(["success", "failure"]));
    expect(retrieved.lessons.every((lesson) => lesson.targetId === "patchboard")).toBe(true);
    expect(retrieved.digestText.length).toBeLessThanOrEqual(1200);
    expect(store.retrieveRelevantLessons({ targetId: "patchboard", query: "issue title search", limit: 1, maxChars: 30 }).digestText.length).toBeLessThanOrEqual(30);
  });

  it("keeps coding-run memory off by default and injects/persists only when opted in", async () => {
    const { createCodingRunExecutor } = require("../orchestration/codingRun");
    const { createWorkspaceManager } = require("../workspace");
    const { createScriptedProvider } = require("../model");
    const memoryDir = tempDir();
    const store = createLessonMemoryStore({ memoryDir });
    const offProvider = createScriptedProvider([stopTurn(JSON.stringify({ summary: "Inspect", steps: [], candidateFiles: [], verificationStrategy: ["full"], risks: [] })), stopTurn("done")]);
    const offExecutor = createCodingRunExecutor({ config: { projectRoot: root, targetRepoExplicit: false }, workspaceManager: createWorkspaceManager({ projectRoot: root, workspacesRoot: path.join(tempDir(), "off-workspaces") }), modelClient: offProvider, lessonMemoryStore: store });
    await offExecutor(runContext("memory-off", "Repair issue title search"));
    expect(offProvider.requests[0].messages.map((message) => message.content).join("\n")).not.toContain("Prior Scoped Lessons");
    expect(fs.existsSync(path.join(memoryDir, "lessons.jsonl"))).toBe(false);

    store.distillRunLesson({ runId: "prior", targetId: "patchboard", requirement: "Repair issue title search", status: "verified", changedFiles: ["src/services/issueService.js"] });
    const onProvider = createScriptedProvider([stopTurn(JSON.stringify({ summary: "Inspect", steps: [], candidateFiles: [], verificationStrategy: ["full"], risks: [] })), stopTurn("done")]);
    const onExecutor = createCodingRunExecutor({ config: { projectRoot: root, targetRepoExplicit: false }, workspaceManager: createWorkspaceManager({ projectRoot: root, workspacesRoot: path.join(tempDir(), "on-workspaces") }), modelClient: onProvider, lessonMemoryStore: store });
    await onExecutor(runContext("memory-on", "Repair issue title search", true));
    expect(onProvider.requests[0].messages.map((message) => message.content).join("\n")).toContain("Prior Scoped Lessons (advisory)");
    const persisted = fs.readFileSync(path.join(memoryDir, "lessons.jsonl"), "utf8").trim().split(/\r?\n/).map(JSON.parse);
    expect(persisted.some((lesson) => lesson.runId === "memory-on")).toBe(true);
  }, 120000);
});

function runContext(runId, requirement, memoryEnabled = false) {
  return { runId, request: { requirement, requirePlanApproval: false, requireDeliveryApproval: false, memoryEnabled }, emit() {}, writeArtifact() {} };
}
function stopTurn(content) { return { finishReason: "stop", assistantMessage: { role: "assistant", content } }; }
