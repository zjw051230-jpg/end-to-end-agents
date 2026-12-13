const test = require('node:test');
const assert = require('node:assert/strict');
const issueList = require('../../public/components/issueList');
const issueForm = require('../../public/components/issueForm');
const filters = require('../../public/components/filters');
const { useFreshData } = require('../helpers/freshData');

useFreshData(test);

test('issue list escapes user supplied content before rendering markup', () => {
  const html = issueList.renderIssueList([{ id: 'x', title: '<script>alert(1)</script>', status: 'todo', projectId: 'p' }], []);
  assert.equal(html.includes('<script>'), false);
  assert.match(html, /&lt;script&gt;/);
});

test('issue list renders project, status, assignee, and stable row identifiers', () => {
  const html = issueList.renderIssueList([{
    id: 'iss-8', title: 'Rotate keys', status: 'in_progress', projectId: 'p', assignee: 'Morgan Lee',
    updatedAt: '2026-02-11T10:00:00.000Z',
  }], [{ id: 'p', name: 'Core', color: '#123456' }]);
  assert.match(html, /data-issue-id="iss-8"/);
  assert.match(html, /Core/);
  assert.match(html, /In progress/);
  assert.match(html, /ML/);
});

test('list helpers format initials, dates, and empty results', () => {
  assert.equal(issueList.initials('Maya Chen'), 'MC');
  assert.equal(issueList.initials(''), '—');
  assert.equal(issueList.formatDate('not-a-date'), '—');
  assert.match(issueList.renderIssueList([], []), /No issues match/);
});

test('filter component renders known options and safely preserves the search query', () => {
  const html = filters.renderFilters([{ id: 'proj-core', name: 'Core <Team>' }], { q: 'a&b', status: 'review' });
  assert.match(html, /Core &lt;Team&gt;/);
  assert.match(html, /value="a&amp;b"/);
  assert.match(html, /value="review" selected/);
  assert.equal(filters.statusLabel('in_progress'), 'In progress');
});

test('issue form renders escaped defaults and all valid workflow states', () => {
  const html = issueForm.renderIssueForm([{ id: 'proj-core', name: 'Core' }], { title: 'Fix <menu>', projectId: 'proj-core' });
  assert.match(html, /Fix &lt;menu&gt;/);
  assert.match(html, /value="proj-core" selected/);
  assert.match(html, /value="in_progress"/);
  assert.match(html, /Create issue/);
});
