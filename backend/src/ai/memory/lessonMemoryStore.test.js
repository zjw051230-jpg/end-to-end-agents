const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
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
    expect(failure).toMatchObject({ outcome: "failure", pitfall: expect.stringContaining("agent loop stalled") });
    expect(failure.takeaway).toContain("Avoid repeating");
    for (const lesson of [success, failure]) {
      expect(JSON.stringify(lesson).length).toBeLessThanOrEqual(600);
      expect(JSON.stringify(lesson)).not.toMatch(/raw trace|raw log|sk-abcdefghijklmnop/);
    }
  });

  it("scopes lessons by exact opaque key and ignores ambiguous legacy basename records", () => {
    const memoryDir = tempDir();
    const store = createLessonMemoryStore({ memoryDir });
    store.distillRunLesson({ runId: "a", targetId: "demo-repo", scopeKey: "external_repo:aaa", requirement: "search parser", status: "verified" });
    store.distillRunLesson({ runId: "b", targetId: "demo-repo", scopeKey: "external_repo:bbb", requirement: "search parser", status: "verified" });
    fs.appendFileSync(path.join(memoryDir, "lessons.jsonl"), `${JSON.stringify({ ...distillRunLesson({ runId: "legacy", targetId: "demo-repo", requirement: "search parser", status: "verified" }), scopeKey: undefined })}\n`);
    expect(store.retrieveRelevantLessons({ targetId: "demo-repo", scopeKey: "external_repo:aaa", query: "search parser" }).lessons.map((item) => item.runId)).toEqual(["a"]);
    expect(store.retrieveRelevantLessons({ targetId: "demo-repo", scopeKey: "external_repo:bbb", query: "search parser" }).lessons.map((item) => item.runId)).toEqual(["b"]);
  });

  it("derives different lesson scopes for external repositories sharing a basename", () => {
    const { memoryScopeKey } = require("../orchestration/codingRun");
    const base = tempDir();
    const repoA = path.join(base, "a", "demo-repo");
    const repoB = path.join(base, "b", "demo-repo");
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });
    const scopeA = memoryScopeKey({ kind: "external_repo", repoPath: repoA });
    const scopeB = memoryScopeKey({ kind: "external_repo", repoPath: repoB });
    expect(scopeA).not.toBe(scopeB);

    const memoryDir = tempDir();
    const store = createLessonMemoryStore({ memoryDir });
    store.distillRunLesson({ runId: "a", targetId: "demo-repo", scopeKey: scopeA, requirement: "same basename parser", status: "verified" });
    store.distillRunLesson({ runId: "b", targetId: "demo-repo", scopeKey: scopeB, requirement: "same basename parser", status: "verified" });
    expect(store.retrieveRelevantLessons({ targetId: "demo-repo", scopeKey: scopeA, query: "same basename parser" }).lessons.map((item) => item.runId)).toEqual(["a"]);
    expect(store.retrieveRelevantLessons({ targetId: "demo-repo", scopeKey: scopeB, query: "same basename parser" }).lessons.map((item) => item.runId)).toEqual(["b"]);
  });

  it("never retrieves scoped external lessons without the exact scope key", () => {
    const memoryDir = tempDir();
    const store = createLessonMemoryStore({ memoryDir });
    store.distillRunLesson({ runId: "a", targetId: "shared-name", scopeKey: "external_repo:a", requirement: "shared parser search", status: "verified" });
    store.distillRunLesson({ runId: "b", targetId: "shared-name", scopeKey: "external_repo:b", requirement: "shared parser search", status: "verified" });
    expect(store.retrieveRelevantLessons({ targetId: "shared-name", query: "shared parser" }).lessons).toHaveLength(0);
  });

  it("round-trips lessons when a requirement contains an overlong identifier", () => {
    const memoryDir = tempDir();
    const store = createLessonMemoryStore({ memoryDir });
    const identifier = `long${"x".repeat(110)}`;
    store.distillRunLesson({ runId: "long-keyword", targetId: "patchboard", requirement: `Repair ${identifier} parser`, status: "verified" });
    expect(store.retrieveRelevantLessons({ targetId: "patchboard", query: "parser" }).lessons.map((lesson) => lesson.runId)).toEqual(["long-keyword"]);
  });

  it("persists only fixed safe failure text and filtered paths for raw exceptions", () => {
    const memoryDir = tempDir();
    const store = createLessonMemoryStore({ memoryDir });
    store.distillRunLesson({ runId: "secret-run", targetId: "repo", scopeKey: "external_repo:hash", requirement: "repair parser", status: "failed", errorCode: "MODEL_ERROR", error: { message: "tok_synth_leak_999\n at secret stack" }, changedFiles: ["src/parser.js", "../outside", ".env"] });
    const stored = fs.readFileSync(path.join(memoryDir, "lessons.jsonl"), "utf8");
    const result = store.retrieveRelevantLessons({ targetId: "repo", scopeKey: "external_repo:hash", query: "repair parser" });
    expect(stored).not.toContain("tok_synth_leak_999");
    expect(stored).not.toContain("secret stack");
    expect(stored).not.toContain("outside");
    expect(result.digestText).not.toContain("tok_synth_leak_999");
    expect(result.digestText).toContain("The model request failed");
  });

  it("skips malformed JSONL records individually between healthy records", () => {
    const memoryDir = tempDir();
    const store = createLessonMemoryStore({ memoryDir });
    const first = distillRunLesson({ runId: "first", targetId: "repo", scopeKey: "repo:one", requirement: "alpha parser", status: "verified" });
    const last = distillRunLesson({ runId: "last", targetId: "repo", scopeKey: "repo:one", requirement: "beta parser", status: "verified" });
    fs.mkdirSync(memoryDir, { recursive: true });
    fs.writeFileSync(path.join(memoryDir, "lessons.jsonl"), [first, { ...first, keywords: "not-an-array", runId: "bad" }, last].map(JSON.stringify).join("\n") + "\n");
    const result = store.retrieveRelevantLessons({ targetId: "repo", scopeKey: "repo:one", query: "parser", limit: 5 });
    expect(result.lessons.map((lesson) => lesson.runId)).toEqual(["first", "last"]);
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

    const fixturePath = fs.realpathSync(path.join(root, "fixtures/patchboard"));
    const scopeKey = `builtin_fixture:${crypto.createHash("sha256").update(fixturePath).digest("hex")}`;
    store.distillRunLesson({ runId: "prior", targetId: "patchboard", scopeKey, requirement: "Repair issue title search", status: "verified", changedFiles: ["src/services/issueService.js"] });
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
