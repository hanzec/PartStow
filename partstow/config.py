"""External server configuration file loading and database URL helpers."""

from __future__ import annotations

import json
import os
import tomllib
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from sqlalchemy.engine import make_url
from sqlalchemy.exc import ArgumentError

DEFAULT_DATABASE_URL = "sqlite:///./partstow.db"
DEFAULT_CONFIG_FILENAMES = ("partstow.toml", "partstow.json", "server.json")


def normalize_database_url(raw: str) -> str:
    """Validate and normalize standard SQLite or MySQL database URLs."""
    text = raw.strip()
    if not text:
        raise ValueError("Database URL must not be empty")
    try:
        parsed = make_url(text)
    except ArgumentError as exc:
        raise ValueError("Invalid database URL syntax") from exc
    if parsed.drivername == "mysql":
        parsed = parsed.set(drivername="mysql+pymysql")
    if parsed.get_backend_name() not in {"sqlite", "mysql"}:
        raise ValueError("Database URL must select SQLite or MySQL")
    return parsed.render_as_string(hide_password=False)


def mask_database_url(raw: str) -> str:
    """Return a database URL safe for logs and API status responses."""
    parsed = make_url(normalize_database_url(raw))
    return parsed.render_as_string(hide_password=True)


def database_backend(raw: str) -> str:
    return make_url(normalize_database_url(raw)).get_backend_name()


def discover_config_path(explicit: str | Path | None = None) -> Path | None:
    if explicit is not None:
        text = str(explicit).strip()
        if not text:
            raise ValueError("Configuration file path must not be empty")
        path = Path(text).expanduser().resolve()
        if not path.is_file():
            raise FileNotFoundError(f"Configuration file not found: {path}")
        return path

    env_path = os.getenv("PARTSTOW_CONFIG", "").strip()
    if env_path:
        path = Path(env_path).expanduser().resolve()
        if not path.is_file():
            raise FileNotFoundError(f"PARTSTOW_CONFIG file not found: {path}")
        return path

    for name in DEFAULT_CONFIG_FILENAMES:
        candidate = Path.cwd() / name
        if candidate.is_file():
            return candidate.resolve()
    return None


def _parse_config_file(path: Path) -> dict[str, Any]:
    raw_text = path.read_text(encoding="utf-8")
    suffix = path.suffix.lower()
    if suffix == ".json":
        parsed = json.loads(raw_text)
    elif suffix == ".toml":
        parsed = tomllib.loads(raw_text)
    else:
        if raw_text.lstrip().startswith("{"):
            parsed = json.loads(raw_text)
        else:
            parsed = tomllib.loads(raw_text)
    if not isinstance(parsed, dict):
        raise ValueError(f"Server configuration root must be a table/object: {path}")
    return parsed


def _coerce_list(value: Any, name: str) -> tuple[str, ...]:
    if value is None:
        return ()
    if isinstance(value, str):
        return tuple(part.strip() for part in value.split(",") if part.strip())
    if isinstance(value, list):
        items: list[str] = []
        for entry in value:
            if not isinstance(entry, str):
                raise ValueError(f"Configuration auth.{name} items must be strings")
            cleaned = entry.strip()
            if cleaned:
                items.append(cleaned)
        return tuple(items)
    raise ValueError(f"Configuration auth.{name} must be a list or comma-separated string")


def _coerce_str(value: Any, name: str) -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ValueError(f"Configuration {name} must be a string")
    return value.strip()


@dataclass(frozen=True)
class ServerConfig:
    database_url: str = DEFAULT_DATABASE_URL
    host: str = "127.0.0.1"
    port: int = 8765
    uds: str | None = None
    web_dir: str = ""
    auth_values: dict[str, str | tuple[str, ...]] = field(default_factory=dict)
    config_path: Path | None = None


