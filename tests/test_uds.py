import os
import socket
import stat
import tempfile
import threading
import time
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
import uvicorn

from partstow.auth import AuthSettings
from partstow.main import _bind_uds_socket, create_app


def test_validate_bind_supports_local_uds_and_rejects_invalid():
    local = AuthSettings(mode="local")
    local.validate_bind("0.0.0.0", uds="/tmp/partstow.sock")

    with pytest.raises(ValueError, match="must not be empty"):
        local.validate_bind("127.0.0.1", uds="   ")

    forward = AuthSettings(
        mode="forward_auth",
        public_url="https://stock.example",
        trusted_proxies=("127.0.0.1/32",),
    )
    with pytest.raises(ValueError, match="local authentication mode"):
        forward.validate_bind("127.0.0.1", uds="/tmp/partstow.sock")


def test_bind_uds_socket_permissions_and_stale_socket_cleanup():
    with tempfile.TemporaryDirectory(dir="/tmp", prefix="ps-bind-") as td:
        sock_path = Path(td) / "api.sock"

        # A leftover socket from an unclean exit (bound then closed) is replaced cleanly.
        stale = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        stale.bind(str(sock_path))
        stale.close()
        assert sock_path.exists()

        sock, bound_path = _bind_uds_socket(str(sock_path))
        try:
            assert bound_path == sock_path
            assert stat.S_ISSOCK(os.stat(sock_path).st_mode)
            assert stat.S_IMODE(os.stat(sock_path).st_mode) == 0o600

            # Refuses to take over while another server socket is actively listening.
            with pytest.raises(RuntimeError, match="already active"):
                _bind_uds_socket(str(sock_path))
        finally:
            sock.close()
            sock_path.unlink(missing_ok=True)

        # Refuses to overwrite a non-socket file.
        regular = Path(td) / "not-a-socket"
        regular.write_text("keep", encoding="utf-8")
        with pytest.raises(ValueError, match="non-socket"):
            _bind_uds_socket(str(regular))


def test_live_uvicorn_serves_local_api_over_unix_domain_socket(db_url):
    app = create_app(db_url, AuthSettings(mode="local"))
    with tempfile.TemporaryDirectory(dir="/tmp", prefix="ps-live-") as td:
        os.chmod(td, 0o700)
        sock_path = Path(td) / "srv.sock"
        sock, bound_path = _bind_uds_socket(str(sock_path))
        server = uvicorn.Server(
            uvicorn.Config(app, uds=str(bound_path), proxy_headers=False, log_level="warning")
        )
        thread = threading.Thread(target=lambda: server.run(sockets=[sock]), daemon=True)
        thread.start()
        try:
            deadline = time.monotonic() + 10.0
            while not server.started and time.monotonic() < deadline:
                assert thread.is_alive(), "Uvicorn server thread exited prematurely"
                time.sleep(0.02)
            assert server.started

            transport = httpx.HTTPTransport(uds=str(bound_path))
            with httpx.Client(transport=transport, base_url="http://localhost") as client:
                health = client.get("/health")
                assert health.status_code == 200
                assert health.json() == {"status": "ok"}

                me = client.get("/api/auth/me")
                assert me.status_code == 200
                assert me.json() == {"actor": "local", "mode": "local"}

                created = client.post(
                    "/api/parts",
                    json={"sku": "C9001", "name": "UDS Resistor", "location": "A1"},
                    headers={"Idempotency-Key": str(uuid4()), "Origin": "http://localhost"},
                )
                assert created.status_code == 201, created.text
                assert created.json()["sku"] == "C9001"

                listed = client.get("/api/parts")
                assert listed.status_code == 200
                assert any(item["sku"] == "C9001" for item in listed.json())

                native_post = client.post(
                    "/api/parts",
                    json={"sku": "C9002", "name": "Native Client Resistor", "location": "A2"},
                    headers={"Idempotency-Key": str(uuid4())},
                )
                assert native_post.status_code == 201, native_post.text

                evil = client.get("/api/parts", headers={"Host": "evil.example"})
                assert evil.status_code == 403
        finally:
            server.should_exit = True
            thread.join(timeout=10.0)
            sock.close()
            bound_path.unlink(missing_ok=True)


def test_cli_serve_uds_cleans_socket_on_sigterm():
    import signal
    import subprocess
    import sys

    with tempfile.TemporaryDirectory(dir="/tmp", prefix="ps-cli-") as td:
        os.chmod(td, 0o700)
        db_path = Path(td) / "sub" / "cli.db"
        sock_path = Path(td) / "cli.sock"
        env = os.environ.copy()
        env["PARTSTOW_DATABASE_URL"] = f"sqlite:///{db_path}"
        env["PARTSTOW_AUTH_MODE"] = "local"
        proc = subprocess.Popen(
            [sys.executable, "-m", "partstow.main", "serve", "--uds", str(sock_path)],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        try:
            deadline = time.monotonic() + 15.0
            ready = False
            with httpx.Client(transport=httpx.HTTPTransport(uds=str(sock_path)), base_url="http://localhost") as client:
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
        finally:
            proc.send_signal(signal.SIGTERM)
            proc.wait(timeout=10.0)
            assert not sock_path.exists()

