"""Browser identities and separately scoped EasyEDA credentials."""

from __future__ import annotations

import hashlib
import os
import secrets
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from ipaddress import ip_address, ip_network
from typing import Literal
from urllib.parse import urlsplit

import httpx
from authlib.common.errors import AuthlibBaseError
from authlib.integrations.starlette_client import OAuth
from fastapi import APIRouter, FastAPI, HTTPException, Request, Response
from fastapi.responses import JSONResponse, RedirectResponse
from joserfc.errors import JoseError
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import JSON, DateTime, String, delete, select
from sqlalchemy.orm import Mapped, mapped_column
from starlette.concurrency import run_in_threadpool
from starlette.middleware.cors import CORSMiddleware
from starlette.middleware.sessions import SessionMiddleware
from starlette.types import ASGIApp, Receive, Scope, Send

from .core import DB, Actor, Base, utcnow

SESSION_COOKIE = "__Host-partstow"
SESSION_SECONDS = 12 * 60 * 60
PLUGIN_SCOPES = Literal["bom:write", "inventory:read"]
router = APIRouter(prefix="/api/auth", tags=["Authentication"])


def _digest(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


class WebSession(Base):
    __tablename__ = "web_sessions"
    digest: Mapped[str] = mapped_column(String(64), primary_key=True)
    provider: Mapped[str] = mapped_column(String(64))
    subject: Mapped[str] = mapped_column(String(200))
    expires_at: Mapped[datetime] = mapped_column(DateTime, index=True)


class PluginToken(Base):
    __tablename__ = "plugin_tokens"
    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(100))
    digest: Mapped[str] = mapped_column(String(64), unique=True)
    owner: Mapped[str] = mapped_column(String(255))
    realm: Mapped[str] = mapped_column(String(64))
    scopes: Mapped[list[str]] = mapped_column(JSON)
    created_at: Mapped[datetime] = mapped_column(DateTime)
    expires_at: Mapped[datetime] = mapped_column(DateTime)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime, default=None)


def _split_list(value: str) -> tuple[str, ...]:
    return tuple(x.strip() for x in value.split(",") if x.strip())


def _check_url(value: str, name: str, *, origin: bool = False) -> None:
    url = urlsplit(value)
    if (
        url.scheme != "https"
        or not url.hostname
        or url.username is not None
        or url.password is not None
        or url.fragment
        or url.query
        or (origin and url.path not in ("", "/"))
    ):
        raise ValueError(f"{name} must be an absolute HTTPS {'origin' if origin else 'URL'}")
    try:
        _ = url.port  # Validate the parsed port.
    except ValueError as exc:
        raise ValueError(f"Invalid port in {name}") from exc


def _loopback_host(host: str) -> bool:
    if host == "localhost":
        return True
    try:
        return ip_address(host).is_loopback
    except ValueError:
        return False


