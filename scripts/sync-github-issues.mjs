#!/usr/bin/env node
// Apply explicitly selected records from the local issue cache to GitHub.
// Dry-run by default. Project V2 custom fields are an explicit opt-in; comments stay read-only.
import {spawn} from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACE_MS = 1000; // Pace REST and gh project (GraphQL) requests conservatively.
const RATE_FLOOR = 100;
const MAX_ATTEMPTS = 6;
const MAX_BUFFER = 64 * 1024 * 1024;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const log = message => process.stderr.write(`[sync] ${message}\n`);
const PROJECT_EDITORS = new Map([
  ['Status', 'singleSelect'],
  ['Agent', 'singleSelect'],
  ['Sprint', 'iteration'],
  ['Start date', 'date'],
  ['End date', 'date'],
  ['Workstream', 'singleSelect'],
  ['Path', 'text'],
]);

let nextRequestAt = 0;
let remaining = null;
let resetAt = 0;

export function parseResponse(text) {
  const separator = /\r?\n\r?\n/.exec(text);
  if (!separator) throw new Error('GitHub CLI returned no HTTP response headers');
  const head = text.slice(0, separator.index);
  const bodyText = text.slice(separator.index + separator[0].length).trim();
  const [statusLine, ...lines] = head.split(/\r?\n/);
  const match = statusLine.match(/\s(\d{3})(?:\s|$)/);
  if (!match) throw new Error(`Could not parse HTTP status line: ${statusLine}`);
  const headers = {};
  for (const line of lines) {
    const index = line.indexOf(':');
    if (index > 0) headers[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim();
  }
  let body = null;
  if (bodyText) {
    try { body = JSON.parse(bodyText); } catch { body = bodyText; }
  }
  return {status: Number(match[1]), headers, body};
}

export function retryDelay(response, attempt, now = Date.now()) {
  const {status, headers, body} = response;
  const message = typeof body === 'object' && body ? String(body.message ?? '') : String(body ?? '');
  const limited = status === 429 || (status === 403 && (
    headers['retry-after'] !== undefined || headers['x-ratelimit-remaining'] === '0' || /rate limit/i.test(message)
  ));
  if (limited) {
    if (headers['retry-after'] !== undefined) return Number(headers['retry-after']) * 1000 + 1000;
    if (headers['x-ratelimit-remaining'] === '0' && headers['x-ratelimit-reset'] !== undefined) {
      return Math.max(0, Number(headers['x-ratelimit-reset']) * 1000 - now) + 1000;
    }
    return Math.min(2 ** attempt * 1000, 120000);
  }
  if (status >= 500) return Math.min(2 ** attempt * 1000, 60000);
  return null;
}

async function runGh(args, input = null) {
  return new Promise((resolve, reject) => {
    const child = spawn('gh', args, {windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']});
    const stdout = [];
    const stderr = [];
    let bytes = 0;
    child.stdout.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > MAX_BUFFER) child.kill();
      else stdout.push(chunk);
    });
    child.stderr.on('data', chunk => stderr.push(chunk));
    child.on('error', reject);
    child.on('close', code => resolve({
      code,
      stdout: Buffer.concat(stdout).toString('utf8'),
      stderr: Buffer.concat(stderr).toString('utf8'),
    }));
    child.stdin.end(input === null ? undefined : `${JSON.stringify(input)}\n`);
  });
}

