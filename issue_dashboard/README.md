# Local GitHub issue dashboard

This package displays the cached issue snapshot in a local browser and exposes the same read-only data through a CLI and MCP tools. It makes no GitHub API calls and never writes to the cache. Refresh the cache separately with `node scripts/dump-github-issues.mjs`.

## Run with uv

Run Python commands through `uv` as required by the repository's `AGENTS.md`.

```powershell
uv run --project issue_dashboard python -m issue_dashboard serve
```

Open <http://127.0.0.1:8787>. The server binds to localhost by default. Select another local cache with `--cache`:

```powershell
uv run --project issue_dashboard python -m issue_dashboard --cache C:\path\to\ai_engineer-issues.json serve --port 8788
```

The GUI searches issue title/body/labels and filters by repository, state, project status, workstream, agent and label. Selecting an issue displays its complete cached body, project fields, relationships and recent comments. If the cache was produced with `--public-cache` or `--skip-project`, project filters and values are absent.

## CLI

```powershell
uv run --project issue_dashboard python -m issue_dashboard summary
uv run --project issue_dashboard python -m issue_dashboard list --query 386 --state open
uv run --project issue_dashboard python -m issue_dashboard list --repository hevangel/ai_hw_engineer --status Building --json
uv run --project issue_dashboard python -m issue_dashboard get hevangel/ai_hw_engineer 435
```

The installed command is also available through uv:

```powershell
uv run --project issue_dashboard issue-dashboard list --label timeline:building
```

## MCP server

Configure an MCP client to launch the stdio server. Replace the sample path with this checkout's absolute path:

```json
{
  "mcpServers": {
    "ai-engineer-issue-cache": {
      "command": "uv",
      "args": [
        "run",
        "--project",
        "C:\\path\\to\\ai_engineer\\issue_dashboard",
        "issue-dashboard",
        "mcp"
      ]
    }
  }
}
```

The MCP server provides `get_cache_summary`, `search_issues`, `get_issue` and `get_project_fields`. To choose a non-default cache, set `AI_ENGINEER_ISSUE_CACHE` in the MCP server environment. The tools are read-only and operate on the same cache service as the browser/API and CLI.

## API

The local web backend also exposes:

- `GET /api/summary`
- `GET /api/filters`
- `GET /api/issues` with text, repository, state, label, status, workstream, agent and pagination filters
- `GET /api/issue?repository=hevangel/ai_hw_engineer&number=435`
- `GET /api/project`
- `GET /api/docs` for the generated OpenAPI reference

The interface uses bundled local HTML, CSS and JavaScript with system fonts. No analytics or external assets are loaded.
