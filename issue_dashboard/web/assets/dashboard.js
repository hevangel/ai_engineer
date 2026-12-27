const PAGE_SIZE = 50;
const THEME_STORAGE_KEY = 'ai-engineer-issue-dashboard-theme';
const state = {offset: 0, total: 0, selected: null, rows: [], timer: null};
const $ = (selector) => document.querySelector(selector);

function getSavedTheme() {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    return saved === 'light' || saved === 'dark' ? saved : null;
  } catch {
    return null;
  }
}

function getPreferredTheme() {
  const saved = getSavedTheme();
  if (saved) return saved;
  return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

function applyTheme(theme) {
  const next = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (meta) meta.setAttribute('content', next);
  const toggle = $('#theme-toggle');
  if (toggle) {
    const isLight = next === 'light';
    const label = isLight ? 'Switch to dark theme' : 'Switch to light theme';
    toggle.textContent = isLight ? '☾' : '☀';
    toggle.title = label;
    toggle.setAttribute('aria-label', label);
    toggle.setAttribute('aria-pressed', String(isLight));
  }
}

function toggleTheme() {
  const current = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
  const next = current === 'light' ? 'dark' : 'light';
  try {
    localStorage.setItem(THEME_STORAGE_KEY, next);
  } catch {
    // Ignore storage errors in restricted browsing contexts.
  }
  applyTheme(next);
}

function escapeDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? String(value) : date.toLocaleString();
}

async function api(path) {
  const response = await fetch(path, {headers: {Accept: 'application/json'}, cache: 'no-store'});
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.detail || `Request failed (${response.status})`);
  return payload;
}

function toast(message) {
  const node = $('#toast');
  node.textContent = message;
  node.classList.add('visible');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => node.classList.remove('visible'), 4200);
}

function addOptions(select, options, firstLabel) {
  select.replaceChildren(new Option(firstLabel, ''));
  for (const value of options) select.add(new Option(value, value));
}

async function loadHeader() {
  const [summary, filters] = await Promise.all([api('/api/summary'), api('/api/filters')]);
  $('#generated-at').textContent = escapeDate(summary.generatedAt);
  $('#metric-issues').textContent = Number(summary.counts.issues ?? 0).toLocaleString();
  $('#metric-repositories').textContent = summary.repositories.length.toLocaleString();
  $('#metric-project').textContent = summary.projectAvailable
    ? Number(summary.counts.projectItems ?? 0).toLocaleString()
    : 'Not in cache';
  $('#cache-path').textContent = summary.cachePath;
  $('#cache-path').title = summary.cachePath;
  addOptions($('#repository-filter'), summary.repositories, 'All repositories');
  addOptions($('#status-filter'), filters.statuses, 'Any status');
  addOptions($('#workstream-filter'), filters.workstreams, 'Any workstream');
  addOptions($('#agent-filter'), filters.agents, 'Any agent');
  addOptions($('#label-filter'), filters.labels, 'Any label');
}

function queryString() {
  const params = new URLSearchParams();
  const values = {
    q: $('#query').value,
    repository: $('#repository-filter').value,
    state: $('#state-filter').value,
    status: $('#status-filter').value,
    workstream: $('#workstream-filter').value,
    agent: $('#agent-filter').value,
    label: $('#label-filter').value,
    offset: state.offset,
    limit: PAGE_SIZE,
  };
  for (const [key, value] of Object.entries(values)) if (value && !(key === 'state' && value === 'all')) params.set(key, value);
  return params.toString();
}

function makeTag(text, kind = '') {
  const span = document.createElement('span');
  span.className = `tag ${kind}`.trim();
  span.textContent = text;
  return span;
}

