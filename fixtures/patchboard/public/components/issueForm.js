(function attachIssueForm(root) {
  function renderIssueForm(projects, issue = {}) {
    const projectOptions = (projects || []).map((project) =>
      `<option value="${escapeHtml(project.id)}"${project.id === issue.projectId ? ' selected' : ''}>${escapeHtml(project.name)}</option>`
    ).join('');
    const status = issue.status || 'todo';
    return `<div class="modal-backdrop" data-modal-backdrop>
      <form class="issue-modal" data-issue-form>
        <div class="modal-heading"><h2>${issue.id ? 'Edit issue' : 'Create an issue'}</h2><button class="modal-close" type="button" data-close-modal aria-label="Close">×</button></div>
        <div class="form-field"><label for="issue-title">Title</label><input id="issue-title" name="title" maxlength="120" required value="${escapeHtml(issue.title || '')}" placeholder="What needs to be done?"></div>
        <div class="form-field"><label for="issue-project">Project</label><select id="issue-project" name="projectId" required><option value="">Choose a project</option>${projectOptions}</select></div>
        <div class="form-field"><label for="issue-description">Description</label><textarea id="issue-description" name="description" maxlength="2000" placeholder="Add a little more context…">${escapeHtml(issue.description || '')}</textarea></div>
        <div class="form-field"><label for="issue-assignee">Assignee</label><input id="issue-assignee" name="assignee" value="${escapeHtml(issue.assignee || '')}" placeholder="Name"></div>
        <div class="form-field"><label for="issue-status">Status</label><select id="issue-status" name="status">${['todo', 'in_progress', 'review', 'done'].map((value) => `<option value="${value}"${value === status ? ' selected' : ''}>${statusLabel(value)}</option>`).join('')}</select></div>
        <p class="form-error" data-form-error hidden></p>
        <div class="form-actions"><button class="button button-primary" type="submit">${issue.id ? 'Save changes' : 'Create issue'}</button></div>
      </form>
    </div>`;
  }

  function serializeIssueForm(form) {
    const fields = new FormData(form);
    return {
      title: String(fields.get('title') || '').trim(),
      projectId: String(fields.get('projectId') || ''),
      description: String(fields.get('description') || ''),
      assignee: String(fields.get('assignee') || '').trim(),
      status: String(fields.get('status') || 'todo'),
    };
  }

  function statusLabel(status) {
    return ({ todo: 'Todo', in_progress: 'In progress', review: 'In review', done: 'Done' })[status] || 'Todo';
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (character) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[character]);
  }

  const api = { escapeHtml, renderIssueForm, serializeIssueForm };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.PatchboardIssueForm = api;
}(typeof window !== 'undefined' ? window : null));