@dataclass(frozen=True)
class AuthSettings:
    mode: str = "local"
    public_url: str = ""
    trusted_proxies: tuple[str, ...] = ()
    eda_origins: tuple[str, ...] = ()
    client_id: str = ""
    client_secret: str = field(default="", repr=False)
    session_secret: str = field(default="", repr=False)
    allowed_subjects: tuple[str, ...] = ()
    issuer: str = ""
    authorize_url: str = ""
    token_url: str = ""
    userinfo_url: str = ""
    subject_field: str = "id"
    scope: str = ""
    forward_logout_url: str = "/outpost.goauthentik.io/sign_out"

    @classmethod
    def from_env(cls) -> AuthSettings:
        from .config import load_server_config

        cfg = load_server_config()

        def setting(key: str, default: str = "") -> str:
            env_key = "PARTSTOW_" + key
            if env_key in os.environ:
                return os.environ[env_key].strip()
            cfg_val = cfg.auth_values.get(key)
            if isinstance(cfg_val, str):
                return cfg_val
            return default

        def list_setting(key: str) -> tuple[str, ...]:
            env_key = "PARTSTOW_" + key
            if env_key in os.environ:
                return _split_list(os.environ[env_key].strip())
            cfg_val = cfg.auth_values.get(key)
            if isinstance(cfg_val, tuple):
                return cfg_val
            if isinstance(cfg_val, str):
                return _split_list(cfg_val)
            return ()

        return cls(
            mode=setting("AUTH_MODE", "local"),
            public_url=setting("PUBLIC_URL").rstrip("/"),
            trusted_proxies=list_setting("TRUSTED_PROXIES"),
            eda_origins=list_setting("EDA_ORIGINS"),
            client_id=setting("OAUTH_CLIENT_ID"),
            client_secret=setting("OAUTH_CLIENT_SECRET"),
            session_secret=setting("SESSION_SECRET"),
            allowed_subjects=list_setting("OAUTH_ALLOWED_SUBJECTS"),
            issuer=setting("OIDC_ISSUER"),
            authorize_url=setting("OAUTH_AUTHORIZE_URL"),
            token_url=setting("OAUTH_TOKEN_URL"),
            userinfo_url=setting("OAUTH_USERINFO_URL"),
            subject_field=setting("OAUTH_SUBJECT_FIELD", "id"),
            scope=setting("OAUTH_SCOPE"),
            forward_logout_url=setting("FORWARD_LOGOUT_URL", "/outpost.goauthentik.io/sign_out"),
        )

    def __post_init__(self) -> None:
        if self.mode not in {"local", "oauth", "forward_auth"}:
            raise ValueError("PARTSTOW_AUTH_MODE must be local, oauth, or forward_auth")
        if self.mode != "local":
            _check_url(self.public_url, "PARTSTOW_PUBLIC_URL", origin=True)
        for origin in self.eda_origins:
            # Embedded clients may send an opaque Origin. Only honour it
            # when explicitly configured; all EDA calls still need a bearer.
            if origin == "null":
                continue
            url = urlsplit(origin)
            if (
                not url.scheme
                or not url.hostname
                or "*" in url.netloc
                or url.path
                or url.query
                or url.fragment
                or url.username is not None
            ):
                raise ValueError("PARTSTOW_EDA_ORIGINS must contain explicit client origins")
        if self.mode == "forward_auth":
            if not self.trusted_proxies:
                raise ValueError("Configure PARTSTOW_TRUSTED_PROXIES for forward_auth")
            for proxy in self.trusted_proxies:
                if ip_network(proxy).prefixlen == 0:
                    raise ValueError("Configure a specific trusted proxy network")
        if self.mode == "oauth":
            if not (self.client_id and self.client_secret and self.allowed_subjects):
                raise ValueError("OAuth requires client ID, client secret and allowed subjects")
            if len(self.session_secret) < 32:
                raise ValueError("PARTSTOW_SESSION_SECRET must contain at least 32 characters")
            if self.issuer:
                _check_url(self.issuer, "PARTSTOW_OIDC_ISSUER")
                if self.scope and "openid" not in self.scope.split():
                    raise ValueError("OIDC scopes must include openid")
            else:
                for name in ("authorize_url", "token_url", "userinfo_url"):
                    _check_url(getattr(self, name), name)

    def validate_bind(self, host: str, *, uds: str | None = None) -> None:
        if uds is not None:
            if not uds.strip():
                raise ValueError("Unix domain socket path must not be empty")
            if self.mode != "local":
                raise ValueError("Unix domain socket binding requires local authentication mode")
            return
        if self.mode == "local" and not _loopback_host(host):
            raise ValueError("Local authentication requires a loopback listen address")

    @property
    def realm(self) -> str:
        return _digest(f"{self.mode}|{self.issuer or self.userinfo_url}|{self.public_url}")

    def oauth_actor(self, subject: str) -> str:
        return f"oauth:{self.realm[:12]}:{subject}"


def _peer_is_trusted(request: Request, settings: AuthSettings) -> bool:
    if request.client is None:
        return False
    try:
        address = ip_address(request.client.host)
    except ValueError:
        return False
    return any(address in ip_network(net) for net in settings.trusted_proxies)


def _is_unix_socket_request(request: Request) -> bool:
    if request.client is not None:
        return False
    server = request.scope.get("server")
    return (
        isinstance(server, tuple)
        and len(server) == 2
        and isinstance(server[0], str)
        and bool(server[0])
        and server[1] is None
    )


