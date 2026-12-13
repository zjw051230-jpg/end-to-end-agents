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
  temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "patchboard-t01-"));
  app = createApp({ dataFile: path.join(temporaryDirectory, "issues.json") });
});

test.afterEach(() => {
  if (temporaryDirectory) fs.rmSync(temporaryDirectory, { recursive: true, force: true });
});

test("issue title search matches lowercase, uppercase, and mixed-case substrings", async () => {
  for (const query of ["dashboard", "DASHBOARD", "DaShBoArD"]) {
    const response = await app.invoke({ method: "GET", url: `/api/issues?q=${query}` });
    assert.equal(response.statusCode, 200);
    assert.ok(response.body.items.some((issue) => issue.id === "iss-2001"), `expected a match for ${query}`);
  }
});

test("title search returns no items for a non-matching substring", async () => {
  const response = await app.invoke({ method: "GET", url: "/api/issues?q=not-a-real-title-fragment" });
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.items.length, 0);
  assert.equal(response.body.total, 0);
});

test("case-insensitive title search composes with status, project, and assignee filters", async () => {
  const matching = await app.invoke({
    method: "GET",
    url: "/api/issues?q=DASHBOARD&status=in_progress&projectId=proj-web&assignee=Ava%20Thompson",
  });
  assert.equal(matching.statusCode, 200);
  assert.deepEqual(matching.body.items.map((issue) => issue.id), ["iss-2001"]);

  const filteredOut = await app.invoke({
    method: "GET",
    url: "/api/issues?q=DASHBOARD&status=todo&projectId=proj-web&assignee=Ava%20Thompson",
  });
  assert.equal(filteredOut.statusCode, 200);
  assert.equal(filteredOut.body.items.length, 0);
});
