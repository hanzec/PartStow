#!/usr/bin/env python3
"""Build the standalone PyInstaller PartStow backend sidecar binary for Tauri."""

from __future__ import annotations

import os
import platform
import shutil
import subprocess
import sys
from pathlib import Path


def detect_target_triple() -> str:
    if rustc := shutil.which("rustc"):
        out = subprocess.check_output([rustc, "-vV"], text=True)
        for line in out.splitlines():
            if line.startswith("host:"):
                return line.split(":", 1)[1].strip()
    machine = platform.machine().lower()
    if sys.platform.startswith("linux"):
        arch = {"x86_64": "x86_64", "amd64": "x86_64", "aarch64": "aarch64", "arm64": "aarch64"}.get(
            machine, machine
        )
        return f"{arch}-unknown-linux-gnu"
    if sys.platform == "darwin":
        arch = {"x86_64": "x86_64", "arm64": "aarch64"}.get(machine, machine)
        return f"{arch}-apple-darwin"
    if sys.platform == "win32":
        arch = {"amd64": "x86_64", "x86_64": "x86_64", "arm64": "aarch64"}.get(machine, machine)
        return f"{arch}-pc-windows-msvc"
    raise RuntimeError(f"Unsupported host platform: {sys.platform} / {machine}")


def main() -> None:
    repo_root = Path(__file__).resolve().parents[2]
    desktop_dir = repo_root / "desktop"
    entry = desktop_dir / "pyinstaller_entry.py"
    migrations_dir = repo_root / "partstow" / "migrations"
    binaries_dir = desktop_dir / "src-tauri" / "binaries"
    build_dir = desktop_dir / ".pyinstaller-build"
    dist_dir = build_dir / "dist"
    work_dir = build_dir / "work"
    spec_dir = build_dir / "spec"

    for directory in (binaries_dir, dist_dir, work_dir, spec_dir):
        directory.mkdir(parents=True, exist_ok=True)

    triple = os.environ.get("TAURI_ENV_TARGET_TRIPLE") or detect_target_triple()
    ext = ".exe" if "windows" in triple else ""
    output_name = f"partstow-server-{triple}"
    add_data_sep = ";" if os.name == "nt" else ":"

    pyinstaller_args = [
        "--noconfirm",
        "--clean",
        "--onefile",
        "--name",
        output_name,
        "--distpath",
        str(dist_dir),
        "--workpath",
        str(work_dir),
        "--specpath",
        str(spec_dir),
        "--paths",
        str(repo_root),
        "--add-data",
        f"{migrations_dir}{add_data_sep}partstow/migrations",
        "--hidden-import",
        "partstow.config",
        "--hidden-import",
        "partstow.migrations.env",
        "--hidden-import",
        "tomllib",
        "--hidden-import",
        "sqlite3",
        "--collect-submodules",
        "uvicorn",
        "--collect-submodules",
        "sqlalchemy.dialects.sqlite",
        "--collect-submodules",
        "pymysql",
        str(entry),
    ]

    if os.environ.get("PARTSTOW_SKIP_UV") != "1" and shutil.which("uv"):
        cmd = ["uv", "run", "--project", str(repo_root), "--with", "pyinstaller", "pyinstaller", *pyinstaller_args]
    else:
        cmd = [sys.executable, "-m", "PyInstaller", *pyinstaller_args]

    print(f"Building PartStow sidecar for {triple}...")
    subprocess.run(cmd, cwd=repo_root, check=True)

    built_bin = dist_dir / f"{output_name}{ext}"
    target_bin = binaries_dir / f"{output_name}{ext}"
    if not built_bin.exists():
        raise FileNotFoundError(f"Expected PyInstaller output at {built_bin}")
    shutil.copy2(built_bin, target_bin)
    if os.name != "nt":
        target_bin.chmod(0o755)
    print(f"Sidecar written to {target_bin} ({target_bin.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
