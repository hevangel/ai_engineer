#!/usr/bin/env node
// Cache GitHub issues in the AI Engineer scope as one JSON file.
// Read-only: uses `gh api` (REST) and `gh project` (Projects v2) with the caller's credentials.
//
// Usage: node scripts/dump-github-issues.mjs [--full | --since <date>] [--repo owner/name] [--project 1]
//                                            [--owner hevangel] [--out github_issues/ai_engineer-issues.json]
//                                            [--skip-project] [--public-cache]
//
// Default run is incremental. Per repository it lists every issue (cheap: 100 per page), refetches only issues
// whose updated_at changed, refetches issues named in the repository events feed since the last sync (dependency
// and sub-issue edits do not change updated_at), and drops issues that were deleted or transferred away.
// Project fields are always read in full. --full rebuilds every record.
// --since <date> lists only issues updated at or after that date and refreshes the changed ones. It removes
// nothing and leaves the sync marker alone, so the next default run still checks events and deletions.
// The scope is --repo plus every repository holding an issue on project 1, unless --skip-project is given.
// --public-cache skips Project v2 and clears carried-forward Project v2 fields/items from the output.
// A failed run leaves the previous cache file untouched.
import {execFile} from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {promisify} from 'node:util';

const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const SCHEMA_VERSION = 2;
const CONCURRENCY = 6;
const PACE_MS = 100; // at most 10 REST requests per second, well under GitHub's 900 points/minute secondary guidance
const RATE_FLOOR = 100; // pause until reset when the core budget drops below this
const MAX_ATTEMPTS = 6;
const OVERLAP_MS = 5 * 60 * 1000; // re-read a little before the last sync to tolerate clock skew

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const log = message => process.stderr.write(`[dump] ${message}\n`);

// ---- HTTP layer -----------------------------------------------------------------------------------------------

