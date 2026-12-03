"""PartStow API application and command line entry point."""

import argparse
import logging
from contextlib import asynccontextmanager

import uvicorn
from alembic import command
from alembic.config import Config
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from sqlalchemy import text
from sqlalchemy.exc import DataError, IntegrityError, OperationalError
from sqlalchemy.orm import sessionmaker

from . import assets, auth, bom, inventory, orders, projects
from .core import DB, database_url, make_engine

logger = logging.getLogger(__name__)


def migrate(url: str | None = None) -> None:
    config = Config()
    config.set_main_option("script_location", "partstow:migrations")
    config.attributes["database_url"] = url or database_url()
    command.upgrade(config, "head")


def create_app(
    url: str | None = None,
    auth_settings: auth.AuthSettings | None = None,
) -> FastAPI:
    engine = make_engine(url or database_url())

    @asynccontextmanager
    async def lifespan(app):
        yield
        engine.dispose()

    app = FastAPI(
        title="PartStow",
        version="0.1.0",
        lifespan=lifespan,
        description="元件库存、移动加权平均成本、项目用料、PCB 与钢网资产，以及 EasyEDA Pro 接口。",
    )
    app.state.engine = engine
    app.state.sessions = sessionmaker(engine, expire_on_commit=False)

    @app.exception_handler(IntegrityError)
    async def integrity_conflict(request: Request, exc: IntegrityError):
        return JSONResponse(
            {"detail": "Record conflicts with an existing record or reference"}, status_code=409
        )

    @app.exception_handler(DataError)
    async def invalid_database_value(request: Request, exc: DataError):
        return JSONResponse({"detail": "Value outside supported range"}, status_code=422)

    @app.exception_handler(OperationalError)
    async def database_failure(request: Request, exc: OperationalError):
        # SQLite busy/locked and MySQL lock timeout/deadlock may be retried
        # with the same command key after the entire transaction rolls back.
        code = getattr(exc.orig, "sqlite_errorcode", None)
        mysql_code = exc.orig.args[0] if exc.orig.args else None
        if (isinstance(code, int) and code & 0xFF in (5, 6)) or mysql_code in (1205, 1213):
            return JSONResponse(
                {"detail": "Database busy, retry the same request"},
                status_code=503,
                headers={"Retry-After": "1"},
            )
        logger.error("Database operation failed (%s)", type(exc.orig).__name__)
        return JSONResponse({"detail": "Database unavailable or schema not migrated"}, status_code=503)

    @app.get("/health", tags=["service"])
    def health(db: DB):
        db.execute(text("SELECT 1"))
        return {"status": "ok"}

    for module in (projects, inventory, orders, bom, assets):
        app.include_router(module.router)
    auth.install_auth(app, auth_settings or auth.AuthSettings.from_env())
    return app


def cli() -> None:
    parser = argparse.ArgumentParser(prog="partstow")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("migrate", help="Upgrade the configured database")
    serve = sub.add_parser("serve", help="Migrate and start the HTTP API")
    serve.add_argument("--host", default="127.0.0.1")
    serve.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    if args.command == "migrate":
        migrate()
        return
    settings = auth.AuthSettings.from_env()
    settings.validate_bind(args.host)
    migrate()
    uvicorn.run(create_app(auth_settings=settings), host=args.host, port=args.port, proxy_headers=False)


if __name__ == "__main__":
    cli()
