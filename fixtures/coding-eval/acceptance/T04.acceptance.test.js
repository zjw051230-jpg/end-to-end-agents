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
  temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "patchboard-t04-"));
  app = createApp({ dataFile: path.join(temporaryDirectory, "issues.json") });
});

test.afterEach(() => {
  if (temporaryDirectory) fs.rmSync(temporaryDirectory, { recursive: true, force: true });
});

test("default listing returns all active items with totals and pagination metadata", async () => {
  const response = await app.invoke({ method: "GET", url: "/api/issues" });
  assert.equal(response.statusCode, 200);
  assert.ok(Array.isArray(response.body.items));
  assert.equal(response.body.total, response.body.items.length);
  assert.equal(response.body.items.some((issue) => issue.archived), false);
  assert.equal(response.body.page, 1);
  assert.equal(response.body.pageSize, response.body.total);
  assert.equal(response.body.totalPages, 1);
});

test("page slices do not overlap and include accurate pagination metadata", async () => {
  const first = await app.invoke({ method: "GET", url: "/api/issues?page=1&pageSize=2" });
  const second = await app.invoke({ method: "GET", url: "/api/issues?page=2&pageSize=2" });
  for (const response of [first, second]) assert.equal(response.statusCode, 200);
  assert.equal(first.body.items.length, 2);
  assert.equal(second.body.items.length, 2);
  assert.equal(first.body.page, 1);
  assert.equal(second.body.page, 2);
  assert.equal(first.body.pageSize, 2);
  assert.equal(second.body.pageSize, 2);
  assert.equal(first.body.total, second.body.total);
  assert.equal(first.body.totalPages, Math.ceil(first.body.total / 2));
  assert.equal(second.body.totalPages, first.body.totalPages);
  assert.equal(new Set([...first.body.items, ...second.body.items].map((issue) => issue.id)).size, 4);

  const repeated = await app.invoke({ method: "GET", url: "/api/issues?page=1&pageSize=2" });
  assert.deepEqual(repeated.body.items.map((issue) => issue.id), first.body.items.map((issue) => issue.id));
});

test("title sorting is deterministic in both directions", async () => {
  const firstTie = await app.invoke({
    method: "POST",
    url: "/api/issues",
    body: { projectId: "proj-core", title: "Deterministic title tie" },
  });
  const secondTie = await app.invoke({
    method: "POST",
    url: "/api/issues",
    body: { projectId: "proj-core", title: "Deterministic title tie" },
  });
  assert.equal(firstTie.statusCode, 201);
  assert.equal(secondTie.statusCode, 201);

  const ascending = await app.invoke({ method: "GET", url: "/api/issues?sortBy=title&sortOrder=asc" });
  const descending = await app.invoke({ method: "GET", url: "/api/issues?sortBy=title&sortOrder=desc" });
  assert.equal(ascending.statusCode, 200);
  assert.equal(descending.statusCode, 200);
  const expectedAscending = [...ascending.body.items].sort((left, right) =>
    left.title.localeCompare(right.title, "en") || left.id.localeCompare(right.id, "en"));
  assert.deepEqual(ascending.body.items.map((issue) => issue.id), expectedAscending.map((issue) => issue.id));
  assert.deepEqual(descending.body.items.map((issue) => issue.title), [...ascending.body.items].reverse().map((issue) => issue.title));
  const tiedIds = ascending.body.items.filter((issue) => issue.title === "Deterministic title tie").map((issue) => issue.id);
  assert.deepEqual(tiedIds, [firstTie.body.id, secondTie.body.id].sort((left, right) => left.localeCompare(right, "en")));

  const repeated = await app.invoke({ method: "GET", url: "/api/issues?sortBy=title&sortOrder=asc" });
  assert.deepEqual(repeated.body.items.map((issue) => issue.id), ascending.body.items.map((issue) => issue.id));
});

test("out-of-range pages are empty and retain accurate totals", async () => {
  const response = await app.invoke({ method: "GET", url: "/api/issues?page=99&pageSize=2" });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body.items, []);
  assert.equal(response.body.total, 10);
  assert.equal(response.body.page, 99);
  assert.equal(response.body.pageSize, 2);
  assert.equal(response.body.totalPages, 5);
});

test("invalid page and sort values return a validation response", async () => {
  for (const url of [
    "/api/issues?page=0",
    "/api/issues?page=1.5",
    "/api/issues?pageSize=-1",
    "/api/issues?pageSize=1.5",
    "/api/issues?sortBy=priority",
    "/api/issues?sortOrder=sideways",
  ]) {
    const response = await app.invoke({ method: "GET", url });
    assert.equal(response.statusCode, 400);
    assert.equal(response.body.error.code, "VALIDATION_ERROR");
  }
});