// `gh api --include` prints the status line, headers and body; error responses are printed on stdout too.
export function parseResponse(text) {
  const separator = /\r?\n\r?\n/.exec(text);
  const head = separator ? text.slice(0, separator.index) : text;
  const bodyText = separator ? text.slice(separator.index + separator[0].length).trim() : '';
  const [statusLine, ...lines] = head.split(/\r?\n/);
  const headers = {};
  for (const line of lines) {
    const index = line.indexOf(':');
    if (index > 0) headers[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim();
  }
  let body = null;
  if (bodyText) {
    try {
      body = JSON.parse(bodyText);
    } catch {
      body = bodyText;
    }
  }
  return {status: Number(statusLine.split(' ')[1]), headers, body};
}

// Milliseconds to wait before retrying, or null when the response is not retryable.
export function retryDelay(response, attempt, now = Date.now()) {
  const {status, headers, body} = response;
  const message = typeof body === 'object' && body ? String(body.message ?? '') : '';
  const limited = status === 429 || (status === 403 && (headers['retry-after'] !== undefined ||
    headers['x-ratelimit-remaining'] === '0' || /rate limit/i.test(message)));
  if (limited) {
    if (headers['retry-after'] !== undefined) return Number(headers['retry-after']) * 1000 + 1000;
    if (headers['x-ratelimit-remaining'] === '0' && headers['x-ratelimit-reset'] !== undefined) {
      return Math.max(0, Number(headers['x-ratelimit-reset']) * 1000 - now) + 1000;
    }
    return Math.min(2 ** attempt * 1000, 120000); // secondary limit without timing headers
  }
  if (status >= 500) return Math.min(2 ** attempt * 1000, 60000);
  return null;
}

const rate = {remaining: null, resetMs: 0};
let nextSlot = 0;

async function pace() {
  const now = Date.now();
  const slot = Math.max(now, nextSlot);
  nextSlot = slot + PACE_MS;
  if (slot > now) await sleep(slot - now);
  if (rate.remaining !== null && rate.remaining < RATE_FLOOR && Date.now() < rate.resetMs) {
    const wait = rate.resetMs - Date.now() + 1000;
    log(`core budget at ${rate.remaining}; waiting ${Math.ceil(wait / 1000)}s for reset`);
    await sleep(wait);
    rate.remaining = null;
  }
}

// Returns the response for any HTTP status. Retries rate limits, server errors and network failures with backoff.
export async function request(endpoint) {
  for (let attempt = 1; ; attempt++) {
    await pace();
    let text;
    try {
      ({stdout: text} = await run('gh', ['api', '--include', endpoint], {maxBuffer: 512 * 1024 * 1024}));
    } catch (error) {
      if (!error.stdout) {
        if (attempt >= MAX_ATTEMPTS) throw new Error(`gh api ${endpoint} failed: ${error.stderr || error.message}`);
        const delay = Math.min(2 ** attempt * 1000, 60000);
        log(`${endpoint}: network error; retry ${attempt}/${MAX_ATTEMPTS - 1} in ${delay / 1000}s`);
        await sleep(delay);
        continue;
      }
      text = error.stdout;
    }
    const response = parseResponse(text);
    if (response.headers['x-ratelimit-remaining'] !== undefined) {
      rate.remaining = Number(response.headers['x-ratelimit-remaining']);
      rate.resetMs = Number(response.headers['x-ratelimit-reset'] ?? 0) * 1000;
    }
    if (response.status < 400) return response;
    const delay = retryDelay(response, attempt);
    if (delay === null || attempt >= MAX_ATTEMPTS) return response;
    log(`${endpoint}: HTTP ${response.status}; retry ${attempt}/${MAX_ATTEMPTS - 1} in ${Math.ceil(delay / 1000)}s`);
    await sleep(delay);
  }
}

async function body(endpoint) {
  const response = await request(endpoint);
  if (response.status >= 400) throw new Error(`${endpoint}: HTTP ${response.status} ${response.body?.message ?? ''}`.trim());
  return response.body;
}

// 404 means "no such resource" for this endpoint (for example, no parent issue); other errors propagate.
async function optionalBody(endpoint) {
  const response = await request(endpoint);
  if (response.status === 404) return null;
  if (response.status >= 400) throw new Error(`${endpoint}: HTTP ${response.status} ${response.body?.message ?? ''}`.trim());
  return response.body;
}

async function list(endpoint) {
  const separator = endpoint.includes('?') ? '&' : '?';
  const rows = [];
  for (let page = 1; ; page++) {
    const batch = await body(`${endpoint}${separator}per_page=100&page=${page}`);
    rows.push(...batch);
    if (batch.length < 100) return rows;
  }
}

// ---- Planning (pure, unit-tested) -----------------------------------------------------------------------------

// listed: Map number -> issue from the repository list; previous: Map number -> cached record;
// eventNumbers: Set of numbers named by repository events since the last sync;
// removeMissing: false for a date-filtered list, which cannot show whether a cached issue still exists.
export function planRepository({listed, previous, eventNumbers = new Set(), removeMissing = true}) {
  const refresh = [];
  for (const [number, issue] of listed) {
    const cached = previous.get(number);
    if (!cached || cached.issue.updated_at !== issue.updated_at || eventNumbers.has(number)) refresh.push(number);
  }
  const removed = removeMissing ? [...previous.keys()].filter(number => !listed.has(number)) : [];
  const carried = [...previous.keys()].filter(number => !refresh.includes(number) && !removed.includes(number));
  return {refresh, removed, carried};
}

// ---- Issue records --------------------------------------------------------------------------------------------

const summary = entry => ({
  repository: entry.repository?.full_name ?? entry.repository_url?.replace('https://api.github.com/repos/', ''),
  number: entry.number,
  title: entry.title,
  state: entry.state,
  url: entry.html_url,
});

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({length: limit}, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  }));
  return results;
}

async function enrich(repository, issue) {
  const base = `repos/${repository}/issues/${issue.number}`;
  const [comments, blockedBy, blocking, subIssues, parent] = await Promise.all([
    issue.comments > 0 ? list(`${base}/comments`) : [],
    list(`${base}/dependencies/blocked_by`),
    list(`${base}/dependencies/blocking`),
    list(`${base}/sub_issues`),
    optionalBody(`${base}/parent`),
  ]);
  return {
    repository,
    number: issue.number,
    issue,
    comments,
    blockedBy: blockedBy.map(summary),
    blocking: blocking.map(summary),
    subIssues: subIssues.map(summary),
    parent: parent ? summary(parent) : null,
    projectItem: null,
  };
}

// Issue numbers named by repository events newer than `since`. The feed is newest first, so reading stops early.
async function eventNumbers(repository, since) {
  const numbers = new Set();
  const cutoff = Date.parse(since);
  for (let page = 1; ; page++) {
    const batch = await body(`repos/${repository}/issues/events?per_page=100&page=${page}`);
    for (const event of batch) {
      if (Date.parse(event.created_at) < cutoff) return numbers;
      if (event.issue?.number) numbers.add(event.issue.number);
    }
    if (batch.length < 100) return numbers;
  }
}

