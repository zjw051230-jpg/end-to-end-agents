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
  temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "patchboard-t08-"));
  app = createApp({ dataFile: path.join(temporaryDirectory, "issues.json") });
});

test.afterEach(() => {
  if (temporaryDirectory) fs.rmSync(temporaryDirectory, { recursive: true, force: true });
});

async function batch(ids, archived) {
  return app.invoke({
    method: "POST",
    url: "/api/issues/batch-archive",
    body: { ids, ...(archived === undefined ? {} : { archived }) },
  });
}

test("batch archive defaults to true and batch restore returns updated items", async () => {
  const archived = await batch(["iss-1001", "iss-1002"]);
  assert.equal(archived.statusCode, 200);
  assert.equal(archived.body.updatedCount, 2);
  assert.deepEqual(archived.body.items.map((item) => item.archived), [true, true]);

  const restored = await batch(["iss-1001", "iss-1002"], false);
  assert.equal(restored.statusCode, 200);
  assert.equal(restored.body.updatedCount, 2);
  assert.deepEqual(restored.body.items.map((item) => item.archived), [false, false]);
});

test("empty or invalid ID collections return 400", async () => {
  for (const ids of [[], "iss-1001", ["iss-1001", 4], [null]]) {
    const response = await batch(ids);
    assert.equal(response.statusCode, 400);
  }
});

test("an unknown ID fails atomically and leaves known issues untouched", async () => {
  const before = app.store.read().issues.find((item) => item.id === "iss-1001");
  const response = await batch(["iss-1001", "missing-issue"]);
  assert.equal(response.statusCode, 404);
  const after = app.store.read().issues.find((item) => item.id === "iss-1001");
  assert.deepEqual(after, before);
});
