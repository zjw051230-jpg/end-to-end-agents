const DEFAULT_BUDGETS = Object.freeze({
  maxTurns: 24,
  maxExploreTurns: 6,
  maxToolCalls: 50,
  maxRepairRounds: 3,
  maxDurationMs: 240000,
});

const CODING_EVAL_TASKS = Object.freeze([
  Object.freeze({
    id: "T01",
    title: "Make issue title search case-insensitive",
    difficulty: "Easy",
    category: "localized-bugfix",
    requirement: "Make Patchboard issue title search (`q` query parameter in `issueService.listIssues` and `GET /api/issues?q=...`) case-insensitive while preserving substring matching and existing filter behavior. Update any existing test that specifically asserts case-sensitive title search, and add case-insensitive coverage.",
    acceptanceTestPath: "fixtures/coding-eval/acceptance/T01.acceptance.test.js",
    budgets: DEFAULT_BUDGETS,
  }),
  Object.freeze({
    id: "T03",
    title: "Add issue priority across the stack",
    difficulty: "Medium",
    category: "cross-stack-feature",
    requirement: "Add a `priority` field to Patchboard issues with allowed values `low`, `medium`, `high`, and `urgent` (defaulting to `medium` when omitted in creation or existing seed/stored records). Validate priority in create/update validation (rejecting invalid priorities with 400 validation error), support filtering by priority in `issueService.listIssues` and `GET /api/issues?priority=...`, and support displaying/editing/filtering priority in the frontend UI helpers (`public/components/issueList.js`, `public/components/issueForm.js`, `public/components/filters.js`). Add or update tests cleanly while keeping all existing tests passing.",
    acceptanceTestPath: "fixtures/coding-eval/acceptance/T03.acceptance.test.js",
    budgets: DEFAULT_BUDGETS,
  }),
  Object.freeze({
    id: "T04",
    title: "Add issue pagination and sorting",
    difficulty: "Medium",
    category: "pagination-sorting",
    requirement: "Add deterministic pagination and sorting to Patchboard issue listing (`issueService.listIssues` and `GET /api/issues`): support optional `page` (1-based positive integer, default `1`), `pageSize` (positive integer; when omitted return all matched items with `pageSize` equal to `total` or full length and `totalPages` computed accurately), `sortBy` (`createdAt`, `updatedAt`, `title`, `status`), and `sortOrder` (`asc` or `desc`, default `asc`), using issue `id` as a deterministic tie-breaker. Return `{ items, total, page, pageSize, totalPages }` while preserving compatibility with existing callers/tests expecting `items` and `total`. Reject invalid non-positive or non-integer `page`/`pageSize` or unknown `sortBy`/`sortOrder` cleanly (400 / ValidationError).",
    acceptanceTestPath: "fixtures/coding-eval/acceptance/T04.acceptance.test.js",
    budgets: DEFAULT_BUDGETS,
  }),
]);

function getCodingEvalTasks(ids) {
  if (ids === undefined || ids === null) return [...CODING_EVAL_TASKS];
  if (!Array.isArray(ids)) throw new TypeError("task ids must be an array");
  const byId = new Map(CODING_EVAL_TASKS.map((task) => [task.id, task]));
  return ids.map((id) => {
    const task = byId.get(id);
    if (!task) throw new RangeError(`Unknown coding evaluation task: ${id}`);
    return task;
  });
}

module.exports = { CODING_EVAL_TASKS, getCodingEvalTasks };
