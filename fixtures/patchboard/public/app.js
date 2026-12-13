(function startPatchboard(root) {
  if (!root || !root.document || !root.fetch) return;
  const state = { issues: [], projects: [], filters: {}, includeArchived: false };
  const byId = (id) => root.document.getElementById(id);

  async function request(url, options = {}) {
    const response = await root.fetch(url, {
      ...options,
      headers: { 'content-type': 'application/json', ...(options.headers || {}) },
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error?.message || 'The request could not be completed.');
    return payload;
  }

  async function loadProjects() {
    const result = await request('/api/projects');
    state.projects = result.items;
    renderProjectLinks();
  }

  async function loadIssues() {
    const params = new URLSearchParams({ ...state.filters });
    if (state.includeArchived) params.set('includeArchived', 'true');
    const result = await request(`/api/issues?${params}`);
    state.issues = result.items;
    renderProjectLinks();
    byId('issue-list').innerHTML = root.PatchboardIssueList.renderIssueList(state.issues, state.projects);
    byId('visible-total').textContent = String(result.total);
    byId('issue-count').textContent = String(result.total);
    byId('result-summary').textContent = `Showing ${result.total} ${result.total === 1 ? 'issue' : 'issues'}`;
    updateSummary();
  }

  function projectIssueCount(projectId) {
    return state.issues.filter((issue) => issue.projectId === projectId).length;
  }

  function renderProjectLinks() {
    byId('project-list').innerHTML = state.projects.map((project) =>
      `<a class="project-link" href="#project-${escapeHtml(project.id)}"><span class="project-color" style="background:${escapeHtml(project.color)}"></span><span>${escapeHtml(project.name)}</span><span class="project-count">${projectIssueCount(project.id)}</span></a>`
    ).join('');
  }

  function updateSummary() {
    const counts = { todo: 0, in_progress: 0, review: 0, done: 0 };
    for (const issue of state.issues) if (Object.hasOwn(counts, issue.status)) counts[issue.status] += 1;
    byId('open-total').textContent = String(counts.todo + counts.in_progress + counts.review);
    byId('progress-total').textContent = String(counts.in_progress);
    byId('review-total').textContent = String(counts.review);
    byId('done-total').textContent = String(counts.done);
  }

  function refreshFilters() {
    const container = byId('issue-filters');
    container.innerHTML = root.PatchboardFilters.renderFilters(state.projects, state.filters);
    container.addEventListener('input', handleFilterChange);
    container.addEventListener('change', handleFilterChange);
  }

  let filterTimer;
  function handleFilterChange(event) {
    if (event.target.name === 'q') state.filters.q = event.target.value.trim();
    if (event.target.name === 'projectId') state.filters.projectId = event.target.value;
    if (event.target.name === 'status') state.filters.status = event.target.value;
    root.clearTimeout(filterTimer);
    filterTimer = root.setTimeout(() => loadIssues().catch(showError), 180);
  }

  function openIssueForm(issue = {}) {
    const modalRoot = byId('modal-root');
    modalRoot.innerHTML = root.PatchboardIssueForm.renderIssueForm(state.projects, issue);
    const form = modalRoot.querySelector('[data-issue-form]');
    const backdrop = modalRoot.querySelector('[data-modal-backdrop]');
    modalRoot.querySelector('[data-close-modal]').addEventListener('click', closeIssueForm);
    backdrop.addEventListener('click', (event) => { if (event.target === backdrop) closeIssueForm(); });
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const values = root.PatchboardIssueForm.serializeIssueForm(form);
      const url = issue.id ? `/api/issues/${encodeURIComponent(issue.id)}` : '/api/issues';
      try {
        await request(url, { method: issue.id ? 'PATCH' : 'POST', body: JSON.stringify(values) });
        closeIssueForm();
        await loadIssues();
        showToast(issue.id ? 'Issue updated' : 'Issue created');
      } catch (error) {
        const message = modalRoot.querySelector('[data-form-error]');
        message.hidden = false;
        message.textContent = error.message;
      }
    });
  }

  function closeIssueForm() { byId('modal-root').innerHTML = ''; }

  function showToast(message) {
    const toast = root.document.createElement('div');
    toast.className = 'toast';
    toast.textContent = message;
    byId('toast-root').append(toast);
    root.setTimeout(() => toast.remove(), 2600);
  }

  function showError(error) {
    byId('issue-list').innerHTML = `<div class="empty-state">${escapeHtml(error.message)}</div>`;
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (character) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[character]);
  }

  function initialize() {
    byId('new-issue-button').addEventListener('click', () => openIssueForm());
    byId('archived-toggle').addEventListener('click', async (event) => {
      state.includeArchived = !state.includeArchived;
      event.currentTarget.textContent = state.includeArchived ? 'Hide archived ↑' : 'View archived →';
      await loadIssues().catch(showError);
    });
    loadProjects().then(refreshFilters).then(loadIssues).catch(showError);
  }

  root.Patchboard = { initialize, loadIssues, loadProjects, openIssueForm, state };
  if (root.document.readyState === 'loading') root.document.addEventListener('DOMContentLoaded', initialize);
  else initialize();
}(typeof window !== 'undefined' ? window : null));
