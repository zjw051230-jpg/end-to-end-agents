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
  temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "patchboard-t03-"));
  app = createApp({ dataFile: path.join(temporaryDirectory, "issues.json") });
});

test.afterEach(() => {
  if (temporaryDirectory) fs.rmSync(temporaryDirectory, { recursive: true, force: true });
});

test("seeded and newly created issues default to medium priority", async () => {
  const seeded = await app.invoke({ method: "GET", url: "/api/issues" });
  assert.equal(seeded.statusCode, 200);
  assert.ok(seeded.body.items.length > 0);
  assert.ok(seeded.body.items.every((issue) => issue.priority === "medium"));

  const created = await app.invoke({
    method: "POST",
    url: "/api/issues",
    body: { projectId: "proj-core", title: "Create a medium priority issue" },
  });
  assert.equal(created.statusCode, 201);
  assert.equal(created.body.priority, "medium");
});

test("urgent priority persists and can be filtered through the API", async () => {
  const created = await app.invoke({
    method: "POST",
    url: "/api/issues",
    body: { projectId: "proj-core", title: "Urgent incident response", priority: "urgent" },
  });
  assert.equal(created.statusCode, 201);
  assert.equal(created.body.priority, "urgent");

  const response = await app.invoke({ method: "GET", url: "/api/issues?priority=urgent" });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body.items.map((issue) => issue.id), [created.body.id]);
});

test("create and update reject priorities outside the supported values", async () => {
  const invalidCreate = await app.invoke({
    method: "POST",
    url: "/api/issues",
    body: { projectId: "proj-core", title: "Invalid priority", priority: "critical" },
  });
  assert.equal(invalidCreate.statusCode, 400);
  assert.equal(invalidCreate.body.error.code, "VALIDATION_ERROR");

  const invalidUpdate = await app.invoke({
    method: "PATCH",
    url: "/api/issues/iss-1001",
    body: { priority: "critical" },
  });
  assert.equal(invalidUpdate.statusCode, 400);
  assert.equal(invalidUpdate.body.error.code, "VALIDATION_ERROR");
});

test("issue UI helpers display, edit, and filter priority", () => {
  const list = require(path.join(workspaceRoot, "public/components/issueList.js"));
  const form = require(path.join(workspaceRoot, "public/components/issueForm.js"));
  const filters = require(path.join(workspaceRoot, "public/components/filters.js"));

  const rowHtml = list.renderIssueRow({
    id: "iss-priority",
    title: "Urgent issue",
    status: "todo",
    priority: "urgent",
    assignee: "",
    updatedAt: "2026-02-14T10:00:00.000Z",
  }, null);
  assert.match(rowHtml, /urgent/i);

  const formHtml = form.renderIssueForm([], { priority: "urgent" });
  assert.match(formHtml, /name=["']priority["']/i);
  assert.match(formHtml, /urgent/i);

  const filterHtml = filters.renderFilters([], { priority: "urgent" });
  assert.match(filterHtml, /name=["']priority["']/i);
  assert.match(filterHtml, /urgent/i);
  const read = filters.readFilters({
    querySelector(selector) {
      const values = { '[name="q"]': { value: "" }, '[name="projectId"]': { value: "" }, '[name="status"]': { value: "" }, '[name="priority"]': { value: "urgent" } };
      return values[selector] || null;
    },
  });
  assert.equal(read.priority, "urgent");
});
