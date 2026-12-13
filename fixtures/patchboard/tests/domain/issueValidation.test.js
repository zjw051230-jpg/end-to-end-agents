const test = require('node:test');
const assert = require('node:assert/strict');
const { createIssueRecord, ISSUE_FIELDS, ISSUE_STATUSES, normalizeIssue } = require('../../src/domain/issue');
const {
  TITLE_MAX_LENGTH,
  validateCreateIssue,
  validateCreateProject,
  validateUpdateIssue,
  validateUpdateProject,
} = require('../../src/domain/validation');
const { useFreshData } = require('../helpers/freshData');

useFreshData(test);

test('issue factory fills defaults and keeps the declared field order', () => {
  const issue = createIssueRecord({ projectId: 'proj-core', title: 'Trace a request' }, {
    id: 'test-1', now: '2026-03-01T00:00:00.000Z',
  });
  assert.deepEqual(Object.keys(issue), ISSUE_FIELDS);
  assert.equal(issue.id, 'test-1');
  assert.equal(issue.status, 'todo');
  assert.deepEqual(issue.labels, []);
  assert.equal(issue.archived, false);
  assert.equal(issue.createdAt, '2026-03-01T00:00:00.000Z');
});

test('issue factory accepts an assigned status and preserves supplied timestamps', () => {
  const issue = createIssueRecord({
    id: 'kept-id', projectId: 'proj-web', title: 'Review navigation', status: 'review',
    createdAt: '2026-02-01T00:00:00.000Z', updatedAt: '2026-02-04T00:00:00.000Z',
  }, { now: '2026-03-01T00:00:00.000Z' });
  assert.equal(issue.id, 'kept-id');
  assert.equal(issue.status, 'review');
  assert.equal(issue.createdAt, '2026-02-01T00:00:00.000Z');
  assert.equal(issue.updatedAt, '2026-02-04T00:00:00.000Z');
});

test('issue normalization trims human text and drops blank labels', () => {
  const issue = normalizeIssue({ id: 'x', projectId: 'p', title: '  Set up alerts  ', assignee: ' Maya ', labels: [' ops ', '', 'backend'] });
  assert.equal(issue.title, 'Set up alerts');
  assert.equal(issue.assignee, 'Maya');
  assert.deepEqual(issue.labels, ['ops', 'backend']);
});

test('issue status vocabulary contains the supported workflow stages', () => {
  assert.deepEqual(ISSUE_STATUSES, ['todo', 'in_progress', 'review', 'done']);
});

test('normalizing an unknown legacy status falls back to todo', () => {
  assert.equal(normalizeIssue({ status: 'blocked' }).status, 'todo');
});

test('create validation accepts a known project and normal status', () => {
  const result = validateCreateIssue({ title: 'Review release notes', projectId: 'proj-ops', status: 'review' }, {
    projectIds: ['proj-ops'],
  });
  assert.deepEqual(result, { valid: true, errors: {} });
  assert.equal(validateCreateProject({ name: 'Customer portal' }).valid, true);
  assert.equal(validateCreateProject({ name: ' ' }).errors.name, 'Project name is required.');
  assert.equal(validateUpdateProject({ description: 'Updated scope' }).valid, true);
  assert.equal(validateUpdateProject({ color: 10 }).valid, false);
});

test('create validation requires a non-empty title and project', () => {
  const result = validateCreateIssue({ title: '  ' });
  assert.equal(result.valid, false);
  assert.equal(result.errors.title, 'Title is required.');
  assert.equal(result.errors.projectId, 'Project is required.');
});

test('create validation enforces title length and the status enum', () => {
  const result = validateCreateIssue({
    title: 'x'.repeat(TITLE_MAX_LENGTH + 1), projectId: 'proj-core', status: 'paused',
  });
  assert.match(result.errors.title, /120 characters/);
  assert.match(result.errors.status, /todo, in_progress, review, done/);
});

test('create validation rejects project IDs that are not in the workspace', () => {
  const result = validateCreateIssue({ title: 'Ship a small fix', projectId: 'missing' }, {
    projectIds: ['proj-core'],
  });
  assert.equal(result.errors.projectId, 'Project does not exist.');
});

test('update validation allows partial fields but still validates provided values', () => {
  assert.deepEqual(validateUpdateIssue({ status: 'done' }), { valid: true, errors: {} });
  assert.equal(validateUpdateIssue({ status: 'later' }).valid, false);
});

