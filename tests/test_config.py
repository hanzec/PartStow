import json
import os

import pytest
from fastapi.testclient import TestClient

from partstow.auth import AuthSettings
from partstow.config import load_server_config, mask_database_url, normalize_database_url
from partstow.core import database_url
from partstow.main import create_app


def test_normalize_and_mask_database_urls():
    assert normalize_database_url("mysql://user:secret@db.internal:3306/partstow?charset=utf8mb4") == (
        "mysql+pymysql://user:secret@db.internal:3306/partstow?charset=utf8mb4"
    )
    assert normalize_database_url("mysql+pymysql://user:secret@127.0.0.1:3306/ps") == (
        "mysql+pymysql://user:secret@127.0.0.1:3306/ps"
    )
    assert mask_database_url("mysql://user:s3cr3t@127.0.0.1:3306/partstow") == (
        "mysql+pymysql://user:***@127.0.0.1:3306/partstow"
    )
    with pytest.raises(ValueError, match="SQLite or MySQL"):
        normalize_database_url("postgresql://user:pass@localhost/db")


def test_json_and_toml_config_loading_and_env_override(tmp_path, monkeypatch):
    monkeypatch.delenv("PARTSTOW_DATABASE_URL", raising=False)
    monkeypatch.delenv("PARTSTOW_CONFIG", raising=False)
    monkeypatch.delenv("PARTSTOW_AUTH_MODE", raising=False)
    monkeypatch.delenv("PARTSTOW_PUBLIC_URL", raising=False)
    monkeypatch.delenv("PARTSTOW_TRUSTED_PROXIES", raising=False)

    toml_cfg = tmp_path / "partstow.toml"
    toml_cfg.write_text(
        """
[database]
url = "mysql://app:pw123@10.0.0.5:3306/partstow"

[server]
host = "127.0.0.1"
port = 9123

[auth]
mode = "forward_auth"
public_url = "https://stock.example"
trusted_proxies = ["127.0.0.1/32"]
eda_origins = ["https://eda.example"]
""".strip(),
        encoding="utf-8",
    )

    loaded = load_server_config(toml_cfg)
    assert loaded.config_path == toml_cfg.resolve()
    assert loaded.database_url == "mysql+pymysql://app:pw123@10.0.0.5:3306/partstow"
    assert loaded.host == "127.0.0.1"
    assert loaded.port == 9123

    monkeypatch.setenv("PARTSTOW_CONFIG", str(toml_cfg))
    assert database_url() == "mysql+pymysql://app:pw123@10.0.0.5:3306/partstow"

    settings = AuthSettings.from_env()
    assert settings.mode == "forward_auth"
    assert settings.public_url == "https://stock.example"
    assert settings.trusted_proxies == ("127.0.0.1/32",)
    assert settings.eda_origins == ("https://eda.example",)

    # Environment variable explicitly overrides config file database URL.
    sqlite_override = f"sqlite:///{tmp_path / 'override.db'}"
    monkeypatch.setenv("PARTSTOW_DATABASE_URL", sqlite_override)
    assert database_url() == sqlite_override

    # JSON config format also works cleanly.
    json_cfg = tmp_path / "server.json"
    json_cfg.write_text(
        json.dumps(
            {
                "database": {"url": f"sqlite:///{tmp_path / 'desktop.db'}"},
                "auth": {"mode": "local"},
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.delenv("PARTSTOW_DATABASE_URL")
    monkeypatch.setenv("PARTSTOW_CONFIG", str(json_cfg))
    assert load_server_config().database_url == f"sqlite:///{tmp_path / 'desktop.db'}"


def test_system_config_endpoint_masks_credentials_and_exposes_metadata(tmp_path, monkeypatch):
    sqlite_file = tmp_path / "app.db"
    cfg_path = tmp_path / "server.json"
    cfg_path.write_text(
        json.dumps({"database": {"url": f"sqlite:///{sqlite_file}"}, "auth": {"mode": "local"}}),
        encoding="utf-8",
    )
    monkeypatch.setenv("PARTSTOW_CONFIG", str(cfg_path))
    monkeypatch.delenv("PARTSTOW_DATABASE_URL", raising=False)

    from partstow.main import migrate

    migrate()
    app = create_app()
    with TestClient(app, base_url="http://localhost", client=("127.0.0.1", 44100)) as client:
        res = client.get("/api/system/config")
        assert res.status_code == 200
        body = res.json()
        assert body["config_path"] == str(cfg_path.resolve())
        assert body["database_backend"] == "sqlite"
        assert str(sqlite_file) in body["database_url_masked"]
        assert body["auth_mode"] == "local"


def test_cli_serve_with_external_config_file_over_uds():
    import signal
    import subprocess
    import sys
    import tempfile
    import time
    from pathlib import Path

    import httpx

    with tempfile.TemporaryDirectory(dir="/tmp", prefix="ps-cfgcli-") as td:
        os.chmod(td, 0o700)
        db_file = Path(td) / "sub" / "custom.db"
        sock_path = Path(td) / "srv.sock"
        cfg_file = Path(td) / "server.json"
        cfg_file.write_text(
            json.dumps(
                {
                    "database": {"url": f"sqlite:///{db_file}"},
                    "auth": {"mode": "local"},
                }
            ),
            encoding="utf-8",
        )
        env = os.environ.copy()
        env.pop("PARTSTOW_DATABASE_URL", None)
        env.pop("PARTSTOW_CONFIG", None)
        proc = subprocess.Popen(
            [sys.executable, "-m", "partstow.main", "serve", "--config", str(cfg_file), "--uds", str(sock_path)],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        try:
            deadline = time.monotonic() + 15.0
            with httpx.Client(transport=httpx.HTTPTransport(uds=str(sock_path)), base_url="http://localhost") as client:
                ready = False
                while time.monotonic() < deadline:
                    assert proc.poll() is None, f"CLI exited early:\n{proc.stdout.read()}"
                    if sock_path.exists():
                        try:
                            if client.get("/health").status_code == 200:
                                ready = True
                                break
                        except httpx.HTTPError:
                            pass
                    time.sleep(0.05)
                assert ready
                sys_res = client.get("/api/system/config")
                assert sys_res.status_code == 200
                data = sys_res.json()
                assert data["config_path"] == str(cfg_file.resolve())
                assert data["database_backend"] == "sqlite"
                assert str(db_file) in data["database_url_masked"]
                assert db_file.is_file()
        finally:
            proc.send_signal(signal.SIGTERM)
            proc.wait(timeout=10.0)

