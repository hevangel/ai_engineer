"""Command-line entry point for the issue dashboard, cache queries and MCP server."""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Sequence

from .cache import IssueCache, IssueQuery


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="issue-dashboard", description="Browse the local GitHub issue cache.")
    parser.add_argument("--cache", type=Path, help="Issue cache JSON path (defaults to github_issues/ai_engineer-issues.json)")
    commands = parser.add_subparsers(dest="command", required=True)

    serve = commands.add_parser("serve", help="Run the local browser dashboard and JSON API")
    serve.add_argument("--host", default="127.0.0.1", help="Bind address; default is localhost only")
    serve.add_argument("--port", type=int, default=8787)

    listing = commands.add_parser("list", help="Search issue summaries")
    listing.add_argument("--query", default="")
    listing.add_argument("--repository", default="")
    listing.add_argument("--state", choices=("all", "open", "closed"), default="all")
    listing.add_argument("--label", default="")
    listing.add_argument("--status", default="")
    listing.add_argument("--workstream", default="")
    listing.add_argument("--agent", default="")
    listing.add_argument("--offset", type=int, default=0)
    listing.add_argument("--limit", type=int, default=30)
    listing.add_argument("--json", action="store_true", help="Print machine-readable JSON")

    get = commands.add_parser("get", help="Show one full cached issue record")
    get.add_argument("repository", help="Repository, e.g. hevangel/ai_hw_engineer")
    get.add_argument("number", type=int)

    commands.add_parser("summary", help="Show cache counts and freshness")
    commands.add_parser("mcp", help="Run the MCP stdio server")
    return parser


def _print_rows(payload: dict) -> None:
    print(f"{payload['total']} issue(s) · showing {len(payload['items'])} · offset {payload['offset']}")
    for item in payload["items"]:
        labels = ", ".join(item["labels"][:3])
        details = " · ".join(value for value in (item.get("status"), item.get("workstream"), labels) if value)
        print(f"{item['repository']}#{item['number']} [{item['state']}] {item['title']}")
        if details:
            print(f"  {details}")


def main(argv: Sequence[str] | None = None) -> None:
    args = _parser().parse_args(argv)
    cache = IssueCache(args.cache)
    if args.command == "serve":
        import uvicorn

        from .webapp import create_app

        print(f"Issue dashboard: http://{args.host}:{args.port}")
        uvicorn.run(create_app(args.cache), host=args.host, port=args.port, log_level="info")
        return
    if args.command == "mcp":
        from .mcp_server import run_mcp

        run_mcp(args.cache)
        return
    if args.command == "summary":
        print(json.dumps(cache.summary(), indent=2))
        return
    if args.command == "get":
        record = cache.get_issue(args.repository, args.number)
        if record is None:
            raise SystemExit(f"Issue not found in cache: {args.repository}#{args.number}")
        print(json.dumps(record, indent=2, ensure_ascii=False))
        return
    if args.command == "list":
        payload = cache.search(
            IssueQuery(
                query=args.query,
                repository=args.repository,
                state=args.state,
                label=args.label,
                status=args.status,
                workstream=args.workstream,
                agent=args.agent,
                offset=max(0, args.offset),
                limit=min(200, max(1, args.limit)),
            )
        )
        if args.json:
            print(json.dumps(payload, indent=2, ensure_ascii=False))
        else:
            _print_rows(payload)

