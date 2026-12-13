function handleProjectRoute({ method, segments, services }) {
  if (segments.length === 2 && segments[1] === 'projects' && method === 'GET') {
    return { statusCode: 200, body: { items: services.projects.listProjects() } };
  }

  if (segments.length >= 3 && segments[1] === 'projects') {
    const id = segments[2];
    if (segments.length === 4 && segments[3] === 'stats' && method === 'GET') {
      const stats = services.projects.getProjectStats(id);
      return stats
        ? { statusCode: 200, body: stats }
        : notFound('Project');
    }
    if (segments.length === 3 && method === 'GET') {
      const project = services.projects.getProjectById(id);
      return project ? { statusCode: 200, body: project } : notFound('Project');
    }
  }

  return null;
}

function notFound(resource) {
  return { statusCode: 404, body: { error: { code: 'NOT_FOUND', message: `${resource} was not found.` } } };
}

module.exports = { handleProjectRoute };
