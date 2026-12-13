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
  temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "patchboard-t02-"));
  app = createApp({ dataFile: path.join(temporaryDirectory, "issues.json") });
});

test.afterEach(() => {
  if (temporaryDirectory) fs.rmSync(temporaryDirectory, { recursive: true, force: true });
});

test("status accepts comma-separated values", async () => {
  const response = await app.invoke({ method: "GET", url: "/api/issues?status=todo,review" });
  assert.equal(response.statusCode, 200);
  assert.ok(response.body.items.length > 0);
  assert.ok(response.body.items.every((issue) => ["todo", "review"].includes(issue.status)));
});

test("assignee and label filters match their requested values", async () => {
  const assignee = await app.invoke({ method: "GET", url: "/api/issues?assignee=ava%20thompson" });
  assert.equal(assignee.statusCode, 200);
  assert.deepEqual(assignee.body.items.map((issue) => issue.id).sort(), ["iss-2001", "iss-2003"]);

  const label = await app.invoke({ method: "GET", url: "/api/issues?label=dashboard" });
  assert.equal(label.statusCode, 200);
  assert.deepEqual(label.body.items.map((issue) => issue.id), ["iss-2001"]);
});

test("status, assignee, label, project, and title filters compose", async () => {
  const response = await app.invoke({
    method: "GET",
    url: "/api/issues?status=review,todo&assignee=AVA%20THOMPSON&label=navigation&projectId=proj-web&q=menu",
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body.items.map((issue) => issue.id), ["iss-2003"]);
});
