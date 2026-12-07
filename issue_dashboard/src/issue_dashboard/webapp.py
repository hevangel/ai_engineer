"""FastAPI endpoints and local browser dashboard."""

from __future__ import annotations

from pathlib import Path
from typing import Literal

from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from .cache import IssueCache, IssueQuery

WEB_ROOT = Path(__file__).resolve().parents[2] / "web"


def create_app(cache_path: Path | None = None) -> FastAPI:
    cache = IssueCache(cache_path)
    app = FastAPI(
        title="AI Engineer Issue Cache",
        description="Local read-only browser and API for the cached GitHub issue snapshot.",
        version="0.1.0",
        docs_url="/api/docs",
        redoc_url=None,
    )
    app.mount("/assets", StaticFiles(directory=WEB_ROOT / "assets"), name="assets")

    @app.middleware("http")
    async def no_store_cache_responses(request, call_next):
        response = await call_next(request)
        if request.url.path.startswith("/api/"):
            response.headers["Cache-Control"] = "no-store"
        return response

    @app.exception_handler(FileNotFoundError)
    async def missing_cache_handler(_request, exc: FileNotFoundError):
        return JSONResponse(status_code=503, content={"detail": str(exc)})

    @app.exception_handler(ValueError)
    async def malformed_cache_handler(_request, exc: ValueError):
        return JSONResponse(status_code=503, content={"detail": str(exc)})

    @app.get("/", include_in_schema=False)
    async def dashboard() -> FileResponse:
        return FileResponse(WEB_ROOT / "index.html")

    @app.get("/healthz", include_in_schema=False)
    async def health() -> dict[str, str]:
        return {"status": "ok"}

    @app.get("/api/summary")
    async def summary() -> dict:
        return cache.summary()

    @app.get("/api/filters")
    async def filters() -> dict[str, list[str]]:
        return cache.filter_options()

    @app.get("/api/issues")
    async def issues(
        q: str = "",
        repository: str = "",
        state: Literal["all", "open", "closed"] = "all",
        label: str = "",
        status: str = "",
        workstream: str = "",
        agent: str = "",
        offset: int = Query(default=0, ge=0),
        limit: int = Query(default=50, ge=1, le=200),
    ) -> dict:
        return cache.search(
            IssueQuery(
                query=q,
                repository=repository,
                state=state,
                label=label,
                status=status,
                workstream=workstream,
                agent=agent,
                offset=offset,
                limit=limit,
            )
        )

    @app.get("/api/issue")
    async def issue(repository: str, number: int = Query(ge=1)) -> dict:
        record = cache.get_issue(repository, number)
        if record is None:
            raise HTTPException(status_code=404, detail="Issue is not present in this cache")
        return record

    @app.get("/api/project")
    async def project() -> dict:
        return cache.project_fields()

    return app


app = create_app()
