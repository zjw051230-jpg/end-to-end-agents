const test = require('node:test');
const assert = require('node:assert/strict');
const { createJsonStore } = require('../../src/storage/jsonStore');
const { ServiceError, createIssueService } = require('../../src/services/issueService');
const { useFreshData } = require('../helpers/freshData');

const dataFile = useFreshData(test);
const makeService = () => createIssueService(createJsonStore({ dataFile: dataFile() }), {
  clock: () => '2026-03-01T12:00:00.000Z',
  idFactory: () => 'iss-test-new',
});

test('issue listing combines project, status, and assignee filters', () => {
  const issues = makeService().listIssues({ projectId: 'proj-web', status: 'in_progress', assignee: 'Ava Thompson' });
  assert.deepEqual(issues.map((issue) => issue.id), ['iss-2001']);
});

test('title search uses exact-case substring matching', () => {
  const service = makeService();
  assert.equal(service.listIssues({ q: 'dashboard' }).length, 1);
  assert.equal(service.listIssues({ q: 'Dashboard' }).length, 0);
});

test('archived issues stay hidden unless includeArchived is enabled', () => {
  const service = makeService();
  assert.equal(service.listIssues().some((issue) => issue.id === 'iss-1003'), false);
  assert.equal(service.listIssues({ includeArchived: 'true' }).some((issue) => issue.id === 'iss-1003'), true);
});

test('get by ID hides archived issues by default and can explicitly include them', () => {
  const service = makeService();
  assert.equal(service.getIssueById('iss-2004'), null);
  assert.equal(service.getIssueById('iss-2004', { includeArchived: true }).archived, true);
});

test('creating an issue persists normalized fields with generated identifiers and timestamps', () => {
  const service = makeService();
  const issue = service.createIssue({ projectId: 'proj-core', title: '  Add a health probe  ' });
  assert.equal(issue.id, 'iss-test-new');
  assert.equal(issue.title, 'Add a health probe');
  assert.equal(issue.status, 'todo');
  assert.equal(issue.createdAt, '2026-03-01T12:00:00.000Z');
  assert.throws(() => service.createIssue({ projectId: 'missing', title: '' }), (error) => {
    assert.ok(error instanceof ServiceError);
    assert.equal(error.code, 'VALIDATION_ERROR');
    assert.ok(error.details.title);
    assert.ok(error.details.projectId);
    return true;
  });
});

test('updating an issue changes supplied fields and refreshes updatedAt', () => {
  const issue = makeService().updateIssue('iss-1001', { status: 'review', title: 'Review trace fields' });
  assert.equal(issue.status, 'review');
  assert.equal(issue.title, 'Review trace fields');
  assert.equal(issue.assignee, 'Maya Chen');
  assert.equal(issue.updatedAt, '2026-03-01T12:00:00.000Z');
});

test('updating an unknown status is rejected and missing IDs return null', () => {
  const service = makeService();
  assert.throws(() => service.updateIssue('iss-1001', { status: 'paused' }), /invalid/i);
  assert.equal(service.updateIssue('missing', { title: 'Nothing' }), null);
});

test('an issue can be archived and restored', () => {
  const service = makeService();
  assert.equal(service.archiveIssue('iss-1001').archived, true);
  assert.equal(service.getIssueById('iss-1001'), null);
  assert.equal(service.unarchiveIssue('iss-1001').archived, false);
  assert.equal(service.getIssueById('iss-1001').archived, false);
});