def load_server_config(explicit: str | Path | None = None) -> ServerConfig:
    path = discover_config_path(explicit)
    data: dict[str, Any] = _parse_config_file(path) if path else {}

    # Database settings
    db_section = data.get("database")
    file_db_url = ""
    if db_section is not None:
        if not isinstance(db_section, dict):
            raise ValueError("Configuration 'database' section must be an object/table")
        if "url" in db_section and db_section["url"] is not None:
            file_db_url = _coerce_str(db_section["url"], "database.url")
    if not file_db_url and "database_url" in data and data["database_url"] is not None:
        file_db_url = _coerce_str(data["database_url"], "database_url")

    env_db_url = os.getenv("PARTSTOW_DATABASE_URL", "").strip()
    effective_db_url = normalize_database_url(env_db_url or file_db_url or DEFAULT_DATABASE_URL)

    # Server settings
    srv_section = data.get("server") or {}
    if not isinstance(srv_section, dict):
        raise ValueError("Configuration 'server' section must be an object/table")
    host = _coerce_str(srv_section.get("host"), "server.host") or "127.0.0.1"
    raw_port = srv_section.get("port", 8765)
    if isinstance(raw_port, bool) or not isinstance(raw_port, int) or not (1 <= raw_port <= 65535):
        raise ValueError("Configuration server.port must be an integer between 1 and 65535")
    raw_uds = srv_section.get("uds")
    uds = _coerce_str(raw_uds, "server.uds") if raw_uds is not None else None
    if uds == "":
        uds = None
    env_web_dir = os.getenv("PARTSTOW_WEB_DIR", "").strip()
    web_dir = env_web_dir or _coerce_str(srv_section.get("web_dir"), "server.web_dir")

    # Auth settings fallback table
    auth_section = data.get("auth") or {}
    if not isinstance(auth_section, dict):
        raise ValueError("Configuration 'auth' section must be an object/table")
    auth_values: dict[str, str | tuple[str, ...]] = {}
    str_fields = {
        "mode": "AUTH_MODE",
        "public_url": "PUBLIC_URL",
        "client_id": "OAUTH_CLIENT_ID",
        "oauth_client_id": "OAUTH_CLIENT_ID",
        "client_secret": "OAUTH_CLIENT_SECRET",
        "oauth_client_secret": "OAUTH_CLIENT_SECRET",
        "session_secret": "SESSION_SECRET",
        "issuer": "OIDC_ISSUER",
        "oidc_issuer": "OIDC_ISSUER",
        "authorize_url": "OAUTH_AUTHORIZE_URL",
        "oauth_authorize_url": "OAUTH_AUTHORIZE_URL",
        "token_url": "OAUTH_TOKEN_URL",
        "oauth_token_url": "OAUTH_TOKEN_URL",
        "userinfo_url": "OAUTH_USERINFO_URL",
        "oauth_userinfo_url": "OAUTH_USERINFO_URL",
        "subject_field": "OAUTH_SUBJECT_FIELD",
        "oauth_subject_field": "OAUTH_SUBJECT_FIELD",
        "scope": "OAUTH_SCOPE",
        "oauth_scope": "OAUTH_SCOPE",
        "forward_logout_url": "FORWARD_LOGOUT_URL",
    }
    for key, target in str_fields.items():
        if key in auth_section and auth_section[key] is not None:
            auth_values[target] = _coerce_str(auth_section[key], f"auth.{key}")

    list_fields = {
        "trusted_proxies": "TRUSTED_PROXIES",
        "eda_origins": "EDA_ORIGINS",
        "allowed_subjects": "OAUTH_ALLOWED_SUBJECTS",
        "oauth_allowed_subjects": "OAUTH_ALLOWED_SUBJECTS",
    }
    for key, target in list_fields.items():
        if key in auth_section and auth_section[key] is not None:
            auth_values[target] = _coerce_list(auth_section[key], key)

    return ServerConfig(
        database_url=effective_db_url,
        host=host,
        port=raw_port,
        uds=uds,
        web_dir=web_dir,
        auth_values=auth_values,
        config_path=path,
    )
