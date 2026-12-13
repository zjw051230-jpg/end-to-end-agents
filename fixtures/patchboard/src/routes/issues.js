const { ServiceError } = require('../services/issueService');

function handleIssueRoute({ method, segments, query, body, services }) {
  if (segments.length === 2 && segments[1] === 'issues' && method === 'GET') {
    const filters = {
      q: query.get('q') || '',
      projectId: query.get('projectId') || '',
      status: query.get('status') || '',
      assignee: query.get('assignee') || '',
      includeArchived: query.get('includeArchived') || false,
    };
    const items = services.issues.listIssues(filters);
    return { statusCode: 200, body: { items, total: items.length } };
  }

  if (segments.length >= 3 && segments[1] === 'issues') {
    const id = segments[2];
    if (segments.length === 4 && segments[3] === 'archive' && method === 'POST') {
      const archived = body && body.archived === false ? false : true;
      const issue = archived ? services.issues.archiveIssue(id) : services.issues.unarchiveIssue(id);
      return issue ? { statusCode: 200, body: issue } : notFound();
    }
    if (segments.length === 3 && method === 'GET') {
      const issue = services.issues.getIssueById(id);
      return issue ? { statusCode: 200, body: issue } : notFound();
    }
    if (segments.length === 3 && method === 'PATCH') {
      try {
        const issue = services.issues.updateIssue(id, body || {});
        return issue ? { statusCode: 200, body: issue } : notFound();
      } catch (error) {
        if (error instanceof ServiceError) return serviceError(error);
        throw error;
      }
    }
  }

  if (segments.length === 2 && segments[1] === 'issues' && method === 'POST') {
    try {
      return { statusCode: 201, body: services.issues.createIssue(body || {}) };
    } catch (error) {
      if (error instanceof ServiceError) return serviceError(error);
      throw error;
    }
  }

  return null;
}

function notFound() {
  return { statusCode: 404, body: { error: { code: 'NOT_FOUND', message: 'Issue was not found.' } } };
}

function serviceError(error) {
  return {
    statusCode: 400,
    body: { error: { code: error.code, message: error.message, details: error.details } },
  };
}

module.exports = { handleIssueRoute };
