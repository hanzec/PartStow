from __future__ import annotations

import time
from datetime import timedelta
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from fastapi.testclient import TestClient
from joserfc import jwt
from joserfc.jwk import RSAKey
from sqlalchemy import select

from partstow.auth import SESSION_COOKIE, AuthSettings, PluginToken, WebSession
from partstow.core import utcnow
from partstow.main import create_app


def local_client(app, origin="http://localhost", peer="127.0.0.1"):
    return TestClient(app, base_url=origin, client=(peer, 1234), follow_redirects=False)


def test_local_and_plugin_lifecycle(db_url):
    settings = AuthSettings(eda_origins=("https://editor.example",))
    app = create_app(db_url, settings)
    with local_client(app) as client:
        assert client.get("/api/auth/me").json() == {"actor": "local", "mode": "local"}
        create = client.post("/api/auth/plugin-tokens", json={"name": "bench", "scopes": ["inventory:read"]})
        assert create.status_code == 201, create.text
        data = create.json()
        credentials = {"Authorization": f"Bearer {data['token']}"}
        assert "token" not in client.get("/api/auth/plugin-tokens").json()[0]
        with app.state.sessions() as db:
            stored = db.get(PluginToken, data["id"])
            assert stored.digest != data["token"]
        preview = "/api/eda/material-plans/preview"
        assert client.post(preview).status_code == 401
        assert client.get("/api/eda/projects", headers=credentials).json() == []
        assert (
            client.post("/api/eda/projects/1/versions/1/bom-snapshots", headers=credentials).status_code
            == 403
        )
        assert client.get("/api/auth/me", headers=credentials).status_code == 403
        preflight = client.options(
            preview,
            headers={
                "Origin": "https://editor.example",
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "authorization",
            },
        )
        assert preflight.headers["access-control-allow-origin"] == "https://editor.example"
        assert client.delete(f"/api/auth/plugin-tokens/{data['id']}").status_code == 204
        assert client.post(preview, headers=credentials).status_code == 401
        assert client.get("/api/auth/plugin-tokens").json()[0]["revoked"]


def test_credential_expiry(db_url):
    app = create_app(db_url, AuthSettings())
    with local_client(app) as client:
        row = client.post("/api/auth/plugin-tokens", json={"name": "editor"}).json()
        with app.state.sessions.begin() as db:
            db.get(PluginToken, row["id"]).expires_at = utcnow() - timedelta(seconds=1)
        response = client.post(
            "/api/eda/material-plans/preview", headers={"Authorization": "Bearer " + row["token"]}
        )
        assert response.status_code == 401


def test_local_configuration_and_origin(db_url):
    settings = AuthSettings()
    settings.validate_bind("::1")
    with pytest.raises(ValueError):
        settings.validate_bind("0.0.0.0")
    app = create_app(db_url, settings)
    with local_client(app, peer="192.0.2.5") as client:
        assert client.get("/api/auth/me").status_code == 403
    with local_client(app, origin="http://stock.example") as client:
        assert client.get("/api/auth/me").status_code == 403
    with local_client(app) as client:
        assert (
            client.post(
                "/api/auth/plugin-tokens", json={"name": "bench"}, headers={"Origin": "https://other.example"}
            ).status_code
            == 403
        )


def test_forward_auth_proxy_and_logout(db_url):
    settings = AuthSettings(
        mode="forward_auth", public_url="https://stock.example", trusted_proxies=("192.0.2.7/32",)
    )
    app = create_app(db_url, settings)
    with local_client(app, settings.public_url, peer="192.0.2.7") as client:
        assert client.get("/api/auth/me").status_code == 401
        client.headers["X-authentik-uid"] = "reader"
        assert client.get("/api/auth/me").json()["actor"] == "authentik:reader"
        assert client.post("/api/auth/logout").status_code == 403
        response = client.post("/api/auth/logout", headers={"Origin": settings.public_url})
        assert response.json() == {"logout_url": "/outpost.goauthentik.io/sign_out"}
        token = client.post(
            "/api/auth/plugin-tokens", headers={"Origin": settings.public_url}, json={"name": "editor"}
        ).json()["token"]
        del client.headers["X-authentik-uid"]
        assert (
            client.get("/api/eda/projects", headers={"Authorization": f"Bearer {token}"}).status_code == 200
        )
    with local_client(app, settings.public_url, peer="192.0.2.8") as client:
        assert client.get("/api/auth/me", headers={"X-authentik-uid": "reader"}).status_code == 403


