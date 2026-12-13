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
    id: "T02",
    title: "Add composable issue query filters",
    difficulty: "Easy",
    category: "query-filtering",
    requirement: "Support multi-value comma-separated `status` filtering (for example `status=todo,review`), case-insensitive `assignee` filtering, and `label` filtering in `issueService.listIssues` and `GET /api/issues`. These filters must compose with the existing `projectId` and `q` filters. Update or add unit tests while keeping existing tests passing.",
    acceptanceTestPath: "fixtures/coding-eval/acceptance/T02.acceptance.test.js",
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
  Object.freeze({
    id: "T05",
    title: "Correct archived issue project statistics",
    difficulty: "Medium",
    category: "business-consistency",
    requirement: "Exclude issues with `archived: true` from `projectService.getProjectStats` `totalIssues` and `byStatus` counts by default, and include an accurate `archivedIssues` count in the stats payload. Optionally support `includeArchived=true` in the service and `GET /api/projects/:id/stats?includeArchived=true` to include archived records in `totalIssues` and `byStatus`. Update tests for the corrected default behavior.",
    acceptanceTestPath: "fixtures/coding-eval/acceptance/T05.acceptance.test.js",
    budgets: DEFAULT_BUDGETS,
  }),
  Object.freeze({
    id: "T06",
    title: "Add due dates and overdue issue filtering",
    difficulty: "Hard",
    category: "temporal-boundary",
    requirement: "Add optional `dueDate` to Patchboard issues as an ISO date string (`YYYY-MM-DD`) or `null` when unset. Validate create and update values, rejecting malformed or impossible dates with HTTP 400; existing seeded issues must normalize to `dueDate: null`. Support `overdue=true` filtering in `issueService.listIssues` and `GET /api/issues?overdue=true&asOf=YYYY-MM-DD`, where overdue means `dueDate` is strictly earlier than `asOf` (or today's UTC date) and the issue is neither done nor archived. Add tests for defaults, persistence, validation, and date boundaries.",
    acceptanceTestPath: "fixtures/coding-eval/acceptance/T06.acceptance.test.js",
    budgets: DEFAULT_BUDGETS,
  }),
  Object.freeze({
    id: "T07",
    title: "Enforce issue workflow transitions",
    difficulty: "Hard",
    category: "domain-state-machine",
    requirement: "Enforce issue status transitions on service updates and `PATCH /api/issues/:id`: `todo -> in_progress`, `in_progress -> review | todo`, `review -> done | in_progress`, and `done -> in_progress`; keeping the current status is allowed. Reject illegal transitions with HTTP 400 and a clear validation message naming allowed transitions. Surface transition guidance or allowed status options in `public/components/issueForm.js`. Add valid and invalid transition coverage.",
    acceptanceTestPath: "fixtures/coding-eval/acceptance/T07.acceptance.test.js",
    budgets: DEFAULT_BUDGETS,
  }),
  Object.freeze({
    id: "T08",
    title: "Add atomic batch archive and restore",
    difficulty: "Hard",
    category: "transactional-batch",
    requirement: "Add atomic batch archive and restore support through `issueService.batchArchiveIssues({ ids, archived })` and `POST /api/issues/batch-archive` with `{ ids: string[], archived?: boolean }` (default `archived` to true). Require a non-empty array of string IDs and require every ID to exist. Invalid input returns 400 and unknown IDs return 404; any failure must leave every issue unchanged. On success, update all target issues atomically and return `{ updatedCount, items }`. Add service and route tests for archive, restore, invalid input, and atomic failure.",
    acceptanceTestPath: "fixtures/coding-eval/acceptance/T08.acceptance.test.js",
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