// Returns {records, stats}. `previous` is the cached record list for this repository, or null for a full read.
// eventSince: default runs; reads the events feed. listSince: --since runs; lists only issues updated after it.
async function refreshRepository(repository, previous, {eventSince = null, listSince = null} = {}) {
  const filtered = listSince !== null;
  const endpoint = `repos/${repository}/issues?state=all` +
    (filtered ? `&since=${encodeURIComponent(listSince)}` : '');
  const listedAll = await list(endpoint);
  const listed = new Map();
  let pullRequestsExcluded = 0;
  for (const issue of listedAll) {
    if (issue.pull_request) pullRequestsExcluded++;
    else listed.set(issue.number, issue);
  }

  const prior = new Map((previous ?? []).map(record => [record.number, record]));
  const mode = filtered ? 'filtered' : previous && eventSince ? 'incremental' : 'full';
  let plan;
  if (mode === 'full') {
    plan = {
      refresh: [...listed.keys()],
      removed: [...prior.keys()].filter(number => !listed.has(number)),
      carried: [],
    };
  } else {
    const events = mode === 'incremental' ? await eventNumbers(repository, eventSince) : new Set();
    plan = planRepository({listed, previous: prior, eventNumbers: events, removeMissing: !filtered});
  }

  const refreshed = await mapLimit(plan.refresh, CONCURRENCY, number => enrich(repository, listed.get(number)));
  const carried = plan.carried.map(number => prior.get(number));
  return {
    records: [...refreshed, ...carried],
    stats: {
      mode,
      listedSince: filtered ? listSince : null,
      refreshed: refreshed.length,
      carried: carried.length,
      removed: plan.removed.length,
      pullRequestsExcluded: filtered ? null : pullRequestsExcluded, // a filtered list cannot count all pull requests
    },
  };
}

// ---- Project --------------------------------------------------------------------------------------------------

async function fetchProject(owner, projectNumber) {
  const cli = async cmdArgs => JSON.parse((await run('gh', cmdArgs, {maxBuffer: 512 * 1024 * 1024})).stdout);
  const fields = await cli(['project', 'field-list', projectNumber, '--owner', owner, '--format', 'json', '--limit', '1000']);
  const items = await cli(['project', 'item-list', projectNumber, '--owner', owner, '--format', 'json', '--limit', '10000']);
  return {
    owner,
    number: Number(projectNumber),
    fetchedAt: new Date().toISOString(),
    fields: fields.fields,
    totalCount: items.totalCount,
    items: items.items,
  };
}

// ---- Main -----------------------------------------------------------------------------------------------------

// Repositories that hold issues the page tracks (hardware catalog and software titles).
async function trackedRepositories() {
  const repos = new Set();
  for (const file of ['data/catalog.json', 'data/software.json']) {
    const data = JSON.parse(await fs.readFile(path.join(root, file), 'utf8'));
    for (const entry of data.entries) if (entry.issue?.repo) repos.add(entry.issue.repo);
  }
  return [...repos];
}

async function readPrevious(file) {
  try {
    const cache = JSON.parse(await fs.readFile(file, 'utf8'));
    return cache.schemaVersion === SCHEMA_VERSION ? cache : null;
  } catch {
    return null;
  }
}

