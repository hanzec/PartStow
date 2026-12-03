"""PartStow API application and command line entry point."""

import argparse
import logging
import os
from contextlib import asynccontextmanager
from pathlib import Path

import uvicorn
from alembic import command
from alembic.config import Config
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse
from sqlalchemy import text
from sqlalchemy.exc import DataError, IntegrityError, OperationalError
from sqlalchemy.orm import sessionmaker

from . import assets, auth, bom, inventory, orders, projects
from .core import DB, database_url, make_engine

logger = logging.getLogger(__name__)


def _find_web_dir() -> Path | None:
    from .config import load_server_config

    env = os.getenv("PARTSTOW_WEB_DIR", "").strip()
    cfg_web_dir = env or load_server_config().web_dir
    candidates = [
        Path(cfg_web_dir) if cfg_web_dir else None,
        Path(__file__).resolve().parent / "static",
        Path(__file__).resolve().parent.parent / "web" / "dist",
    ]
    for candidate in candidates:
        if candidate and (candidate / "index.html").is_file():
            return candidate.resolve()
    return None


def _migrations_location() -> str:
    import sys
    from pathlib import Path

    if getattr(sys, "frozen", False):
        meipass = getattr(sys, "_MEIPASS", None)
        if meipass:
            bundled = Path(meipass) / "partstow" / "migrations"
            if bundled.is_dir():
                return str(bundled)
    return "partstow:migrations"


def _ensure_sqlite_parent_dir(url: str) -> None:
    from pathlib import Path
    from sqlalchemy.engine import make_url

    parsed = make_url(url)
    if (
        parsed.get_backend_name() == "sqlite"
        and parsed.database
        and parsed.database != ":memory:"
        and not parsed.database.startswith("file:")
    ):
        Path(parsed.database).expanduser().parent.mkdir(parents=True, exist_ok=True)


def migrate(url: str | None = None) -> None:
    target_url = url or database_url()
    _ensure_sqlite_parent_dir(target_url)
    config = Config()
    config.set_main_option("script_location", _migrations_location())
    config.attributes["database_url"] = target_url
    command.upgrade(config, "head")


def create_app(
    url: str | None = None,
    auth_settings: auth.AuthSettings | None = None,
) -> FastAPI:
    from .config import database_backend, load_server_config, mask_database_url, normalize_database_url

    cfg = load_server_config()
    effective_url = normalize_database_url(url) if url is not None else cfg.database_url
    engine = make_engine(effective_url)
    resolved_auth = auth_settings or auth.AuthSettings.from_env()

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
    app.state.database_url = effective_url
    app.state.sessions = sessionmaker(engine, expire_on_commit=False)
    web_dir = _find_web_dir()
    app.state.web_dir = web_dir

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

    @app.get("/api/system/config", tags=["service"])
    def system_config():
        return {
            "config_path": str(cfg.config_path) if (url is None and cfg.config_path) else None,
            "database_backend": database_backend(effective_url),
            "database_url_masked": mask_database_url(effective_url),
            "auth_mode": resolved_auth.mode,
        }

    for module in (projects, inventory, orders, bom, assets):
        app.include_router(module.router)
    auth.install_auth(app, resolved_auth)

    if web_dir is not None:
        index_html = web_dir / "index.html"

        @app.get("/", include_in_schema=False)
        @app.get("/{full_path:path}", include_in_schema=False)
        def serve_spa(full_path: str = ""):
            if (
                full_path == "api"
                or full_path.startswith("api/")
                or full_path in {"docs", "redoc", "openapi.json", "health"}
            ):
                raise HTTPException(404, "Not Found")
            if full_path:
                target = (web_dir / full_path).resolve()
                if target.is_relative_to(web_dir) and target.is_file():
                    return FileResponse(target)
                if full_path.startswith(("assets/", "static/")):
                    raise HTTPException(404, "Asset not found")
            return FileResponse(index_html)

    return app


def _bind_uds_socket(uds_path: str):
    import os
    import socket
    import stat
    from pathlib import Path

    if not hasattr(socket, "AF_UNIX"):
        raise RuntimeError("Unix domain sockets are not supported on this platform")
    sock_path = Path(uds_path).expanduser()
    sock_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        st = os.lstat(sock_path)
    except FileNotFoundError:
        pass
    else:
        if not stat.S_ISSOCK(st.st_mode):
            raise ValueError(f"Refusing to overwrite non-socket path: {sock_path}")
        probe = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            probe.connect(str(sock_path))
        except OSError:
            sock_path.unlink(missing_ok=True)
        else:
            probe.close()
            raise RuntimeError(f"Unix socket is already active at {sock_path}")
        finally:
            probe.close()

    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    old_umask = os.umask(0o077)
    try:
        sock.bind(str(sock_path))
    except Exception:
        sock.close()
        raise
    finally:
        os.umask(old_umask)
    os.chmod(sock_path, 0o600)
    sock.listen(2048)
    sock.setblocking(False)
    return sock, sock_path


class _UdsServer(uvicorn.Server):
    def __init__(self, config: uvicorn.Config, sock, sock_path) -> None:
        super().__init__(config)
        self._bound_sock = sock
        self._sock_path = sock_path

    async def shutdown(self, sockets=None) -> None:
        try:
            await super().shutdown(sockets=sockets)
        finally:
            try:
                self._bound_sock.close()
            finally:
                self._sock_path.unlink(missing_ok=True)


def _serve_uds(app, uds_path: str) -> None:
    sock, sock_path = _bind_uds_socket(uds_path)
    try:
        server = _UdsServer(uvicorn.Config(app, uds=str(sock_path), proxy_headers=False), sock, sock_path)
        server.run(sockets=[sock])
    finally:
        sock.close()
        sock_path.unlink(missing_ok=True)


def cli() -> None:
    from .config import discover_config_path, load_server_config

    parser = argparse.ArgumentParser(prog="partstow")
    sub = parser.add_subparsers(dest="command", required=True)
    migrate_cmd = sub.add_parser("migrate", help="Upgrade the configured database")
    migrate_cmd.add_argument("--config", default=None, help="Path to server TOML/JSON configuration file")
    serve = sub.add_parser("serve", help="Migrate and start the HTTP API")
    serve.add_argument("--config", default=None, help="Path to server TOML/JSON configuration file")
    serve.add_argument("--host", default=None)
    serve.add_argument("--port", type=int, default=None)
    serve.add_argument("--uds", default=None, help="Bind a local Unix domain socket instead of host/port")
    args = parser.parse_args()

    if args.config is not None:
        cfg_path = discover_config_path(args.config)
        if cfg_path is not None:
            os.environ["PARTSTOW_CONFIG"] = str(cfg_path)

    if args.command == "migrate":
        migrate()
        return

    cfg = load_server_config()
    bind_host = args.host if args.host is not None else cfg.host
    bind_port = args.port if args.port is not None else cfg.port
    bind_uds = args.uds if args.uds is not None else cfg.uds
    settings = auth.AuthSettings.from_env()
    settings.validate_bind(bind_host, uds=bind_uds)
    migrate()
    app = create_app(auth_settings=settings)
    if bind_uds is not None:
        _serve_uds(app, bind_uds)
        return
    uvicorn.run(app, host=bind_host, port=bind_port, proxy_headers=False)


if __name__ == "__main__":
    cli()
