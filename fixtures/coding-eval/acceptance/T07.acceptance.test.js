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
  temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "patchboard-t07-"));
  app = createApp({ dataFile: path.join(temporaryDirectory, "issues.json") });
});

test.afterEach(() => {
  if (temporaryDirectory) fs.rmSync(temporaryDirectory, { recursive: true, force: true });
});

async function createTodo(title) {
  const response = await app.invoke({
    method: "POST",
    url: "/api/issues",
    body: { projectId: "proj-core", title },
  });
  assert.equal(response.statusCode, 201);
  return response.body;
}

async function patch(id, status) {
  return app.invoke({ method: "PATCH", url: `/api/issues/${id}`, body: { status } });
}

test("valid transitions and same-status updates succeed", async () => {
  const issue = await createTodo("Valid workflow");
  for (const status of ["in_progress", "review", "done", "in_progress"]) {
    const response = await patch(issue.id, status);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.status, status);
  }
  const sameStatus = await patch(issue.id, "in_progress");
  assert.equal(sameStatus.statusCode, 200);
  assert.equal(sameStatus.body.status, "in_progress");
});

test("illegal transitions return validation errors without changing stored status", async () => {
  for (const nextStatus of ["done", "review"]) {
    const issue = await createTodo(`Cannot skip to ${nextStatus}`);
    const response = await patch(issue.id, nextStatus);
    assert.equal(response.statusCode, 400);
    assert.match(response.body.error.message, /transition|allowed/i);
    assert.equal(app.store.read().issues.find((item) => item.id === issue.id).status, "todo");
  }

  const completed = await createTodo("Cannot go backwards from done");
  for (const status of ["in_progress", "review", "done"]) {
    const response = await patch(completed.id, status);
    assert.equal(response.statusCode, 200);
  }
  const rejected = await patch(completed.id, "todo");
  assert.equal(rejected.statusCode, 400);
  assert.match(rejected.body.error.message, /in_progress/i);
  assert.equal(app.store.read().issues.find((item) => item.id === completed.id).status, "done");
});

test("the issue form renders the workflow status choices", () => {
  const issueForm = require(path.join(workspaceRoot, "public/components/issueForm.js"));
  const html = issueForm.renderIssueForm([], { status: "todo" });
  assert.match(html, /<form[\s\S]*<\/form>/i);
  const options = [...html.matchAll(/<option\b[^>]*value=[\"']([^\"']+)[\"'][^>]*>/gi)].map((match) => match[1]);
  const filteredTransitions = options.includes("todo") && options.includes("in_progress") && options.includes("archived") && !options.includes("done");
  const visibleText = html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").toLocaleLowerCase("en");
  const guidance = /todo/.test(visibleText) && /in_progress|in progress/.test(visibleText) && /archived/.test(visibleText)
    && /allowed|next|transition|workflow/.test(visibleText);
  assert.ok(filteredTransitions || guidance, "todo form must filter its allowed next statuses or explain the allowed workflow transitions");
});
