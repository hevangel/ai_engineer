# GitHub issue cache

`ai_engineer-issues.json` is a local JSON copy of the GitHub issues in the AI Engineer scope, written by `node scripts/dump-github-issues.mjs`. It is a snapshot for review and offline search; GitHub stays the source of truth. The dump command only reads GitHub. To intentionally push supported issue fields from a reviewed cache record, use `node scripts/sync-github-issues.mjs`; it defaults to dry-run and needs `--apply` to write.

## Contents

- `repositories`: the repositories in scope. Always `hevangel/ai_engineer`, plus every repository holding an issue on [project 1](https://github.com/users/hevangel/projects/1) when project fields are fetched.
- `counts`: issue, pull-request-excluded and project-item totals.
- `project`: Projects v2 fields (`fields`) and every item (`items`) with its custom field values, or `{"skipped": true}` when the run used `--skip-project`.
- `issues[]`, one per issue, sorted by repository and number:
  - `issue`: the complete REST issue object, including title, body, state, state reason, labels, assignees, milestone, issue type, timestamps, reactions and counts.
  - `comments`: every comment on the issue.
  - `blockedBy` / `blocking`: native GitHub blocked-by relationships, with repository, number, title, state and URL.
  - `subIssues` / `parent`: native sub-issue hierarchy.
  - `projectItem`: the issue's project item with all field values (Status, Path, Start date, Agent, Workstream, Sprint and others), or `null`.

Pull requests are excluded. Draft project items, which are not issues, appear only in `project.items`.

## Regenerate

```sh
node scripts/dump-github-issues.mjs                 # incremental: changed issues, plus project fields
node scripts/dump-github-issues.mjs --full          # rebuild every record
node scripts/dump-github-issues.mjs --since 2026-11-20  # refresh issues updated on or after a date
node scripts/dump-github-issues.mjs --skip-project  # no project fetch; keeps the last project block
node scripts/dump-github-issues.mjs --skip-project --public-cache  # omit and clear Projects v2 fields
```

Requires `gh` with access to the repositories and, for project fields, the `project` scope on the owner.

**Incremental by default.** Each run lists every issue in each repository (cheap: 100 per page), then refetches only:
- issues whose `updated_at` changed or that are new;
- issues named in the repository events feed since the last sync. Dependency and sub-issue edits do not change `updated_at`, so the events feed is the only reliable signal for them;
- nothing else. Unchanged records carry forward, and issues deleted or transferred away are removed.

Each repository's last sync time is in `sync`. A repository with no recorded sync is read in full.

**`--since <date>`.** The run lists only issues whose `updated_at` is at or after the date, and refreshes the changed ones. Cached issues outside that window are kept as they are. A filtered run cannot see deletions or transfers, so it removes nothing, and it leaves the repository's `sync` time unchanged. The next default run therefore still checks the events feed and removes deleted issues. `--since` cannot be combined with `--full`. Project fields are always read in full. A `--full` run is needed only after a schema change or to rebuild from scratch. `stats` reports refreshed, carried and removed counts per repository.

**`--public-cache`.** Use with `--skip-project` to avoid Project v2 API access and explicitly remove any previously cached project fields and project items from the output. The automated GitHub Actions sync uses this mode before proposing a cache update, so it cannot carry private Project v2 data into its pull request. Ordinary `--skip-project` retains the prior project block for local workflows.

**Rate limits.** Requests are paced to at most 10 per second. The script reads `x-ratelimit-remaining` and waits for the reset when the core budget falls below 100. It retries 429s, rate-limited 403s and 5xx responses with `Retry-After`, the reset time or exponential backoff, up to six attempts. A failed run leaves the existing file untouched. Each run replaces the file atomically and updates `generatedAt`.

## Push selected cache changes

```sh
node scripts/sync-github-issues.mjs --issue hevangel/ai_hw_engineer#435
node scripts/sync-github-issues.mjs --issue hevangel/ai_hw_engineer#435 --apply
node scripts/sync-github-issues.mjs --issue hevangel/ai_hw_engineer#435 --sync-project
node scripts/sync-github-issues.mjs --issue hevangel/ai_hw_engineer#435 --sync-project --apply
```

The push tool selects one or more issues explicitly. `--all --confirm-all` is available for intentional bulk reconciliation, but can take a long time. It checks the cached `updated_at` against GitHub for every selected issue before the first write; a changed issue stops the run so you can refresh and reconcile the cache. Apply mode writes changed title, body, labels, assignees and milestone. State changes require `--allow-state`. It sends at most one REST request per second, honors rate-limit reset and retry headers, and retries transient failures. After a fully successful apply, it refreshes the corresponding issue records in the local cache; a partial failure leaves the cache untouched, so refresh it from GitHub before retrying.

Relationship writes are separate opt-ins: `--sync-relations` adds cached blocked-by and sub-issue relationships; it does not remove anything. `--replace-relations` also removes live relationships absent from the cache and requires `--apply`.

Project custom fields are another opt-in: `--sync-project` previews `Status`, `Agent`, `Sprint`, `Start date`, `End date`, `Workstream` and `Path`; add `--apply` to write them. It requires a full private project snapshot from the normal dump, plus `gh` access to the project. Edit the selected issue's `projectItem` values; the full `project.items` copy is the saved baseline. Before writing, the script reads the live project and aborts if a targeted field changed since that baseline. On success it refreshes the cached project snapshot. Built-in fields such as Title, Labels, Assignees and Milestone follow the corresponding issue fields; computed fields, comments and unrelated project fields are never written. `--public-cache` deliberately removes the project snapshot, so run a normal dump before using `--sync-project`. Keep the cache's `project` block private as described below.

## Privacy

The repository is public, but the AI Engineer project is private. Project field values are private project data. The owner has approved publishing these project fields in this public cache, and the GitHub project is public only to the extent the owner chooses.
