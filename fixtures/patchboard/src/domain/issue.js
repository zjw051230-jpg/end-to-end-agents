const { randomUUID } = require('node:crypto');

const ISSUE_STATUSES = Object.freeze(['todo', 'in_progress', 'review', 'done']);

const ISSUE_FIELDS = Object.freeze([
  'id',
  'projectId',
  'title',
  'description',
  'status',
  'assignee',
  'labels',
  'archived',
  'createdAt',
  'updatedAt',
]);

function createIssueRecord(input, options = {}) {
  const now = options.now || new Date().toISOString();
  const source = input || {};
  return normalizeIssue({
    id: options.id || source.id || randomUUID(),
    projectId: source.projectId,
    title: source.title,
    description: source.description || '',
    status: source.status || 'todo',
    assignee: source.assignee || '',
    labels: source.labels || [],
    archived: source.archived === true,
    createdAt: source.createdAt || now,
    updatedAt: source.updatedAt || now,
  });
}

function normalizeIssue(record) {
  const source = record || {};
  const normalized = {
    id: String(source.id || ''),
    projectId: String(source.projectId || ''),
    title: String(source.title || '').trim(),
    description: String(source.description || ''),
    status: ISSUE_STATUSES.includes(source.status) ? source.status : 'todo',
    assignee: String(source.assignee || '').trim(),
    labels: Array.isArray(source.labels)
      ? source.labels.map((label) => String(label).trim()).filter(Boolean)
      : [],
    archived: source.archived === true,
    createdAt: source.createdAt || new Date().toISOString(),
    updatedAt: source.updatedAt || source.createdAt || new Date().toISOString(),
  };

  return Object.fromEntries(ISSUE_FIELDS.map((field) => [field, normalized[field]]));
}

module.exports = { ISSUE_FIELDS, ISSUE_STATUSES, createIssueRecord, normalizeIssue };