function renderList(payload) {
  state.total = payload.total;
  state.rows = payload.items;
  const list = $('#issue-list');
  list.replaceChildren();
  const count = payload.total.toLocaleString();
  $('#result-count').textContent = `${count} issue${payload.total === 1 ? '' : 's'}`;
  const first = payload.total ? payload.offset + 1 : 0;
  const last = Math.min(payload.offset + payload.items.length, payload.total);
  $('#page-label').textContent = payload.total ? `${first}–${last} of ${count}` : '';
  $('#previous-page').disabled = payload.offset <= 0;
  $('#next-page').disabled = payload.offset + payload.items.length >= payload.total;

  if (!payload.items.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-row';
    empty.textContent = 'No issues match these filters.';
    list.append(empty);
    return;
  }

  for (const row of payload.items) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'issue-card';
    if (state.selected && state.selected.repository === row.repository && state.selected.number === row.number) button.classList.add('selected');
    button.setAttribute('aria-pressed', String(Boolean(state.selected && state.selected.repository === row.repository && state.selected.number === row.number)));

    const topline = document.createElement('div');
    topline.className = 'card-topline';
    const key = document.createElement('span');
    key.className = 'card-key';
    key.textContent = `${row.repository}#${row.number}`;
    const issueState = document.createElement('span');
    issueState.className = `card-state ${row.state}`;
    issueState.textContent = row.state === 'closed' ? '● Closed' : '● Open';
    topline.append(key, issueState);

    const title = document.createElement('h2');
    title.textContent = row.title || '(untitled issue)';
    const preview = document.createElement('p');
    preview.className = 'card-preview';
    preview.textContent = row.bodyPreview || 'No issue body.';
    const metadata = document.createElement('div');
    metadata.className = 'card-meta';
    if (row.status) metadata.append(makeTag(row.status, 'status'));
    if (row.workstream) metadata.append(makeTag(row.workstream, 'workstream'));
    for (const label of row.labels.slice(0, 3)) metadata.append(makeTag(label));
    if (row.labels.length > 3) metadata.append(makeTag(`+${row.labels.length - 3}`));
    button.append(topline, title, preview, metadata);
    button.addEventListener('click', () => selectIssue(row.repository, row.number));
    list.append(button);
  }
}

async function loadIssues() {
  const suffix = queryString();
  const payload = await api(`/api/issues${suffix ? `?${suffix}` : ''}`);
  renderList(payload);
}

function appendBadge(container, text, kind = '') {
  if (!text) return;
  container.append(makeTag(text, kind));
}

function renderProject(item) {
  const details = $('#detail-project');
  details.replaceChildren();
  if (!item) {
    const dt = document.createElement('dt');
    dt.textContent = 'Project';
    const dd = document.createElement('dd');
    dd.textContent = 'No project item in this snapshot';
    details.append(dt, dd);
    return;
  }
  const fields = [
    ['Status', item.status], ['Workstream', item.workstream], ['Agent', item.agent],
    ['Path', item.path], ['Sprint', item.sprint?.title], ['Start date', item['start date']], ['End date', item['end date']],
  ];
  for (const [label, value] of fields) {
    if (value === undefined || value === null || value === '') continue;
    const dt = document.createElement('dt');
    dt.textContent = label;
    const dd = document.createElement('dd');
    dd.textContent = String(value);
    details.append(dt, dd);
  }
}

function relationshipName(item) {
  return `${item.repository || 'unknown repository'}#${item.number ?? '?'}`;
}

function renderRelationships(record) {
  const list = $('#detail-relations');
  list.replaceChildren();
  const sections = [
    ['Blocked by', record.blockedBy || []], ['Blocking', record.blocking || []],
    ['Sub-issues', record.subIssues || []], ['Parent', record.parent ? [record.parent] : []],
  ];
  let count = 0;
  for (const [label, items] of sections) {
    for (const item of items) {
      const canSelect = Boolean(item.repository && item.number);
      const row = document.createElement(canSelect || item.url ? 'a' : 'div');
      row.className = canSelect || item.url ? 'relationship relationship-link' : 'relationship';
      if (row.tagName === 'A') {
        row.href = item.url || '#';
        if (item.url) {
          row.target = '_blank';
          row.rel = 'noreferrer';
        }
        if (canSelect) {
          row.addEventListener('click', event => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
            event.preventDefault();
            selectIssue(item.repository, item.number);
          });
        }
      }
      const type = document.createElement('strong');
      type.textContent = `${label} · `;
      const text = document.createElement('span');
      text.textContent = `${relationshipName(item)} ${item.title || ''}`;
      row.append(type, text);
      list.append(row);
      count += 1;
    }
  }
  if (!count) {
    const row = document.createElement('div');
    row.className = 'relationship';
    row.textContent = 'No cached relationships';
    list.append(row);
  }
}

