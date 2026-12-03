import os

from fastapi.testclient import TestClient

from partstow.auth import AuthSettings
from partstow.main import create_app


def test_spa_serving_keeps_api_404_and_enforces_auth(db_url, tmp_path):
    web_dir = tmp_path / "web_dist"
    assets_dir = web_dir / "assets"
    static_dir = web_dir / "static"
    assets_dir.mkdir(parents=True)
    static_dir.mkdir(parents=True)
    (web_dir / "index.html").write_text(
        "<!doctype html><html><body>PartStow SPA</body></html>", encoding="utf-8"
    )
    (assets_dir / "app.js").write_text("console.log('ok');", encoding="utf-8")
    (static_dir / "logo.svg").write_text("<svg xmlns='http://www.w3.org/2000/svg'></svg>", encoding="utf-8")

    prev = os.environ.get("PARTSTOW_WEB_DIR")
    os.environ["PARTSTOW_WEB_DIR"] = str(web_dir)
    try:
        spa_app = create_app(
            db_url,
            AuthSettings(
                mode="oauth",
                public_url="https://stock.example",
                client_id="partstow",
                client_secret="secret",
                session_secret="x" * 40,
                allowed_subjects=("42",),
                issuer="https://id.example",
            ),
        )
    finally:
        if prev is None:
            os.environ.pop("PARTSTOW_WEB_DIR", None)
        else:
            os.environ["PARTSTOW_WEB_DIR"] = prev

    with TestClient(spa_app, base_url="https://stock.example", client=("127.0.0.1", 1234)) as client:
        root = client.get("/")
        assert root.status_code == 200
        assert "PartStow SPA" in root.text
        asset = client.get("/assets/app.js")
        assert asset.status_code == 200
        assert "console.log" in asset.text
        logo = client.get("/static/logo.svg")
        assert logo.status_code == 200
        assert "<svg" in logo.text
        route = client.get("/inventory")
        assert route.status_code == 200
        assert "PartStow SPA" in route.text
        assert client.get("/api/auth/me").status_code == 401
        assert client.get("/api/parts").status_code == 401
        assert client.get("/assets/missing.js").status_code == 404
        assert client.get("/static/missing.svg").status_code == 404
        assert client.get("/", headers={"Host": "evil.example"}).status_code == 403

    local_app = create_app(db_url)
    with TestClient(local_app, base_url="http://127.0.0.1:8765", client=("127.0.0.1", 1234)) as local_client:
        missing_api = local_client.get("/api/does-not-exist")
        assert missing_api.status_code == 404
        assert missing_api.json() == {"detail": "Not Found"}
