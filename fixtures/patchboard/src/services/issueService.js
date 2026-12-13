const { createIssueRecord, normalizeIssue } = require('../domain/issue');
const { validateCreateIssue, validateUpdateIssue } = require('../domain/validation');

class ServiceError extends Error {
  constructor(message, code, details) {
    super(message);
    this.name = 'ServiceError';
    this.code = code;
    this.details = details;
  }
}

function createIssueService(store, options = {}) {
  const clock = options.clock || (() => new Date().toISOString());
  const idFactory = options.idFactory;

  function listIssues(filters = {}) {
    let issues = store.read().issues.map(normalizeIssue);
    if (!isTruthy(filters.includeArchived)) issues = issues.filter((issue) => !issue.archived);
    if (filters.projectId) issues = issues.filter((issue) => issue.projectId === filters.projectId);
    if (filters.status) issues = issues.filter((issue) => issue.status === filters.status);
    if (filters.assignee) issues = issues.filter((issue) => issue.assignee === filters.assignee);
    if (filters.q) issues = issues.filter((issue) => issue.title.includes(String(filters.q)));
    return issues;
  }

  function getIssueById(id, options = {}) {
    const issue = store.read().issues.find((item) => item.id === id);
    if (!issue || (issue.archived && !options.includeArchived)) return null;
    return normalizeIssue(issue);
  }

  function createIssue(input) {
    const data = store.read();
    const validation = validateCreateIssue(input, { projectIds: data.projects.map((project) => project.id) });
    if (!validation.valid) {
      throw new ServiceError('Issue is invalid.', 'VALIDATION_ERROR', validation.errors);
    }
    const record = createIssueRecord(input, {
      id: idFactory ? idFactory() : undefined,
      now: clock(),
    });
    store.update((state) => state.issues.push(record));
    return normalizeIssue(record);
  }

  function updateIssue(id, input) {
    const data = store.read();
    const current = data.issues.find((issue) => issue.id === id);
    if (!current || current.archived) return null;
    const validation = validateUpdateIssue(input, { projectIds: data.projects.map((project) => project.id) });
    if (!validation.valid) {
      throw new ServiceError('Issue update is invalid.', 'VALIDATION_ERROR', validation.errors);
    }
    const allowedFields = ['projectId', 'title', 'description', 'status', 'assignee', 'labels'];
    const updates = Object.fromEntries(allowedFields
      .filter((field) => Object.hasOwn(input || {}, field))
      .map((field) => [field, input[field]]));
    const updated = { ...current, ...updates, updatedAt: clock() };
    store.update((state) => {
      const index = state.issues.findIndex((issue) => issue.id === id);
      state.issues[index] = updated;
    });
    return normalizeIssue(updated);
  }

  function setArchived(id, archived) {
    const current = store.read().issues.find((issue) => issue.id === id);
    if (!current) return null;
    const updated = { ...current, archived, updatedAt: clock() };
    store.update((state) => {
      const index = state.issues.findIndex((issue) => issue.id === id);
      state.issues[index] = updated;
    });
    return normalizeIssue(updated);
  }

  function archiveIssue(id) {
    return setArchived(id, true);
  }

  function unarchiveIssue(id) {
    return setArchived(id, false);
  }

  return { archiveIssue, createIssue, getIssueById, listIssues, unarchiveIssue, updateIssue };
}

function isTruthy(value) {
  return value === true || value === 'true' || value === '1';
}

module.exports = { ServiceError, createIssueService };
