#!/usr/bin/env python3
"""
Base-10 auto-version bumper for BinMusic (max 10 per level).
Examples:
  1.0.10  -> 1.1.0
  1.10.10 -> 2.0.0

Writes the bumped version to:
  - version.json
  - frontend/src/version.ts
  - frontend/public/version.json
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import time
from pathlib import Path
from typing import Optional

ROOT_DIR = Path(__file__).resolve().parent.parent
DEFAULT_VERSION = "1.0.0"
BOOT_LOCK_PATH = Path(
    "/tmp/binmusic_boot_bump.lock" if os.name != "nt" else os.path.join(tempfile.gettempdir(), "binmusic_boot_bump.lock")
)


def next_version_base10(current: str) -> str:
    try:
        parts = [int(p) for p in str(current or "").strip().split(".")]
        if len(parts) != 3 or any(p < 0 for p in parts):
            raise ValueError("Invalid version format")
        major, minor, patch = parts
    except Exception:
        major, minor, patch = 1, 0, 0

    patch += 1
    if patch > 10:
        patch = 0
        minor += 1
    if minor > 10:
        minor = 0
        major += 1

    return f"{major}.{minor}.{patch}"


def read_current_version(root_dir: Optional[Path] = None) -> str:
    base = Path(root_dir) if root_dir else ROOT_DIR
    version_file = base / "version.json"
    if version_file.exists():
        try:
            data = json.loads(version_file.read_text(encoding="utf-8"))
            ver = str(data.get("version") or "").strip()
            if ver:
                return ver
        except Exception:
            pass
    return DEFAULT_VERSION


def write_version_files(version: str, root_dir: Optional[Path] = None) -> None:
    base = Path(root_dir) if root_dir else ROOT_DIR
    build_id = str(int(time.time() * 1000))

    root_version_path = base / "version.json"
    root_version_path.write_text(
        json.dumps({"version": version}, indent=2) + "\n",
        encoding="utf-8",
    )

    frontend_src_version = base / "frontend" / "src" / "version.ts"
    frontend_src_version.parent.mkdir(parents=True, exist_ok=True)
    frontend_src_version.write_text(
        f'export const APP_VERSION = "{version}";\n',
        encoding="utf-8",
    )

    frontend_public_version = base / "frontend" / "public" / "version.json"
    frontend_public_version.parent.mkdir(parents=True, exist_ok=True)
    frontend_public_version.write_text(
        json.dumps({"version": version, "buildId": build_id}, indent=2) + "\n",
        encoding="utf-8",
    )


def bump_version(root_dir: Optional[Path] = None, lock_by_ppid: bool = False) -> str:
    """
    Bumps version.json according to the base-10 rule (max 10 per level).
    When lock_by_ppid=True (used by FastAPI lifespan), checks /tmp/binmusic_boot_bump.lock
    keyed by parent PID so Uvicorn reload workers don't double-bump on the same boot.
    """
    base = Path(root_dir) if root_dir else ROOT_DIR
    if lock_by_ppid:
        ppid_marker = str(os.getppid())
        try:
            if BOOT_LOCK_PATH.exists():
                existing = BOOT_LOCK_PATH.read_text(encoding="utf-8").strip()
                if existing == ppid_marker:
                    return read_current_version(base)
        except Exception:
            pass

    current = read_current_version(base)
    bumped = next_version_base10(current)
    write_version_files(bumped, base)

    if lock_by_ppid:
        try:
            BOOT_LOCK_PATH.parent.mkdir(parents=True, exist_ok=True)
            BOOT_LOCK_PATH.write_text(str(os.getppid()), encoding="utf-8")
        except Exception:
            pass

    return bumped


def main() -> int:
    new_ver = bump_version(ROOT_DIR, lock_by_ppid=False)
    print(f"BinMusic version bumped to v{new_ver}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
