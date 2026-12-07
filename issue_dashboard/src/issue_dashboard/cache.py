"""Read and query the local GitHub issue snapshot."""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from pathlib import Path
from threading import RLock
from typing import Any


def repository_root() -> Path:
    return Path(__file__).resolve().parents[3]


def default_cache_path() -> Path:
    configured = os.environ.get("AI_ENGINEER_ISSUE_CACHE")
    if configured:
        return Path(configured).expanduser().resolve()
    return repository_root() / "github_issues" / "ai_engineer-issues.json"


@dataclass(frozen=True)
class IssueQuery:
    query: str = ""
    repository: str = ""
    state: str = "all"
    label: str = ""
    status: str = ""
    workstream: str = ""
    agent: str = ""
    offset: int = 0
    limit: int = 50


class IssueCache:
    """A small mtime-aware reader; it never writes to the cache."""

    def __init__(self, path: Path | None = None) -> None:
        self.path = (path or default_cache_path()).expanduser().resolve()
        self._lock = RLock()
        self._mtime_ns: int | None = None
        self._snapshot: dict[str, Any] | None = None

    def snapshot(self) -> dict[str, Any]:
        try:
            mtime_ns = self.path.stat().st_mtime_ns
        except FileNotFoundError as exc:
            raise FileNotFoundError(
                f"Issue cache not found: {self.path}. Run scripts/dump-github-issues.mjs first."
            ) from exc
        with self._lock:
            if self._snapshot is None or self._mtime_ns != mtime_ns:
                with self.path.open("r", encoding="utf-8") as cache_file:
                    loaded = json.load(cache_file)
                if not isinstance(loaded, dict) or not isinstance(loaded.get("issues"), list):
                    raise ValueError(f"Malformed issue cache: {self.path}")
                self._snapshot = loaded
                self._mtime_ns = mtime_ns
            return self._snapshot

    @staticmethod
    def _field(item: dict[str, Any] | None, name: str) -> Any:
        if not item:
            return None
        return item.get(name.lower())

    @staticmethod
    def _issue_search_text(record: dict[str, Any]) -> str:
        issue = record.get("issue") or {}
        parts = [
            record.get("repository", ""),
            str(record.get("number", "")),
            issue.get("title", ""),
            issue.get("body", ""),
            " ".join(IssueCache._label_names(issue.get("labels"))),
        ]
        return " ".join(str(part) for part in parts if part).casefold()

    @staticmethod
    def _label_names(labels: Any) -> list[str]:
        if not isinstance(labels, list):
            return []
        return [
            label if isinstance(label, str) else str(label.get("name", ""))
            for label in labels
            if isinstance(label, (str, dict))
        ]

    @staticmethod
    def _assignee_names(assignees: Any) -> list[str]:
        if not isinstance(assignees, list):
            return []
        return [
            assignee if isinstance(assignee, str) else str(assignee.get("login", ""))
            for assignee in assignees
            if isinstance(assignee, (str, dict))
        ]

    def summary(self) -> dict[str, Any]:
        cache = self.snapshot()
        repositories = sorted({str(record.get("repository", "")) for record in cache["issues"] if record.get("repository")})
        return {
            "generatedAt": cache.get("generatedAt"),
            "counts": cache.get("counts", {}),
            "repositories": repositories,
            "projectAvailable": bool(cache.get("project") and not cache["project"].get("skipped")),
            "cachePath": str(self.path),
        }

    def filter_options(self) -> dict[str, list[str]]:
        cache = self.snapshot()
        statuses: set[str] = set()
        workstreams: set[str] = set()
        agents: set[str] = set()
        labels: set[str] = set()
        for record in cache["issues"]:
            item = record.get("projectItem")
            status = self._field(item, "Status")
            workstream = self._field(item, "Workstream")
            agent = self._field(item, "Agent")
            if status:
                statuses.add(str(status))
            if workstream:
                workstreams.add(str(workstream))
            if agent:
                agents.add(str(agent))
            labels.update(self._label_names((record.get("issue") or {}).get("labels")))
        return {
            "statuses": sorted(statuses, key=str.casefold),
            "workstreams": sorted(workstreams, key=str.casefold),
            "agents": sorted(agents, key=str.casefold),
            "labels": sorted(labels, key=str.casefold),
        }

    def search(self, query: IssueQuery) -> dict[str, Any]:
        cache = self.snapshot()
        needle = query.query.strip().casefold()
        repository_filter = query.repository.strip().casefold()
        label_filter = query.label.strip().casefold()
        status_filter = query.status.strip().casefold()
        workstream_filter = query.workstream.strip().casefold()
        agent_filter = query.agent.strip().casefold()
        rows: list[dict[str, Any]] = []

        for record in cache["issues"]:
            issue = record.get("issue") or {}
            state = str(issue.get("state", "open")).casefold()
            if query.state != "all" and state != query.state.casefold():
                continue
            repository = str(record.get("repository", ""))
            if repository_filter and repository.casefold() != repository_filter:
                continue
            labels = self._label_names(issue.get("labels"))
            if label_filter and label_filter not in {label.casefold() for label in labels}:
                continue
            project_item = record.get("projectItem")
            if status_filter and str(self._field(project_item, "Status") or "").casefold() != status_filter:
                continue
            if workstream_filter and str(self._field(project_item, "Workstream") or "").casefold() != workstream_filter:
                continue
            if agent_filter and str(self._field(project_item, "Agent") or "").casefold() != agent_filter:
                continue
            if needle and needle not in self._issue_search_text(record):
                continue

            rows.append(self._list_row(record, issue, labels))

        rows.sort(key=lambda row: (row["updatedAt"] or "", row["repository"], row["number"]), reverse=True)
        total = len(rows)
        start = max(0, query.offset)
        page_size = min(200, max(1, query.limit))
        return {"total": total, "offset": start, "limit": page_size, "items": rows[start : start + page_size]}

    @staticmethod
    def _list_row(record: dict[str, Any], issue: dict[str, Any], labels: list[str]) -> dict[str, Any]:
        project_item = record.get("projectItem") or {}
        body = issue.get("body") or ""
        return {
            "repository": record.get("repository", ""),
            "number": record.get("number"),
            "title": issue.get("title", ""),
            "state": issue.get("state", "open"),
            "stateReason": issue.get("state_reason"),
            "url": issue.get("html_url", ""),
            "createdAt": issue.get("created_at"),
            "updatedAt": issue.get("updated_at"),
            "labels": labels,
            "assignees": IssueCache._assignee_names(issue.get("assignees")),
            "bodyPreview": body[:360],
            "status": IssueCache._field(project_item, "Status"),
            "workstream": IssueCache._field(project_item, "Workstream"),
            "agent": IssueCache._field(project_item, "Agent"),
            "path": IssueCache._field(project_item, "Path"),
        }

    def get_issue(self, repository: str, number: int) -> dict[str, Any] | None:
        target = repository.strip().casefold()
        for record in self.snapshot()["issues"]:
            if str(record.get("repository", "")).casefold() == target and record.get("number") == number:
                return record
        return None

    def project_fields(self) -> dict[str, Any]:
        project = self.snapshot().get("project")
        if not project or project.get("skipped"):
            return {"available": False, "fields": [], "items": []}
        return {
            "available": True,
            "owner": project.get("owner"),
            "number": project.get("number"),
            "fetchedAt": project.get("fetchedAt"),
            "fields": project.get("fields", []),
            "items": [
                {
                    key: value
                    for key, value in item.items()
                    if key != "content"
                }
                for item in project.get("items", [])
                if item.get("content", {}).get("type") == "DraftIssue"
            ],
        }
