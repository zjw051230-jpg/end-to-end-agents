const test = require('node:test');
const assert = require('node:assert/strict');
const { createJsonStore } = require('../../src/storage/jsonStore');
const { createProjectService } = require('../../src/services/projectService');
const { useFreshData } = require('../helpers/freshData');

const dataFile = useFreshData(test);
const makeService = () => createProjectService(createJsonStore({ dataFile: dataFile() }));

test('project listing returns all normalized projects in seed order', () => {
  const projects = makeService().listProjects();
  assert.deepEqual(projects.map((project) => project.id), ['proj-core', 'proj-web', 'proj-ops']);
  assert.equal(projects[0].name, 'Core Platform');
});

test('project lookup returns a matching project or null', () => {
  const service = makeService();
  assert.equal(service.getProjectById('proj-web').name, 'Customer Web');
  assert.equal(service.getProjectById('unknown'), null);
  assert.equal(service.getProjectStats('unknown'), null);
});

test('project stats count each workflow status and all project issues', () => {
  const stats = makeService().getProjectStats('proj-core');
  assert.equal(stats.totalIssues, 4);
  assert.deepEqual(stats.byStatus, { todo: 1, in_progress: 1, review: 1, done: 1 });
});

test('project stats include archived records in their totals', () => {
  const stats = makeService().getProjectStats('proj-web');
  assert.equal(stats.totalIssues, 4);
  assert.equal(stats.byStatus.done, 1);
});

