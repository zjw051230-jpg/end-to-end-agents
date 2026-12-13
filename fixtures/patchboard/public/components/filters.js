(function attachFilters(root) {
  function renderFilters(projects, options = {}) {
    const selectedProject = options.projectId || '';
    const selectedStatus = options.status || '';
    const projectOptions = (projects || []).map((project) =>
      `<option value="${escapeHtml(project.id)}"${project.id === selectedProject ? ' selected' : ''}>${escapeHtml(project.name)}</option>`
    ).join('');
    return `<label class="filter-search"><span aria-hidden="true">⌕</span><input type="search" name="q" placeholder="Search issues" value="${escapeHtml(options.q || '')}" aria-label="Search issues"></label>
      <select class="filter-select" name="projectId" aria-label="Filter by project"><option value="">All projects</option>${projectOptions}</select>
      <select class="filter-select" name="status" aria-label="Filter by status"><option value="">Any status</option>
        ${['todo', 'in_progress', 'review', 'done'].map((status) => `<option value="${status}"${status === selectedStatus ? ' selected' : ''}>${statusLabel(status)}</option>`).join('')}
      </select>`;
  }

  function statusLabel(status) {
    return ({ todo: 'Todo', in_progress: 'In progress', review: 'In review', done: 'Done' })[status] || 'Todo';
  }

  function readFilters(container) {
    return {
      q: container.querySelector('[name="q"]')?.value.trim() || '',
      projectId: container.querySelector('[name="projectId"]')?.value || '',
      status: container.querySelector('[name="status"]')?.value || '',
    };
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (character) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[character]);
  }

  const api = { escapeHtml, readFilters, renderFilters, statusLabel };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.PatchboardFilters = api;
}(typeof window !== 'undefined' ? window : null));