function renderComments(comments) {
  const list = $('#detail-comments');
  list.replaceChildren();
  const entries = Array.isArray(comments) ? comments.slice(-12).reverse() : [];
  $('#comment-count').textContent = `(${(comments || []).length})`;
  if (!entries.length) {
    const empty = document.createElement('div');
    empty.className = 'relationship';
    empty.textContent = 'No cached comments';
    list.append(empty);
    return;
  }
  for (const comment of entries) {
    const article = document.createElement('article');
    article.className = 'comment';
    const meta = document.createElement('div');
    meta.className = 'comment-meta';
    const author = document.createElement('span');
    author.textContent = comment.user?.login || 'Unknown author';
    const date = document.createElement('time');
    date.textContent = escapeDate(comment.created_at);
    meta.append(author, date);
    const body = document.createElement('p');
    body.textContent = comment.body || '';
    article.append(meta, body);
    list.append(article);
  }
}

async function selectIssue(repository, number) {
  state.selected = {repository, number};
  for (const button of document.querySelectorAll('.issue-card')) {
    const matches = button.querySelector('.card-key')?.textContent === `${repository}#${number}`;
    button.classList.toggle('selected', matches);
    button.setAttribute('aria-pressed', String(matches));
  }
  try {
    const record = await api(`/api/issue?repository=${encodeURIComponent(repository)}&number=${number}`);
    const issue = record.issue || {};
    $('#empty-detail').classList.add('hidden');
    $('#issue-detail').classList.remove('hidden');
    $('#detail-panel').scrollTop = 0;
    $('#detail-key').textContent = `${repository}#${number} · ${issue.state || 'unknown'}`;
    $('#detail-title').textContent = issue.title || '(untitled issue)';
    const link = $('#github-link');
    link.href = issue.html_url || '#';
    const badges = $('#detail-badges');
    badges.replaceChildren();
    appendBadge(badges, record.projectItem?.status, 'status');
    appendBadge(badges, record.projectItem?.workstream, 'workstream');
    for (const label of (issue.labels || []).map(value => typeof value === 'string' ? value : value.name)) appendBadge(badges, label);
    for (const assignee of issue.assignees || []) appendBadge(badges, typeof assignee === 'string' ? assignee : assignee.login);
    $('#detail-body').textContent = issue.body || 'No issue body.';
    renderProject(record.projectItem);
    renderRelationships(record);
    renderComments(record.comments);
  } catch (error) {
    toast(error.message);
  }
}

async function reloadAll() {
  try {
    $('#refresh-button').disabled = true;
    await loadHeader();
    state.offset = 0;
    await loadIssues();
    if (state.selected) await selectIssue(state.selected.repository, state.selected.number);
  } catch (error) {
    toast(error.message);
  } finally {
    $('#refresh-button').disabled = false;
  }
}

function scheduleSearch(resetPage = true) {
  clearTimeout(state.timer);
  if (resetPage) state.offset = 0;
  state.timer = setTimeout(() => loadIssues().catch(error => toast(error.message)), 220);
}

$('#filter-form').addEventListener('submit', event => {
  event.preventDefault();
  scheduleSearch();
});
$('#query').addEventListener('input', () => scheduleSearch());
for (const id of ['repository-filter', 'state-filter', 'status-filter', 'workstream-filter', 'agent-filter', 'label-filter']) {
  $(`#${id}`).addEventListener('change', () => scheduleSearch());
}
$('#previous-page').addEventListener('click', () => {
  state.offset = Math.max(0, state.offset - PAGE_SIZE);
  scheduleSearch(false);
});
$('#next-page').addEventListener('click', () => {
  if (state.offset + PAGE_SIZE < state.total) state.offset += PAGE_SIZE;
  scheduleSearch(false);
});
$('#refresh-button').addEventListener('click', reloadAll);
$('#theme-toggle')?.addEventListener('click', toggleTheme);
window.matchMedia?.('(prefers-color-scheme: light)').addEventListener('change', event => {
  if (!getSavedTheme()) applyTheme(event.matches ? 'light' : 'dark');
});
document.addEventListener('keydown', event => {
  if (event.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) {
    event.preventDefault();
    $('#query').focus();
  }
  if (event.key === 'Escape' && document.activeElement === $('#query')) {
    $('#query').value = '';
    scheduleSearch();
  }
});

applyTheme(getPreferredTheme());
reloadAll();
