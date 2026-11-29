#!/usr/bin/env node
// Cache every GitHub issue in the AI Engineer scope as one JSON file.
// Read-only: uses `gh api` (REST) and `gh project` (Projects v2) with the caller's credentials.
// Usage: node scripts/dump-github-issues.mjs [--repo owner/name] [--project 1] [--owner hevangel]
//                                            [--out github_issues/ai_engineer-issues.json] [--skip-project]
// The scope is --repo plus every repository holding an issue on project 1, unless --skip-project is given.
// A failed run leaves the previous cache file untouched.
import {execFile} from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const syncConfig = JSON.parse(await fs.readFile(path.join(root, 'data/sync.json'), 'utf8'));
const args = process.argv.slice(2);
const flag = name => args.includes(name);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);

const repo = option('--repo', 'hevangel/ai_engineer');
const projectNumber = option('--project', '1');
const owner = option('--owner', syncConfig.githubOwner);
const out = path.join(root, option('--out', 'github_issues/ai_engineer-issues.json'));
const skipProject = flag('--skip-project');
const concurrency = 6;

const cli = async (cmd, cmdArgs, maxBuffer = 512 * 1024 * 1024) => {
  const {stdout} = await run(cmd, cmdArgs, {maxBuffer});
  return JSON.parse(stdout);
};
const api = endpoint => cli('gh', ['api', endpoint]);

// REST list endpoints are paged manually: `gh api --paginate` output is not a single JSON value for arrays.
async function list(endpoint) {
  const sep = endpoint.includes('?') ? '&' : '?';
  const rows = [];
  for (let page = 1; ; page++) {
    const batch = await api(`${endpoint}${sep}per_page=100&page=${page}`);
    rows.push(...batch);
    if (batch.length < 100) return rows;
  }
}

// Returns null only for GitHub's documented 404 "no parent issue" answer; every other failure propagates.
async function optional(endpoint) {
  try {
    return await api(endpoint);
  } catch (error) {
    if (/HTTP 404/.test(String(error.stderr || error.message))) return null;
    throw error;
  }
}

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

// Projects v2 data (custom fields and items) comes through the gh CLI's GraphQL path.
async function fetchProject() {
  const fields = await cli('gh', ['project', 'field-list', projectNumber, '--owner', owner, '--format', 'json', '--limit', '1000']);
  const items = await cli('gh', ['project', 'item-list', projectNumber, '--owner', owner, '--format', 'json', '--limit', '10000']);
  return {
    owner,
    number: Number(projectNumber),
    fetchedAt: new Date().toISOString(),
    fields: fields.fields,
    totalCount: items.totalCount,
    items: items.items,
  };
}

const issueKey = (repository, number) => `${repository}#${number}`;
const repoOf = entry => entry.repository?.full_name ?? entry.repository_url?.replace('https://api.github.com/repos/', '');
const summary = entry => ({repository: repoOf(entry), number: entry.number, title: entry.title, state: entry.state, url: entry.html_url});

async function dumpRepository(repository) {
  const all = await list(`repos/${repository}/issues?state=all`);
  const issues = all.filter(issue => !issue.pull_request);
  return {pullRequestsExcluded: all.length - issues.length, issues: await mapLimit(issues, concurrency, async issue => {
    const base = `repos/${repository}/issues/${issue.number}`;
    const [comments, blockedBy, blocking, subIssues, parent] = await Promise.all([
      issue.comments > 0 ? list(`${base}/comments`) : [],
      list(`${base}/dependencies/blocked_by`),
      list(`${base}/dependencies/blocking`),
      list(`${base}/sub_issues`),
      optional(`${base}/parent`),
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
    };
  })};
}

const generatedAt = new Date().toISOString();
const project = skipProject ? null : await fetchProject();
const projectIssueRepos = project
  ? project.items.filter(item => item.content?.type === 'Issue').map(item => item.content.repository)
  : [];
const repositories = [...new Set([repo, ...projectIssueRepos])].sort();

const records = [];
let pullRequestsExcluded = 0;
for (const repository of repositories) {
  const dump = await dumpRepository(repository);
  pullRequestsExcluded += dump.pullRequestsExcluded;
  records.push(...dump.issues);
}

// Attach each project item to its issue, keeping every field value; draft items stay in project.items only.
const itemByKey = new Map();
if (project) {
  for (const item of project.items) {
    if (item.content?.type === 'Issue') itemByKey.set(issueKey(item.content.repository, item.content.number), item);
  }
}
for (const record of records) {
  const item = itemByKey.get(issueKey(record.repository, record.number)) ?? null;
  record.projectItem = item ? Object.fromEntries(Object.entries(item).filter(([key]) => key !== 'content')) : null;
}
records.sort((a, b) => a.repository.localeCompare(b.repository) || a.number - b.number);

const cache = {
  schemaVersion: 1,
  generatedAt,
  source: {
    issues: 'gh api repos/{owner}/{repo}/issues (+ comments, dependencies, sub_issues, parent)',
    project: project ? `gh project item-list ${projectNumber} --owner ${owner}` : null,
  },
  repositories,
  counts: {
    issues: records.length,
    pullRequestsExcluded,
    projectItems: project ? project.items.length : null,
    projectIssuesMatched: records.filter(record => record.projectItem).length,
  },
  project: project ?? {skipped: true, reason: '--skip-project: project fields not fetched'},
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
  (project ? ` with ${project.items.length} project items` : ' (project fields skipped)') +
  ` into ${path.relative(root, out)}`);
