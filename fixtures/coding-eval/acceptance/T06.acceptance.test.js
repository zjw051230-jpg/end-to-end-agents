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
  temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "patchboard-t06-"));
  app = createApp({ dataFile: path.join(temporaryDirectory, "issues.json") });
});

test.afterEach(() => {
  if (temporaryDirectory) fs.rmSync(temporaryDirectory, { recursive: true, force: true });
});

async function createIssue(title, fields = {}) {
  return app.invoke({
    method: "POST",
    url: "/api/issues",
    body: { projectId: "proj-core", title, ...fields },
  });
}

test("dueDate defaults to null and valid dates persist on create and update", async () => {
  const seeded = await app.invoke({ method: "GET", url: "/api/issues" });
  assert.equal(seeded.statusCode, 200);
  assert.ok(seeded.body.items.every((issue) => issue.dueDate === null));

  const created = await createIssue("Date-enabled issue", { dueDate: "2026-03-10" });
  assert.equal(created.statusCode, 201);
  assert.equal(created.body.dueDate, "2026-03-10");

  const updated = await app.invoke({
    method: "PATCH",
    url: `/api/issues/${created.body.id}`,
    body: { dueDate: "2026-03-11" },
  });
  assert.equal(updated.statusCode, 200);
  assert.equal(updated.body.dueDate, "2026-03-11");
});

test("create and update reject malformed and impossible due dates", async () => {
  for (const dueDate of ["2026/02/28", "2026-02-30", "not-a-date"]) {
    const invalidCreate = await createIssue(`Invalid due date ${dueDate}`, { dueDate });
    assert.equal(invalidCreate.statusCode, 400);
  }
  for (const dueDate of ["2026-02-30", "2026-2-03"]) {
    const invalidUpdate = await app.invoke({
      method: "PATCH",
      url: "/api/issues/iss-1001",
      body: { dueDate },
    });
    assert.equal(invalidUpdate.statusCode, 400);
  }
});

test("overdue filtering uses a strict date boundary and excludes done and archived issues", async () => {
  const pastActive = await createIssue("Past active", { dueDate: "2026-02-09" });
  await createIssue("Past done", { dueDate: "2026-02-09", status: "done" });
  await createIssue("Past archived", { dueDate: "2026-02-09", archived: true });
  await createIssue("Due today", { dueDate: "2026-02-10" });
  await createIssue("Due later", { dueDate: "2026-02-11" });

  const response = await app.invoke({ method: "GET", url: "/api/issues?overdue=true&asOf=2026-02-10" });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body.items.map((issue) => issue.id), [pastActive.body.id]);
});
