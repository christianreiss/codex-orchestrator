#!/usr/bin/env python3
"""Retain each accepted FreeBSD package in the installation's digest-addressed bakery."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import tempfile
from urllib.parse import quote
from urllib.request import urlopen

MANIFEST = Path(__file__).resolve().parents[1] / "cxx/internal/codex/pfsense-ports.json"
UPSTREAM = "https://pkg.freebsd.org/FreeBSD:16:amd64/latest/All/Hashed/"


def verify(path, expected):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    if digest.hexdigest() != expected:
        raise ValueError(f"{path}: expected SHA-256 {expected}, got {digest.hexdigest()}")


def publish(root, source):
    # New package directories must be traversable by the unprivileged API.
    for directory in (root.parent, root):
        if not directory.exists():
            directory.mkdir(parents=True, exist_ok=True)
            directory.chmod(0o755)
    for port in json.loads(MANIFEST.read_text()):
        name, digest = port["name"], port["sha256"]
        target = root / (digest + ".pkg")
        if not target.exists():
            with tempfile.NamedTemporaryFile(dir=root, prefix=".port-", delete=False) as stage:
                staged = Path(stage.name)
                try:
                    archive = (source / name).open("rb") if source else urlopen(UPSTREAM + quote(name), timeout=120)
                    with archive:
                        shutil.copyfileobj(archive, stage)
                    stage.flush()
                    verify(staged, digest)
                    staged.chmod(0o644)
                    try:
                        os.link(staged, target)
                    except FileExistsError:
                        pass  # A concurrent publisher created it. Verify the winner below.
                finally:
                    staged.unlink()
        verify(target, digest)
        print(f"Verified pfSense bakery package {name} {digest}", flush=True)
    # A failed/incomplete set must never advance the target for requesting hosts.
    with tempfile.NamedTemporaryFile(dir=root, mode="w", prefix=".version-", delete=False) as stage:
        version = Path(stage.name)
        try:
            stage.write("0.171.0\n")
            stage.flush()
            version.chmod(0o644)
            version.replace(root / "accepted-version")
        finally:
            version.unlink(missing_ok=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("--source", type=Path, help="directory of original package filenames for an offline seed")
    parser.add_argument("--if-enabled", action="store_true", help="skip unless the pilot was seeded or CXX_PFSENSE_PORTS=1")
    args = parser.parse_args()
    if args.if_enabled and os.environ.get("CXX_PFSENSE_PORTS") != "1" and not (args.root / "accepted-version").exists():
        print("Skipping optional pfSense pilot packages (enable with CXX_PFSENSE_PORTS=1)")
    else:
        publish(args.root, args.source)