def oauth_settings(oidc):
    issuer = "https://id.example"
    return AuthSettings(
        mode="oauth",
        public_url="https://stock.example",
        client_id="partstow",
        client_secret="test-client",
        session_secret="a" * 48,
        allowed_subjects=("42",),
        issuer=issuer if oidc else "",
        authorize_url=issuer + "/authorize",
        token_url=issuer + "/token",
        userinfo_url=issuer + "/profile",
    )


@pytest.mark.parametrize("oidc", [True, False])
def test_authorization_code_session_and_logout(db_url, oidc):
    """Exercise the actual Authlib verifier with an HTTP transport for the fixture IdP."""
    settings = oauth_settings(oidc)
    app = create_app(db_url, settings)
    key = RSAKey.generate_key(parameters={"kid": "fixture"})
    query = {}

    def provider(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("openid-configuration"):
            return httpx.Response(
                200,
                json={
                    "issuer": settings.issuer,
                    "authorization_endpoint": settings.authorize_url,
                    "token_endpoint": settings.token_url,
                    "jwks_uri": settings.issuer + "/keys",
                },
            )
        if request.url.path == "/keys":
            return httpx.Response(200, json={"keys": [key.as_dict(private=False)]})
        if request.url.path == "/profile":
            assert request.headers["authorization"].lower() == "bearer provider-access"
            return httpx.Response(200, json={"id": 42})
        assert request.url.path == "/token"
        assert "code_verifier" in parse_qs(request.content.decode())
        token = {"access_token": "provider-access", "token_type": "Bearer"}
        if oidc:
            now = int(time.time())
            token["id_token"] = jwt.encode(
                {"alg": "RS256", "kid": "fixture"},
                {
                    "iss": settings.issuer,
                    "sub": "42",
                    "aud": settings.client_id,
                    "iat": now,
                    "exp": now + 60,
                    "nonce": query["nonce"][0],
                },
                key,
            )
        return httpx.Response(200, json=token)

    app.state.oauth_client.client_kwargs["transport"] = httpx.MockTransport(provider)
    with local_client(app, settings.public_url) as client:
        assert client.get("/api/auth/me").status_code == 401
        login = client.get("/api/auth/login")
        assert login.status_code == 302, login.text
        query.update(parse_qs(urlsplit(login.headers["location"]).query))
        assert query["redirect_uri"] == [settings.public_url + "/api/auth/callback"]
        assert query["code_challenge_method"] == ["S256"]
        callback = client.get("/api/auth/callback", params={"code": "one-time", "state": query["state"][0]})
        assert callback.status_code == 303, callback.text
        assert "HttpOnly" in callback.headers.get_list("set-cookie")[0]
        assert client.get("/api/auth/me").json()["actor"] == settings.oauth_actor("42")
        with app.state.sessions() as db:
            assert db.scalar(select(WebSession.digest)) != client.cookies.get(SESSION_COOKIE)
        assert client.post("/api/auth/logout").status_code == 403
        assert client.post("/api/auth/logout", headers={"Origin": settings.public_url}).status_code == 200
        assert client.get("/api/auth/me").status_code == 401
        with app.state.sessions() as db:
            assert db.scalar(select(WebSession.digest)) is None


def test_oauth_callback_requires_pending_login(db_url):
    settings = oauth_settings(False)
    app = create_app(db_url, settings)
    with local_client(app, settings.public_url) as client:
        assert (
            client.get("/api/auth/callback", params={"state": "stale", "code": "expired"}).status_code == 401
        )