async function runGhCommand(args) {
  for (let attempt = 1; ; attempt++) {
    await pace();
    const result = await new Promise((resolve, reject) => {
      const child = spawn('gh', args, {windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']});
      const stdout = [], stderr = [];
      child.stdout.on('data', chunk => stdout.push(chunk));
      child.stderr.on('data', chunk => stderr.push(chunk));
      child.on('error', reject);
      child.on('close', code => resolve({code, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8')}));
    });
    if (result.code === 0) return result.stdout;
    const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`;
    const retryable = /rate limit|secondary rate|abuse|try again|HTTP 5\d\d|timeout|temporar/i.test(detail);
    if (!retryable || attempt >= MAX_ATTEMPTS) throw new Error(`gh ${args.join(' ')} failed: ${detail}`);
    const retryAfter = detail.match(/retry[- ]after[: ]+(\d+)/i);
    let delay = retryAfter ? Number(retryAfter[1]) * 1000 + 1000 : Math.min(2 ** attempt * 1000, 120000);
    if (!retryAfter && /secondary|abuse/i.test(detail)) delay = Math.max(delay, 60000);
    if (!retryAfter && /rate limit.*exceeded/i.test(detail) && !/secondary/i.test(detail)) {
      try {
        const rateLimit = await getJson('rate_limit');
        const reset = Number(rateLimit.resources?.graphql?.reset ?? 0) * 1000;
        if (reset > Date.now()) delay = reset - Date.now() + 1000;
      } catch { /* Fall back to exponential backoff when the REST rate endpoint is unavailable. */ }
    }
    log(`gh ${args.slice(0, 3).join(' ')}: transient GraphQL/CLI error; retry ${attempt}/${MAX_ATTEMPTS - 1} in ${Math.ceil(delay / 1000)}s`);
    await sleep(delay);
  }
}

async function runGhJson(args) {
  const output = await runGhCommand(args);
  try { return JSON.parse(output); }
  catch { throw new Error(`Could not parse JSON from gh ${args.join(' ')}`); }
}

async function pace() {
  const now = Date.now();
  const slot = Math.max(now, nextRequestAt);
  nextRequestAt = slot + PACE_MS;
  if (slot > now) await sleep(slot - now);
  if (remaining !== null && remaining < RATE_FLOOR && Date.now() < resetAt) {
    const wait = resetAt - Date.now() + 1000;
    log(`REST budget at ${remaining}; waiting ${Math.ceil(wait / 1000)}s for reset`);
    await sleep(wait);
    remaining = null;
  }
}

async function request(endpoint, {method = 'GET', body = null} = {}) {
  const args = ['api', '--include', endpoint];
  if (method !== 'GET') args.push('--method', method);
  if (body !== null) args.push('--input', '-');
  for (let attempt = 1; ; attempt++) {
    await pace();
    let result;
    try {
      result = await runGh(args, body);
    } catch (error) {
      if (attempt >= MAX_ATTEMPTS) throw new Error(`gh api ${endpoint} failed: ${error.message}`);
      const delay = Math.min(2 ** attempt * 1000, 60000);
      log(`${endpoint}: network error; retry ${attempt}/${MAX_ATTEMPTS - 1} in ${delay / 1000}s`);
      await sleep(delay);
      continue;
    }
    let response;
    try { response = parseResponse(result.stdout); }
    catch (error) {
      if (attempt >= MAX_ATTEMPTS) throw error;
      const delay = Math.min(2 ** attempt * 1000, 60000);
      log(`${endpoint}: response parse failure; retry ${attempt}/${MAX_ATTEMPTS - 1} in ${delay / 1000}s`);
      await sleep(delay);
      continue;
    }
    if (response.headers['x-ratelimit-remaining'] !== undefined) {
      remaining = Number(response.headers['x-ratelimit-remaining']);
      resetAt = Number(response.headers['x-ratelimit-reset'] ?? 0) * 1000;
    }
    if (response.status < 400) return response;
    const delay = retryDelay(response, attempt);
    if (delay === null || attempt >= MAX_ATTEMPTS) {
      const message = typeof response.body === 'object' && response.body ? response.body.message : response.body;
      throw new Error(`${method} ${endpoint}: HTTP ${response.status}${message ? ` ${message}` : ''}`);
    }
    log(`${endpoint}: HTTP ${response.status}; retry ${attempt}/${MAX_ATTEMPTS - 1} in ${Math.ceil(delay / 1000)}s`);
    await sleep(delay);
  }
}

async function getJson(endpoint) {
  const response = await request(endpoint);
  return response.body;
}

async function getList(endpoint) {
  const separator = endpoint.includes('?') ? '&' : '?';
  const rows = [];
  for (let page = 1; ; page++) {
    const batch = await getJson(`${endpoint}${separator}per_page=100&page=${page}`);
    rows.push(...batch);
    if (batch.length < 100) return rows;
  }
}

function issueKey(repository, number) { return `${repository}#${number}`; }
function summaryKey(summary) {
  if (!summary?.repository || !Number.isInteger(Number(summary.number))) throw new Error('Malformed relationship entry in cache');
  return issueKey(summary.repository, Number(summary.number));
}
function labelsOf(issue) { return (issue.labels ?? []).map(label => typeof label === 'string' ? label : label.name).sort(); }
function assigneesOf(issue) { return (issue.assignees ?? []).map(user => typeof user === 'string' ? user : user.login).sort(); }
function equalJson(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

export function diffIssue(cached, remote, {allowState = false} = {}) {
  const payload = {};
  const changed = [];
  for (const field of ['title', 'body']) {
    if (cached[field] !== remote[field]) { payload[field] = cached[field]; changed.push(field); }
  }
  const labels = labelsOf(cached), remoteLabels = labelsOf(remote);
  if (!equalJson(labels, remoteLabels)) { payload.labels = labels; changed.push('labels'); }
  const assignees = assigneesOf(cached), remoteAssignees = assigneesOf(remote);
  if (!equalJson(assignees, remoteAssignees)) { payload.assignees = assignees; changed.push('assignees'); }
  const milestone = cached.milestone?.number ?? null;
  const remoteMilestone = remote.milestone?.number ?? null;
  if (milestone !== remoteMilestone) { payload.milestone = milestone; changed.push('milestone'); }
  if (allowState && cached.state !== remote.state) {
    payload.state = cached.state;
    if (cached.state_reason) payload.state_reason = cached.state_reason;
    changed.push('state');
  }
  return {payload, changed};
}

function projectIssueKey(item) {
  const content = item?.content;
  return content?.type === 'Issue' && content.repository && Number.isInteger(content.number)
    ? issueKey(content.repository.toLowerCase(), content.number)
    : null;
}

function projectComparable(value, kind) {
  if (value === null || value === undefined) return null;
  if (kind === 'iteration') return value.iterationId ?? null;
  return value;
}

async function fetchLiveProject(cache) {
  if (!cache.project || cache.project.skipped || !Array.isArray(cache.project.fields) || !Array.isArray(cache.project.items)) {
    throw new Error('--sync-project needs a complete project snapshot; run dump-github-issues.mjs without --skip-project first');
  }
  const owner = cache.project.owner;
  const number = cache.project.number;
  if (!owner || !Number.isInteger(number)) throw new Error('Project cache is missing its owner or number');
  const view = await runGhJson(['project', 'view', String(number), '--owner', owner, '--format', 'json']);
  if (!view.id) throw new Error(`Could not read the project node ID for ${owner} project ${number}`);
  const fieldResult = await runGhJson(['project', 'field-list', String(number), '--owner', owner, '--format', 'json', '--limit', '1000']);
  const itemResult = await runGhJson(['project', 'item-list', String(number), '--owner', owner, '--format', 'json', '--limit', '10000']);
  if (!Array.isArray(fieldResult.fields) || !Array.isArray(itemResult.items)) throw new Error('Unexpected gh project JSON response');
  return {id: view.id, owner, number, fields: fieldResult.fields, items: itemResult.items};
}

function planProjectFields(record, cache, liveProject) {
  if (!record.projectItem) return {projectItemId: null, projectChanges: []};
  const key = issueKey(record.repository.toLowerCase(), record.number);
  const cachedItem = cache.project.items.find(item => projectIssueKey(item) === key);
  const liveItem = liveProject.items.find(item => projectIssueKey(item) === key);
  if (!cachedItem || !liveItem) throw new Error(`${key}: project item is missing from the cache or live project; refresh the project snapshot`);
  if (record.projectItem.id && record.projectItem.id !== cachedItem.id) throw new Error(`${key}: issue projectItem and project.items cache entries disagree`);

  const changes = [];
  for (const [name, kind] of PROJECT_EDITORS) {
    const cachedField = cache.project.fields.find(field => field.name === name);
    const liveField = liveProject.fields.find(field => field.name === name);
    if (!cachedField || !liveField || cachedField.type !== liveField.type) {
      throw new Error(`${key}: project field ${JSON.stringify(name)} is missing or changed; refresh the project snapshot`);
    }
    const desired = record.projectItem[name.toLowerCase()];
    const baseline = cachedItem[name.toLowerCase()];
    const remote = liveItem[name.toLowerCase()];
    const desiredValue = projectComparable(desired, kind);
    const baselineValue = projectComparable(baseline, kind);
    const remoteValue = projectComparable(remote, kind);
    if (equalJson(desiredValue, baselineValue) || equalJson(desiredValue, remoteValue)) continue;
    if (!equalJson(baselineValue, remoteValue)) {
      throw new Error(`${key}: project field ${JSON.stringify(name)} changed on GitHub since the cached snapshot; refresh and reconcile before applying`);
    }

    let value = null;
    if (kind === 'singleSelect' && desired !== null && desired !== undefined) {
      if (typeof desired !== 'string') throw new Error(`${key}: ${name} must be a single-select option name or null`);
      const option = liveField.options?.find(candidate => candidate.name === desired);
      if (!option) throw new Error(`${key}: ${name} option ${JSON.stringify(desired)} is not present in the live project`);
      value = option.id;
    } else if (kind === 'iteration' && desired !== null && desired !== undefined) {
      value = typeof desired === 'object' ? desired.iterationId : null;
      if (!value) throw new Error(`${key}: Sprint must contain an iterationId from the project cache, or be null`);
    } else if ((kind === 'date' || kind === 'text') && desired !== null && desired !== undefined) {
      if (typeof desired !== 'string') throw new Error(`${key}: ${name} must be text or null`);
      value = desired;
    }
    changes.push({name, kind, fieldId: liveField.id, value, desired});
  }
  return {projectItemId: liveItem.id, projectChanges: changes};
}

async function applyProjectChanges(plan, projectId, liveProject) {
  for (const change of plan.projectChanges) {
    const args = ['project', 'item-edit', '--id', plan.projectItemId, '--project-id', projectId, '--field-id', change.fieldId];
    if (change.value === null) args.push('--clear');
    else if (change.kind === 'singleSelect') args.push('--single-select-option-id', change.value);
    else if (change.kind === 'iteration') args.push('--iteration-id', change.value);
    else if (change.kind === 'date') args.push('--date', change.value);
    else args.push('--text', change.value);
    await runGhCommand(args);
    const item = liveProject.items.find(candidate => candidate.id === plan.projectItemId);
    if (item) {
      const key = change.name.toLowerCase();
      if (change.desired === null || change.desired === undefined) delete item[key];
      else item[key] = change.desired;
    }
  }
}

function updateProjectCache(cache, liveProject, plans, updatedIssues) {
  for (const plan of plans) {
    const issue = updatedIssues.get(issueKey(plan.record.repository, plan.record.number));
    const item = liveProject.items.find(candidate => projectIssueKey(candidate) === issueKey(plan.record.repository.toLowerCase(), plan.record.number));
    if (!issue || !item) continue;
    item.title = issue.title;
    item.labels = labelsOf(issue);
    item.assignees = assigneesOf(issue);
    if (issue.milestone?.title) item.milestone = issue.milestone.title;
    else delete item.milestone;
    if (item.content) item.content = {...item.content, title: issue.title, body: issue.body, url: issue.html_url};
  }
  cache.project.fields = liveProject.fields;
  cache.project.items = liveProject.items;
  cache.project.fetchedAt = new Date().toISOString();
  cache.project.totalCount = liveProject.items.length;
  const itemByKey = new Map(cache.project.items.map(item => [projectIssueKey(item), item]).filter(([key]) => key));
  for (const record of cache.issues) {
    const item = itemByKey.get(issueKey(record.repository.toLowerCase(), record.number));
    record.projectItem = item ? Object.fromEntries(Object.entries(item).filter(([name]) => name !== 'content')) : null;
  }
  for (const plan of plans) if (plan.projectItemId) plan.record.projectItem = {
    ...plan.record.projectItem,
    id: plan.projectItemId,
  };
  cache.counts.projectItems = liveProject.items.length;
  cache.counts.projectIssuesMatched = cache.issues.filter(record => record.projectItem).length;
}

function refreshDerivedIssueFields(cache, updatedIssues) {
  const update = (item, issue) => {
    item.title = issue.title;
    item.labels = labelsOf(issue);
    item.assignees = assigneesOf(issue);
    if (issue.milestone?.title) item.milestone = issue.milestone.title;
    else delete item.milestone;
    if (item.content) item.content = {...item.content, title: issue.title, body: issue.body, url: issue.html_url};
  };
  for (const record of cache.issues) {
    const issue = updatedIssues.get(issueKey(record.repository, record.number));
    if (!issue) continue;
    if (record.projectItem) update(record.projectItem, issue);
  }
  for (const item of cache.project?.items ?? []) {
    const key = projectIssueKey(item);
    const issue = key ? updatedIssues.get(key) : null;
    if (issue) update(item, issue);
  }
}

function parseArgs(args) {
  const options = {issues: [], apply: false, allowState: false, syncRelations: false, replaceRelations: false, syncProject: false};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--apply') options.apply = true;
    else if (arg === '--all') options.all = true;
    else if (arg === '--confirm-all') options.confirmAll = true;
    else if (arg === '--allow-state') options.allowState = true;
    else if (arg === '--sync-relations') options.syncRelations = true;
    else if (arg === '--sync-project') options.syncProject = true;
    else if (arg === '--replace-relations') { options.syncRelations = true; options.replaceRelations = true; }
    else if (arg === '--issue') options.issues.push(args[++i]);
    else if (arg === '--cache') options.cache = args[++i];
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (options.help) return options;
  if (options.issues.some(value => !value || value.startsWith('--'))) throw new Error('--issue needs owner/repository#number');
  if (options.cache && options.cache.startsWith('--')) throw new Error('--cache needs a path');
  if (options.all && options.issues.length) throw new Error('Use either --all or --issue, not both');
  if (!options.all && !options.issues.length) throw new Error('Select at least one issue with --issue, or use --all --confirm-all');
  if (options.all && !options.confirmAll) throw new Error('--all requires --confirm-all because it may process hundreds of issues');
  if (options.confirmAll && !options.all) throw new Error('--confirm-all requires --all');
  return options;
}

function parseIssueSelector(value) {
  const match = value?.match(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9]\d*)$/);
  if (!match) throw new Error(`Invalid --issue value ${JSON.stringify(value)}; expected owner/repository#number`);
  return issueKey(match[1].toLowerCase(), Number(match[2]));
}

function validateRecord(record) {
  if (!record?.repository || !Number.isInteger(record.number) || !record.issue || record.issue.number !== record.number) {
    throw new Error('Invalid cache record identity');
  }
  for (const field of ['title', 'body', 'state', 'updated_at', 'labels', 'assignees', 'milestone']) {
    if (!Object.hasOwn(record.issue, field)) throw new Error(`${record.repository}#${record.number}: missing issue.${field} in cache`);
  }
  if (!Array.isArray(record.blockedBy) || !Array.isArray(record.subIssues)) {
    throw new Error(`${record.repository}#${record.number}: missing relationship arrays; run dump-github-issues first`);
  }
}

function planRelations(cached, current, recordByKey, replace) {
  const desiredBlockedBy = new Map(cached.blockedBy.map(entry => [summaryKey(entry), entry]));
  const desiredSubIssues = new Map(cached.subIssues.map(entry => [summaryKey(entry), entry]));
  const currentBlockedBy = new Map(current.blockedBy.map(entry => [summaryKey(entry), entry]));
  const currentSubIssues = new Map(current.subIssues.map(entry => [summaryKey(entry), entry]));
  const additions = [];
  const removals = [];
  for (const [key, summary] of desiredBlockedBy) if (!currentBlockedBy.has(key)) additions.push({kind: 'blockedBy', summary, record: recordByKey.get(key)});
  for (const [key, summary] of desiredSubIssues) if (!currentSubIssues.has(key)) additions.push({kind: 'subIssue', summary, record: recordByKey.get(key)});
  if (replace) {
    for (const [key, summary] of currentBlockedBy) if (!desiredBlockedBy.has(key)) removals.push({kind: 'blockedBy', summary, record: recordByKey.get(key)});
    for (const [key, summary] of currentSubIssues) if (!desiredSubIssues.has(key)) removals.push({kind: 'subIssue', summary, record: recordByKey.get(key)});
  }
  for (const entry of [...additions, ...removals]) {
    if (!entry.record?.issue?.id) throw new Error(`Relationship target ${summaryKey(entry.summary)} is absent from the local issue cache`);
  }
  return {additions, removals};
}

async function planRecord(record, recordByKey, options) {
  const repository = record.repository;
  const base = `repos/${repository}/issues/${record.number}`;
  const remote = await getJson(base);
  const issueDiff = diffIssue(record.issue, remote, {allowState: options.allowState});
  if (issueDiff.changed.length && remote.updated_at !== record.issue.updated_at) {
    throw new Error(`${repository}#${record.number} has changed remotely since the cache snapshot (cache ${record.issue.updated_at}; GitHub ${remote.updated_at}); refresh or reconcile it before applying`);
  }
  let relations = {additions: [], removals: []};
  if (options.syncRelations) {
    const [blockedBy, subIssues] = await Promise.all([
      getList(`${base}/dependencies/blocked_by`),
      getList(`${base}/sub_issues`),
    ]);
    relations = planRelations(record, {blockedBy, subIssues}, recordByKey, options.replaceRelations);
  }
  const projectPlan = options.syncProject
    ? planProjectFields(record, options.cacheData, options.liveProject)
    : {projectItemId: null, projectChanges: []};
  return {record, remote, issueDiff, relations, ...projectPlan};
}

function describePlan(plan, options) {
  const key = issueKey(plan.record.repository, plan.record.number);
  const fields = plan.issueDiff.changed.length ? plan.issueDiff.changed.join(', ') : 'no issue fields';
  const additions = plan.relations.additions.map(r => `add ${r.kind} ${summaryKey(r.summary)}`);
  const removals = plan.relations.removals.map(r => `remove ${r.kind} ${summaryKey(r.summary)}`);
  const relationText = [...additions, ...removals].join('; ') || (options.syncRelations ? 'relationships already match' : 'relationships untouched');
  const projectText = plan.projectChanges.length
    ? `project fields: ${plan.projectChanges.map(change => change.name).join(', ')}`
    : (options.syncProject ? (plan.projectItemId ? 'project fields already match' : 'no project item') : 'project fields untouched');
  console.log(`${options.apply ? 'APPLY' : 'DRY RUN'} ${key}: ${fields}; ${relationText}; ${projectText}`);
}

async function applyPlan(plan, projectId, liveProject) {
  const {record, issueDiff, relations} = plan;
  const base = `repos/${record.repository}/issues/${record.number}`;
  let savedIssue = plan.remote;
  if (issueDiff.changed.length) {
    const response = await request(base, {method: 'PATCH', body: issueDiff.payload});
    savedIssue = response.body;
  }
  for (const entry of relations.additions) {
    const targetId = entry.record.issue.id;
    if (entry.kind === 'blockedBy') {
      await request(`${base}/dependencies/blocked_by`, {method: 'POST', body: {issue_id: targetId}});
    } else {
      await request(`${base}/sub_issues`, {method: 'POST', body: {sub_issue_id: targetId}});
    }
  }
  for (const entry of relations.removals) {
    const targetId = entry.record.issue.id;
    if (entry.kind === 'blockedBy') {
      await request(`${base}/dependencies/blocked_by/${targetId}`, {method: 'DELETE'});
    } else {
      await request(`${base}/sub_issue`, {method: 'DELETE', body: {sub_issue_id: targetId}});
    }
  }
  if (plan.projectChanges.length) await applyProjectChanges(plan, projectId, liveProject);
  return savedIssue;
}

async function writeCache(cachePath, cache) {
  const temporary = `${cachePath}.${process.pid}.tmp`;
  try {
    await fs.writeFile(temporary, `${JSON.stringify(cache, null, 2)}\n`);
    await fs.rename(temporary, cachePath);
  } catch (error) {
    await fs.rm(temporary, {force: true});
    throw error;
  }
}

const help = `Usage:
  node scripts/sync-github-issues.mjs --issue owner/repository#number [--issue owner/repository#number ...] [options]
  node scripts/sync-github-issues.mjs --all --confirm-all [options]

Options:
  --apply                 Write differences to GitHub. Without this, run a dry-run.
  --allow-state           Include open/closed state changes (separate, explicit opt-in).
  --sync-relations        Add cached blocked-by and sub-issue relationships; never removes.
  --replace-relations     Also remove live relationships missing from cache; requires --apply.
  --sync-project          Preview cached Status, Agent, Sprint, dates, Workstream and Path changes.
  --cache <path>          Cache file (default github_issues/ai_engineer-issues.json).
  --all --confirm-all     Select the whole cache (network-intensive; use only intentionally).
  --help                  Print this help.

Issue comments and derived Project V2 fields are never written by this script.
Add --apply to write project fields; they require a full private project snapshot in the cache.
`;

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) { process.stdout.write(help); return; }
  const cachePath = path.resolve(root, options.cache ?? 'github_issues/ai_engineer-issues.json');
  const cache = JSON.parse(await fs.readFile(cachePath, 'utf8'));
  if (cache.schemaVersion !== 2 || !Array.isArray(cache.issues)) throw new Error('Unsupported or malformed issue cache schema');
  const recordByKey = new Map(cache.issues.map(record => [issueKey(record.repository, record.number), record]));
  const selectedKeys = options.all ? [...recordByKey.keys()] : options.issues.map(parseIssueSelector);
  const uniqueKeys = [...new Set(selectedKeys)];
  const records = uniqueKeys.map(key => {
    const record = recordByKey.get(key);
    if (!record) throw new Error(`${key} is not present in ${path.relative(root, cachePath)}`);
    validateRecord(record);
    return record;
  });
  if (options.all) log(`preflighting all ${records.length} cached issues at one REST request per second`);

  const liveProject = options.syncProject ? await fetchLiveProject(cache) : null;
  if (options.syncProject) {
    options.cacheData = cache;
    options.liveProject = liveProject;
  }

  // Preflight every selected record before the first write, so stale issue snapshots fail safely.
  const plans = [];
  for (const record of records) plans.push(await planRecord(record, recordByKey, options));
  for (const plan of plans) describePlan(plan, options);
  if (!options.apply) {
    console.log('Dry-run only. Add --apply to write the displayed differences.');
    return;
  }

  const updatedIssues = new Map();
  for (const plan of plans) {
    const saved = await applyPlan(plan, liveProject?.id, liveProject);
    updatedIssues.set(issueKey(plan.record.repository, plan.record.number), saved);
  }
  // Reflect completed issue updates in the cache so its updated_at baseline remains current.
  for (const plan of plans) {
    const key = issueKey(plan.record.repository, plan.record.number);
    const saved = updatedIssues.get(key);
    if (saved) plan.record.issue = saved;
    if (options.syncRelations) {
      const base = `repos/${plan.record.repository}/issues/${plan.record.number}`;
      const [blockedBy, subIssues] = await Promise.all([
        getList(`${base}/dependencies/blocked_by`),
        getList(`${base}/sub_issues`),
      ]);
      plan.record.blockedBy = blockedBy.map(entry => ({repository: entry.repository?.full_name ?? entry.repository_url?.replace('https://api.github.com/repos/', ''), number: entry.number, title: entry.title, state: entry.state, url: entry.html_url}));
      plan.record.subIssues = subIssues.map(entry => ({repository: entry.repository?.full_name ?? entry.repository_url?.replace('https://api.github.com/repos/', ''), number: entry.number, title: entry.title, state: entry.state, url: entry.html_url}));
    }
  }
  if (liveProject) updateProjectCache(cache, liveProject, plans, updatedIssues);
  refreshDerivedIssueFields(cache, updatedIssues);
  cache.generatedAt = new Date().toISOString();
  await writeCache(cachePath, cache);
  console.log(`Applied ${plans.length} selected issue record(s); updated the local cache${liveProject ? ' and refreshed the project snapshot' : ''}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => {
    process.stderr.write(`sync-github-issues: ${error.message}\n`);
    process.exitCode = 1;
  });
}
