(function attachIssueList(root) {
  const STATUS_LABELS = Object.freeze({
    todo: 'Todo',
    in_progress: 'In progress',
    review: 'In review',
    done: 'Done',
  });

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (character) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[character]);
  }

  function initials(name) {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '—';
    return parts.slice(0, 2).map((part) => part.charAt(0).toUpperCase()).join('');
  }

  function formatDate(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '—';
    return new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric' }).format(date);
  }

  function renderIssueRow(issue, project) {
    const safeStatus = Object.hasOwn(STATUS_LABELS, issue.status) ? issue.status : 'todo';
    const projectName = project ? project.name : 'Unknown project';
    const projectColor = project ? project.color : '#a6a8b2';
    return `<article class="issue-row" data-issue-id="${escapeHtml(issue.id)}">
      <div class="issue-title-wrap"><span class="issue-check" aria-hidden="true">✓</span><span class="issue-title"><span class="issue-id">${escapeHtml(issue.id)}</span>${escapeHtml(issue.title)}</span></div>
      <div class="issue-project"><span class="project-color" style="background:${escapeHtml(projectColor)}"></span><span>${escapeHtml(projectName)}</span></div>
      <span class="status-pill status-${safeStatus}">${STATUS_LABELS[safeStatus]}</span>
      <div class="assignee"><span class="assignee-avatar">${escapeHtml(initials(issue.assignee))}</span><span class="assignee-name">${escapeHtml(issue.assignee || 'Unassigned')}</span></div>
      <time class="row-date" datetime="${escapeHtml(issue.updatedAt)}">${escapeHtml(formatDate(issue.updatedAt))}</time>
    </article>`;
  }

  function renderIssueList(issues, projects) {
    const projectById = new Map((projects || []).map((project) => [project.id, project]));
    if (!Array.isArray(issues) || issues.length === 0) {
      return '<div class="empty-state">No issues match these filters. Try changing your search.</div>';
    }
    return issues.map((issue) => renderIssueRow(issue, projectById.get(issue.projectId))).join('');
  }

  const api = { escapeHtml, formatDate, initials, renderIssueList, renderIssueRow };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.PatchboardIssueList = api;
}(typeof window !== 'undefined' ? window : null));