def _check_transport(request: Request, settings: AuthSettings) -> None:
    headers = request.headers.getlist("host")
    if len(headers) != 1:
        raise HTTPException(400, "A single Host header is required")
    host = headers[0].lower()
    try:
        url = urlsplit("//" + host)
        _ = url.port  # Validate the parsed port.
        if not url.hostname or url.username is not None or url.query or url.path or url.fragment:
            raise ValueError
    except ValueError:
        raise HTTPException(400, "Invalid Host header") from None
    if settings.mode == "local":
        peer_ok = (request.client is not None and _loopback_host(request.client.host)) or _is_unix_socket_request(
            request
        )
        if not _loopback_host(url.hostname) or not peer_ok:
            raise HTTPException(403, "Local mode only accepts loopback requests")
    else:
        if host != urlsplit(settings.public_url).netloc.lower():
            raise HTTPException(403, "Unexpected public host")
        if settings.mode == "forward_auth" and not _peer_is_trusted(request, settings):
            raise HTTPException(403, "Request did not arrive from a trusted proxy")


def _check_browser_write(request: Request, settings: AuthSettings) -> None:
    if request.method in ("GET", "HEAD", "OPTIONS"):
        return
    expected = settings.public_url if settings.mode != "local" else str(request.base_url).rstrip("/")
    origin = request.headers.get("origin")
    if not origin and request.headers.get("referer"):
        try:
            ref = urlsplit(request.headers["referer"])
        except ValueError:
            raise HTTPException(403, "Invalid request origin") from None
        origin = f"{ref.scheme}://{ref.netloc}"
    if origin == expected:
        return
    # Non-browser loopback clients may send JSON or a custom header. Browser
    # forms cannot send either cross-origin without a preflight.
    if settings.mode == "local" and not origin and request.headers.get("sec-fetch-site") is None:
        content_type = request.headers.get("content-type", "").partition(";")[0]
        if (
            content_type == "application/json"
            or request.method != "POST"
            or "idempotency-key" in request.headers
            or "x-partstow-request" in request.headers
        ):
            return
    raise HTTPException(403, "A same-origin request is required for this operation")


def _plugin_principal(request: Request, settings: AuthSettings) -> str:
    authorization = request.headers.get("authorization", "")
    scheme, _, value = authorization.partition(" ")
    if scheme.lower() != "bearer" or not value:
        raise HTTPException(401, "Plugin bearer token required", headers={"WWW-Authenticate": "Bearer"})
    with request.app.state.sessions() as db:
        row = db.scalar(select(PluginToken).where(PluginToken.digest == _digest(value)))
        if not row or row.realm != settings.realm or row.expires_at <= utcnow() or row.revoked_at:
            raise HTTPException(
                401, "Plugin credential expired or revoked", headers={"WWW-Authenticate": "Bearer"}
            )
        if settings.mode == "oauth" and row.owner not in {
            settings.oauth_actor(s) for s in settings.allowed_subjects
        }:
            raise HTTPException(403, "Plugin owner no longer has access")
        # Only these EDA routes mutate state. Unknown write routes are denied.
        if request.method == "POST" and request.url.path.endswith("/bom-snapshots"):
            required = "bom:write"
        elif request.method in ("GET", "HEAD") or (
            request.method == "POST" and request.url.path == "/api/eda/material-plans/preview"
        ):
            required = "inventory:read"
        else:
            raise HTTPException(403, "Operation unavailable to plugins")
        if required not in row.scopes:
            raise HTTPException(403, f"Plugin requires scope {required}")
        return f"eda:{row.id}"


def _web_principal(request: Request, settings: AuthSettings) -> str:
    if request.headers.get("authorization", "").lower().startswith("bearer "):
        raise HTTPException(403, "Plugin credentials are limited to the EDA API")
    if settings.mode == "local":
        return "local"
    if settings.mode == "forward_auth":
        values = request.headers.getlist("x-authentik-uid")
        if len(values) != 1 or not values[0].strip() or len(values[0]) > 200:
            raise HTTPException(401, "No verified authentik user")
        return f"authentik:{values[0].strip()}"
    sid = request.cookies.get(SESSION_COOKIE, "")
    if sid:
        with request.app.state.sessions() as db:
            session = db.get(WebSession, _digest(sid))
            if (
                session
                and session.provider == settings.realm
                and session.expires_at > utcnow()
                and session.subject in settings.allowed_subjects
            ):
                return settings.oauth_actor(session.subject)
    raise HTTPException(401, "Sign in at /api/auth/login")


