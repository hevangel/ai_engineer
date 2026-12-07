"""MCP tools backed by the same local, read-only issue cache service."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from mcp.server.fastmcp import FastMCP

from .cache import IssueCache, IssueQuery


def create_mcp(cache_path: Path | None = None) -> FastMCP:
    cache = IssueCache(cache_path)
    server = FastMCP("ai-engineer-issue-cache")

    @server.tool()
    def get_cache_summary() -> dict[str, Any]:
        """Return snapshot time, issue counts, repositories and project-cache availability."""
        return cache.summary()

    @server.tool()
    def search_issues(
        query: str = "",
        repository: str = "",
        state: str = "all",
        label: str = "",
        status: str = "",
        workstream: str = "",
        agent: str = "",
        offset: int = 0,
        limit: int = 50,
    ) -> dict[str, Any]:
        """Search cached issues by text and common issue/project fields. Limit is capped at 200."""
        normalized_state = state if state in {"all", "open", "closed"} else "all"
        return cache.search(
            IssueQuery(
                query=query,
                repository=repository,
                state=normalized_state,
                label=label,
                status=status,
                workstream=workstream,
                agent=agent,
                offset=max(0, offset),
                limit=limit,
            )
        )

    @server.tool()
    def get_issue(repository: str, number: int) -> dict[str, Any]:
        """Return the complete cached record for an issue such as hevangel/ai_hw_engineer#435."""
        record = cache.get_issue(repository, number)
        if record is None:
            return {"found": False, "repository": repository, "number": number}
        return {"found": True, "record": record}

    @server.tool()
    def get_project_fields() -> dict[str, Any]:
        """Return cached project field definitions and draft items, if the private project snapshot exists."""
        return cache.project_fields()

    return server


def run_mcp(cache_path: Path | None = None) -> None:
    create_mcp(cache_path).run(transport="stdio")