async function main() {
  const args = process.argv.slice(2);
  const flag = name => args.includes(name);
  const option = (name, fallback) => {
    if (!args.includes(name)) return fallback;
    const value = args[args.indexOf(name) + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${name} needs a value`);
    return value;
  };
  const syncConfig = JSON.parse(await fs.readFile(path.join(root, 'data/sync.json'), 'utf8'));

  // --repo may be repeated; the default scope is the AI Engineer repository plus every repository tracked by the page.
  const repoOptions = args.flatMap((arg, index) => {
    if (arg !== '--repo') return [];
    if (!args[index + 1] || args[index + 1].startsWith('--')) throw new Error('--repo needs owner/name');
    return [args[index + 1]];
  });
  const repoDefaults = repoOptions.length ? repoOptions : ['hevangel/ai_engineer'];
  const trackedRepos = await trackedRepositories();
  const projectNumber = option('--project', '1');
  const owner = option('--owner', syncConfig.githubOwner);
  const out = path.resolve(root, option('--out', 'github_issues/ai_engineer-issues.json'));
  const skipProject = flag('--skip-project');
  const publicCache = flag('--public-cache');
  const full = flag('--full');
  const sinceOption = args.includes('--since') ? option('--since') : null;
  if (full && sinceOption !== null) throw new Error('--full and --since cannot be combined');
  const sinceMs = sinceOption === null ? null : Date.parse(sinceOption);
  if (sinceOption !== null && Number.isNaN(sinceMs)) throw new Error(`--since needs a date or timestamp, got "${sinceOption}"`);
  const listFilter = sinceMs === null ? null : new Date(sinceMs).toISOString();

  const startedAt = new Date().toISOString();
  const previous = full ? null : await readPrevious(out);

  let project;
  if (publicCache && !skipProject) {
    throw new Error('--public-cache requires --skip-project');
  }
  if (!skipProject) {
    project = await fetchProject(owner, projectNumber);
  } else if (!publicCache && previous && previous.project && !previous.project.skipped) {
    project = previous.project; // carry forward the last fetched project block
  } else {
    project = {skipped: true, reason: publicCache
      ? '--public-cache: Project v2 data omitted'
      : '--skip-project: project fields not fetched'};
  }

  const projectIssueRepos = project.skipped ? [] : project.items
    .filter(item => item.content?.type === 'Issue')
    .map(item => item.content.repository);
  const previousRepos = project.skipped && previous ? previous.repositories : [];
  const repositories = [...new Set([...repoDefaults, ...trackedRepos, ...projectIssueRepos, ...previousRepos])].sort();

  const sync = {};
  const records = [];
  const stats = {};
  for (const repository of repositories) {
    const syncedAt = previous?.sync?.[repository] ?? null;
    const eventSince = syncedAt ? new Date(Date.parse(syncedAt) - OVERLAP_MS).toISOString() : null;
    const prior = previous ? previous.issues.filter(record => record.repository === repository) : null;
    const listSince = listFilter && syncedAt && prior ? listFilter : null;
    if (listFilter && !listSince) log(`${repository}: no sync record; reading in full`);

    const {records: refreshed, stats: repoStats} = await refreshRepository(repository, prior, {eventSince, listSince});
    if (repoStats.pullRequestsExcluded === null) {
      repoStats.pullRequestsExcluded = previous?.stats?.[repository]?.pullRequestsExcluded ?? 0;
    }
    records.push(...refreshed);
    stats[repository] = repoStats;
    // A date-filtered run must not advance the marker: events since the old marker are still unchecked.
    sync[repository] = listSince ? syncedAt : startedAt;
    log(`${repository}: ${repoStats.mode}${repoStats.listedSince ? ` since ${repoStats.listedSince}` : ''}; ` +
      `refreshed ${repoStats.refreshed}, carried ${repoStats.carried}, removed ${repoStats.removed}`);
  }

  // Project items are read in full each run; attach them to every record, including carried-forward ones.
  const itemByKey = new Map();
  if (!project.skipped) {
    for (const item of project.items) {
      if (item.content?.type === 'Issue') itemByKey.set(`${item.content.repository}#${item.content.number}`, item);
    }
  }
  for (const record of records) {
    const item = itemByKey.get(`${record.repository}#${record.number}`) ?? null;
    record.projectItem = item ? Object.fromEntries(Object.entries(item).filter(([key]) => key !== 'content')) : null;
  }
  records.sort((a, b) => a.repository.localeCompare(b.repository) || a.number - b.number);

  const pullRequestsExcluded = Object.values(stats).reduce((sum, s) => sum + s.pullRequestsExcluded, 0);
  const cache = {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: startedAt,
    sync,
    source: {
      issues: 'gh api repos/{owner}/{repo}/issues (+ events, comments, dependencies, sub_issues, parent)',
      project: project.skipped ? null : `gh project item-list ${projectNumber} --owner ${owner}`,
    },
    repositories,
    counts: {
      issues: records.length,
      pullRequestsExcluded,
      projectItems: project.skipped ? null : project.items.length,
      projectIssuesMatched: records.filter(record => record.projectItem).length,
    },
    stats,
    project,
    issues: records,
  };

  const temp = `${out}.tmp`;
  try {
    await fs.mkdir(path.dirname(out), {recursive: true});
    await fs.writeFile(temp, JSON.stringify(cache, null, 2) + '\n');
    await fs.rename(temp, out);
  } catch (error) {
    await fs.rm(temp, {force: true});
    throw error;
  }
  console.log(`Cached ${records.length} issues from ${repositories.length} repositories` +
    (project.skipped ? ' (project fields skipped)' : ` with ${project.items.length} project items`) +
    ` into ${path.relative(root, out)}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch(error => {
    process.stderr.write(`dump-github-issues: ${error.message}\n`);
    process.exitCode = 1;
  });
}
