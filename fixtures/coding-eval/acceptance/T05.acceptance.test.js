const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const workspaceRoot = process.env.EVAL_WORKSPACE_ROOT;
const { createApp } = require(path.join(workspaceRoot, "src/app.js"));
let temporaryDirectory;
let app;

test.beforeEach(() => {
  temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "patchboard-t05-"));
  app = createApp({ dataFile: path.join(temporaryDirectory, "issues.json") });
});

test.afterEach(() => {
  if (temporaryDirectory) fs.rmSync(temporaryDirectory, { recursive: true, force: true });
});

test("project statistics exclude archived issues by default and can include them", async () => {
  const response = await app.invoke({ method: "GET", url: "/api/projects/proj-core/stats" });
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.totalIssues, 3);
  assert.deepEqual(response.body.byStatus, { todo: 1, in_progress: 1, review: 1, done: 0 });
  assert.equal(response.body.archivedIssues, 1);

  const inclusive = await app.invoke({ method: "GET", url: "/api/projects/proj-core/stats?includeArchived=true" });
  assert.equal(inclusive.statusCode, 200);
  assert.equal(inclusive.body.totalIssues, 4);
  assert.deepEqual(inclusive.body.byStatus, { todo: 1, in_progress: 1, review: 1, done: 1 });
  assert.equal(inclusive.body.archivedIssues, 1);
});