class Authentication:
    """Choose the web or plugin identity before dispatching API requests."""

    def __init__(self, app: ASGIApp, settings: AuthSettings):
        self.app = app
        self.settings = settings
        self.plugin_app = CORSMiddleware(
            app=app,
            allow_origins=list(settings.eda_origins),
            allow_methods=["GET", "POST"],
            allow_headers=["Authorization", "Content-Type", "Idempotency-Key"],
        )

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        request = Request(scope)
        path = scope["path"]
        is_plugin = path.startswith("/api/eda/")
        settings = self.settings
        try:
            _check_transport(request, settings)
            is_web_static = (
                getattr(request.app.state, "web_dir", None) is not None
                and request.method in ("GET", "HEAD")
                and not path.startswith("/api/")
                and path not in ("/api", "/docs", "/redoc", "/openapi.json", "/health")
            )
            if is_plugin:
                preflight = request.method == "OPTIONS" and "access-control-request-method" in request.headers
                if not preflight:
                    request.state.actor = await run_in_threadpool(_plugin_principal, request, settings)
            elif is_web_static:
                pass
            elif path in ("/api/auth/login", "/api/auth/callback") and settings.mode == "oauth":
                pass
            else:
                request.state.actor = await run_in_threadpool(_web_principal, request, settings)
                _check_browser_write(request, settings)
        except HTTPException as exc:
            response = JSONResponse({"detail": exc.detail}, status_code=exc.status_code, headers=exc.headers)
            if is_plugin and request.headers.get("origin") in settings.eda_origins:
                response.headers["Access-Control-Allow-Origin"] = request.headers["origin"]
                response.headers["Vary"] = "Origin"
            await response(scope, receive, send)
            return
        await (self.plugin_app if is_plugin else self.app)(scope, receive, send)


class TokenRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str = Field(min_length=1, max_length=100)
    scopes: set[PLUGIN_SCOPES] = Field(default_factory=lambda: {"bom:write", "inventory:read"}, min_length=1)
    expires_in_days: int = Field(default=90, ge=1, le=365)


class TokenView(BaseModel):
    id: int
    name: str
    owner: str
    scopes: list[PLUGIN_SCOPES]
    created_at: datetime
    expires_at: datetime
    revoked: bool


class IssuedToken(TokenView):
    token: str


def _token_details(row: PluginToken) -> dict:
    return {
        "id": row.id,
        "name": row.name,
        "owner": row.owner,
        "scopes": row.scopes,
        "created_at": row.created_at.isoformat() + "Z",
        "expires_at": row.expires_at.isoformat() + "Z",
        "revoked": row.revoked_at is not None,
    }


@router.get("/me")
def me(request: Request, actor: Actor) -> dict:
    return {"mode": request.app.state.auth.mode, "actor": actor}


@router.post("/plugin-tokens", status_code=201, response_model=IssuedToken)
def create_plugin_token(
    data: TokenRequest, request: Request, response: Response, db: DB, actor: Actor
) -> dict:
    now = utcnow()
    secret = "ps_" + secrets.token_urlsafe(32)
    row = PluginToken(
        name=data.name,
        owner=actor,
        realm=request.app.state.auth.realm,
        scopes=sorted(data.scopes),
        digest=_digest(secret),
        created_at=now,
        expires_at=now + timedelta(days=data.expires_in_days),
    )
    db.add(row)
    db.flush()
    result = {**_token_details(row), "token": secret}
    db.commit()
    response.headers["Cache-Control"] = "no-store"
    return result


@router.get("/plugin-tokens", response_model=list[TokenView])
def list_plugin_tokens(db: DB, actor: Actor) -> list[dict]:
    rows = db.scalars(select(PluginToken).where(PluginToken.owner == actor).order_by(PluginToken.id.desc()))
    return [_token_details(row) for row in rows]


@router.delete("/plugin-tokens/{token_id}", status_code=204)
def revoke_plugin_token(token_id: int, db: DB, actor: Actor) -> Response:
    row = db.scalar(
        select(PluginToken).where(PluginToken.id == token_id, PluginToken.owner == actor).with_for_update()
    )
    if row is None:
        raise HTTPException(404, "Plugin token not found")
    row.revoked_at = utcnow()
    db.commit()
    return Response(status_code=204)


def _oauth_client(settings: AuthSettings):
    registry = OAuth()
    options = {
        "client_id": settings.client_id,
        "client_secret": settings.client_secret,
        "client_kwargs": {
            "scope": settings.scope or ("openid profile" if settings.issuer else ""),
            "code_challenge_method": "S256",
        },
    }
    if settings.issuer:
        options["server_metadata_url"] = settings.issuer.rstrip("/") + "/.well-known/openid-configuration"
    else:
        options.update(authorize_url=settings.authorize_url, access_token_url=settings.token_url)
    return registry.register(name="partstow", **options)


