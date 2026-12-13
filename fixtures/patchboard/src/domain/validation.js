const { ISSUE_STATUSES } = require('./issue');

const TITLE_MAX_LENGTH = 120;
const DESCRIPTION_MAX_LENGTH = 2000;
const PROJECT_NAME_MAX_LENGTH = 80;

function validateIssue(input, options = {}) {
  const value = input && typeof input === 'object' ? input : {};
  const errors = {};
  const partial = options.partial === true;
  const projectIds = options.projectIds;

  if (!partial || Object.hasOwn(value, 'title')) {
    const title = typeof value.title === 'string' ? value.title.trim() : '';
    if (!title) errors.title = 'Title is required.';
    else if (title.length > TITLE_MAX_LENGTH) {
      errors.title = `Title must be ${TITLE_MAX_LENGTH} characters or fewer.`;
    }
  }

  if (!partial || Object.hasOwn(value, 'projectId')) {
    if (typeof value.projectId !== 'string' || !value.projectId.trim()) {
      errors.projectId = 'Project is required.';
    } else if (projectIds && !projectIds.includes(value.projectId)) {
      errors.projectId = 'Project does not exist.';
    }
  }

  if (Object.hasOwn(value, 'status') && !ISSUE_STATUSES.includes(value.status)) {
    errors.status = `Status must be one of: ${ISSUE_STATUSES.join(', ')}.`;
  }

  if (Object.hasOwn(value, 'description')) {
    if (typeof value.description !== 'string') errors.description = 'Description must be text.';
    else if (value.description.length > DESCRIPTION_MAX_LENGTH) {
      errors.description = `Description must be ${DESCRIPTION_MAX_LENGTH} characters or fewer.`;
    }
  }

  if (Object.hasOwn(value, 'assignee') && typeof value.assignee !== 'string') {
    errors.assignee = 'Assignee must be text.';
  }

  if (Object.hasOwn(value, 'labels')) {
    if (!Array.isArray(value.labels) || value.labels.some((label) => typeof label !== 'string')) {
      errors.labels = 'Labels must be an array of text values.';
    }
  }

  if (Object.hasOwn(value, 'archived') && typeof value.archived !== 'boolean') {
    errors.archived = 'Archived must be a boolean.';
  }

  return { valid: Object.keys(errors).length === 0, errors };
}

function validateCreateIssue(input, options = {}) {
  return validateIssue(input, { ...options, partial: false });
}

function validateUpdateIssue(input, options = {}) {
  return validateIssue(input, { ...options, partial: true });
}

function validateProject(input, options = {}) {
  const value = input && typeof input === 'object' ? input : {};
  const errors = {};
  const partial = options.partial === true;
  if (!partial || Object.hasOwn(value, 'name')) {
    const name = typeof value.name === 'string' ? value.name.trim() : '';
    if (!name) errors.name = 'Project name is required.';
    else if (name.length > PROJECT_NAME_MAX_LENGTH) {
      errors.name = `Project name must be ${PROJECT_NAME_MAX_LENGTH} characters or fewer.`;
    }
  }
  if (Object.hasOwn(value, 'description') && typeof value.description !== 'string') {
    errors.description = 'Description must be text.';
  }
  if (Object.hasOwn(value, 'color') && typeof value.color !== 'string') {
    errors.color = 'Color must be text.';
  }
  return { valid: Object.keys(errors).length === 0, errors };
}

function validateCreateProject(input) {
  return validateProject(input, { partial: false });
}

function validateUpdateProject(input) {
  return validateProject(input, { partial: true });
}

module.exports = {
  DESCRIPTION_MAX_LENGTH,
  PROJECT_NAME_MAX_LENGTH,
  TITLE_MAX_LENGTH,
  validateCreateIssue,
  validateCreateProject,
  validateIssue,
  validateProject,
  validateUpdateIssue,
  validateUpdateProject,
};
