const { normalizeProject } = require('../domain/project');

function createProjectService(store) {
  function listProjects() {
    return store.read().projects.map(normalizeProject);
  }

  function getProjectById(id) {
    const project = store.read().projects.find((item) => item.id === id);
    return project ? normalizeProject(project) : null;
  }

  function getProjectStats(id) {
    const data = store.read();
    const project = data.projects.find((item) => item.id === id);
    if (!project) return null;

    const projectIssues = data.issues.filter((issue) => issue.projectId === id);
    const byStatus = Object.fromEntries(['todo', 'in_progress', 'review', 'done'].map((status) => [status, 0]));
    for (const issue of projectIssues) {
      if (Object.hasOwn(byStatus, issue.status)) byStatus[issue.status] += 1;
    }

    return {
      project: normalizeProject(project),
      totalIssues: projectIssues.length,
      byStatus,
    };
  }

  return { getProjectById, getProjectStats, listProjects };
}

module.exports = { createProjectService };