@router.get("/login")
async def login(request: Request) -> Response:
    settings = request.app.state.auth
    if settings.mode != "oauth":
        raise HTTPException(404, "OAuth login is disabled")
    client = request.app.state.oauth_client
    if settings.issuer:
        try:
            metadata = await client.load_server_metadata()
            if metadata.get("issuer") != settings.issuer:
                raise HTTPException(502, "Provider returned an unexpected issuer")
        except httpx.HTTPError as exc:
            raise HTTPException(502, "Unable to contact identity provider") from exc
    return await client.authorize_redirect(request, settings.public_url + "/api/auth/callback")


@router.get("/callback")
async def callback(request: Request, db: DB) -> Response:
    settings: AuthSettings = request.app.state.auth
    if settings.mode != "oauth":
        raise HTTPException(404, "OAuth login is disabled")
    client = request.app.state.oauth_client
    try:
        if settings.issuer:
            token = await client.authorize_access_token(
                request, claims_options={"iss": {"essential": True, "value": settings.issuer}}
            )
            subject = token.get("userinfo", {}).get("sub") if token.get("id_token") else None
        else:
            token = await client.authorize_access_token(request)
            profile = await client.get(settings.userinfo_url, token=token)
            profile.raise_for_status()
            subject = profile.json().get(settings.subject_field)
    except (AuthlibBaseError, JoseError, ValueError) as exc:
        raise HTTPException(401, "Identity verification failed. Start login again.") from exc
    except httpx.HTTPError as exc:
        raise HTTPException(502, "Unable to complete identity provider request") from exc
    if (
        not isinstance(subject, (str, int))
        or str(subject) not in settings.allowed_subjects
        or len(str(subject)) > 200
    ):
        raise HTTPException(403, "This identity is not allowed")
    sid = secrets.token_urlsafe(32)
    db.execute(delete(WebSession).where(WebSession.expires_at <= utcnow()))
    previous = request.cookies.get(SESSION_COOKIE)
    if previous:
        db.execute(delete(WebSession).where(WebSession.digest == _digest(previous)))
    db.add(
        WebSession(
            digest=_digest(sid),
            provider=settings.realm,
            subject=str(subject),
            expires_at=utcnow() + timedelta(seconds=SESSION_SECONDS),
        )
    )
    db.commit()
    request.session.clear()
    target = "/" if getattr(request.app.state, "web_dir", None) else "/docs"
    result = RedirectResponse(target, status_code=303)
    result.headers["Cache-Control"] = "no-store"
    result.set_cookie(
        SESSION_COOKIE, sid, max_age=SESSION_SECONDS, secure=True, httponly=True, samesite="lax"
    )
    return result


@router.post("/logout")
def logout(request: Request, db: DB) -> Response:
    settings: AuthSettings = request.app.state.auth
    if settings.mode == "forward_auth":
        return JSONResponse({"logout_url": settings.forward_logout_url})
    if settings.mode == "oauth":
        sid = request.cookies.get(SESSION_COOKIE, "")
        db.execute(delete(WebSession).where(WebSession.digest == _digest(sid)))
        db.commit()
    result = JSONResponse({"mode": settings.mode})
    result.delete_cookie(SESSION_COOKIE, secure=True, httponly=True, samesite="lax")
    return result


def install_auth(app: FastAPI, settings: AuthSettings) -> None:
    app.state.auth = settings
    if settings.mode == "oauth":
        app.state.oauth_client = _oauth_client(settings)
        app.add_middleware(
            SessionMiddleware,
            secret_key=settings.session_secret,
            session_cookie="__Host-partstow-flow",
            max_age=600,
            same_site="lax",
            https_only=True,
        )
    app.add_middleware(Authentication, settings=settings)
    app.include_router(router)
    default_openapi = app.openapi

    def openapi():
        schema = default_openapi()
        schemes = schema.setdefault("components", {}).setdefault("securitySchemes", {})
        schemes["EasyEDAToken"] = {
            "type": "http",
            "scheme": "bearer",
            "description": "PartStow EasyEDA pairing token",
        }
        for path, operations in schema["paths"].items():
            if path.startswith("/api/eda/"):
                for method, operation in operations.items():
                    if method in {"get", "post"}:
                        operation["security"] = [{"EasyEDAToken": []}]
        return schema

    app.openapi = openapi
