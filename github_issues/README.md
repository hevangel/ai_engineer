# GitHub issue cache

`ai_engineer-issues.json` is a local JSON copy of the GitHub issues in the AI Engineer scope, written by `node scripts/dump-github-issues.mjs`. It is a read-only snapshot for review and offline search; GitHub stays the source of truth. Regenerate it rather than editing it by hand.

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
node scripts/dump-github-issues.mjs                 # issues, comments, dependencies and project fields
node scripts/dump-github-issues.mjs --skip-project  # issues and dependencies only; project block marked skipped
```

Requires `gh` with access to the repositories and, for project fields, the `project` scope on the owner. A failed run leaves the existing file untouched. Each run replaces the whole file and updates `generatedAt`.

## Privacy

The repository is public, but the AI Engineer project is private. Project field values are private project data. Commit a regenerated file that includes `project` only after the owner approves that publication.
