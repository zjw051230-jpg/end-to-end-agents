const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../../src/app');
const { useFreshData } = require('../helpers/freshData');

const dataFile = useFreshData(test);
const makeApp = () => createApp({
  dataFile: dataFile(),
  issueServiceOptions: { clock: () => '2026-03-02T10:00:00.000Z', idFactory: () => 'iss-api-new' },
});

test('GET projects returns a JSON list envelope', async () => {
  const app = makeApp();
  const result = await app.invoke({ url: '/api/projects' });
  assert.equal(result.statusCode, 200);
  assert.equal(result.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(result.body.items.length, 3);
  assert.equal((await app.invoke({ url: '/api/missing' })).statusCode, 404);
});

test('GET project detail returns one project and missing projects return 404', async () => {
  const app = makeApp();
  assert.equal((await app.invoke({ url: '/api/projects/proj-ops' })).body.name, 'Operations');
  assert.equal((await app.invoke({ url: '/api/projects/missing' })).statusCode, 404);
});

test('GET project stats includes archived issues and status counts', async () => {
  const result = await makeApp().invoke({ url: '/api/projects/proj-core/stats' });
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.totalIssues, 4);
  assert.equal(result.body.byStatus.done, 1);
});

test('GET issues applies query filters and returns total without pagination', async () => {
  const result = await makeApp().invoke({ url: '/api/issues?q=request&projectId=proj-core&status=in_progress' });
  assert.deepEqual(Object.keys(result.body).sort(), ['items', 'total']);
  assert.equal(result.body.total, 1);
  assert.equal(result.body.items[0].id, 'iss-1001');
});

test('GET issue detail returns an active issue and hides archived issues', async () => {
  const app = makeApp();
  assert.equal((await app.invoke({ url: '/api/issues/iss-1001' })).body.title, 'Add request IDs to service logs');
  assert.equal((await app.invoke({ url: '/api/issues/iss-1003' })).statusCode, 404);
});

test('POST issues creates a record and reports validation failures', async () => {
  const app = makeApp();
  const created = await app.invoke({
    method: 'POST', url: '/api/issues', body: { projectId: 'proj-web', title: 'Add account recovery link' },
  });
  assert.equal(created.statusCode, 201);
  assert.equal(created.body.id, 'iss-api-new');
  const invalid = await app.invoke({ method: 'POST', url: '/api/issues', body: { projectId: 'missing', title: '' } });
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.body.error.code, 'VALIDATION_ERROR');
});

test('PATCH issues updates fields and returns a validation error for an invalid status', async () => {
  const app = makeApp();
  const updated = await app.invoke({ method: 'PATCH', url: '/api/issues/iss-1001', body: { status: 'done' } });
  assert.equal(updated.statusCode, 200);
  assert.equal(updated.body.status, 'done');
  const invalid = await app.invoke({ method: 'PATCH', url: '/api/issues/iss-1001', body: { status: 'paused' } });
  assert.equal(invalid.statusCode, 400);
});

test('POST archive endpoint archives and restores an issue', async () => {
  const app = makeApp();
  const archived = await app.invoke({ method: 'POST', url: '/api/issues/iss-1001/archive', body: {} });
  assert.equal(archived.statusCode, 200);
  assert.equal(archived.body.archived, true);
  const restored = await app.invoke({ method: 'POST', url: '/api/issues/iss-1001/archive', body: { archived: false } });
  assert.equal(restored.body.archived, false);
  assert.equal((await app.invoke({ method: 'POST', url: '/api/issues', body: {}, headers: { 'content-type': 'text/plain' } })).statusCode, 415);
});
