"""Exercise manifest selection, checksums and version refusal without networking."""
import hashlib
import json
import os
import re
from pathlib import Path
import shutil
import subprocess

import pytest

INSTALLER = Path(__file__).with_name("install-kimi.sh")
README = Path(__file__).with_name("README.md")
PINS = {"linux-x64": "6c2beb8e2c9aa8f5e98e5d0aca1be6e760a489943ad859946ae5bb61939210f6",
        "linux-arm64": "1a404e7b5918590c03454d99b323cdffb8334752fef20bee955000f7dbf557e3"}


def fixture_installer(tmp_path, platform, checksum):
    """The shipped installer with one platform's pin swapped for the fixture binary's digest."""
    source = INSTALLER.read_text()
    assert PINS[platform] in source
    copy = tmp_path / "install-kimi.sh"
    copy.write_text(source.replace(PINS[platform], checksum))
    return copy


def fake_curl(tmp_path):
    tools = tmp_path / "bin"
    tools.mkdir()
    curl = tools / "curl"
    curl.write_text('''#!/bin/sh
set -eu
printf '%s\\n' "$2" >> "$FIXTURE/fetched"
case "$2" in
  */manifest.json) cp "$FIXTURE/manifest" "$4" ;;
  */kimi.bin) cp "$FIXTURE/binary" "$4" ;;
  *) exit 99 ;;
esac
''')
    curl.chmod(0o755)
    return tools


@pytest.mark.parametrize("arch,platform", [("amd64", "linux-x64"), ("arm64", "linux-arm64")])
@pytest.mark.parametrize("failure", [None, "checksum", "version", "path", "missing"])
def test_verified_manifest_install_or_refusal(tmp_path, arch, platform, failure):
    if not shutil.which("jq"):
        pytest.skip("jq required by installer")
    fixture = tmp_path / "fixtures"
    fixture.mkdir()
    binary = b'#!/bin/sh\nprintf "2.11.0\\n"\n' if failure != "version" else b'#!/bin/sh\nprintf "2.0.0\\n"\n'
    (fixture / "binary").write_bytes(binary)
    checksum = hashlib.sha256(binary).hexdigest() if failure != "checksum" else "0" * 64
    entry = {"filename": "kimi.bin" if failure != "path" else "../unsafe", "checksum": checksum}
    (fixture / "manifest").write_text(json.dumps({"platforms": {platform: entry} if failure != "missing" else {}}))
    tools = fake_curl(tmp_path)
    installer = fixture_installer(tmp_path, platform, hashlib.sha256(binary).hexdigest())
    destination = tmp_path / "installed"
    result = subprocess.run(["sh", str(installer), arch], capture_output=True, text=True,
                            env={**os.environ, "PATH": f"{tools}:{os.defpath}", "FIXTURE": str(fixture),
                                 "KIMI_INSTALL_PATH": str(destination)}, timeout=10)
    if failure:
        assert result.returncode != 0
        assert not destination.exists()
    else:
        assert result.returncode == 0, result.stderr
        assert destination.read_bytes() == binary
        assert destination.stat().st_mode & 0o777 == 0o755


def test_unsupported_architecture_does_not_install(tmp_path):
    destination = tmp_path / "installed"
    result = subprocess.run(["sh", str(INSTALLER), "ppc64le"], capture_output=True, text=True,
                            env={**os.environ, "KIMI_INSTALL_PATH": str(destination)})
    assert result.returncode != 0 and not destination.exists()
    assert "Unsupported Kimi architecture" in result.stderr


def test_pins_are_the_digests_the_readme_records():
    readme = README.read_text()
    source = INSTALLER.read_text()
    for platform, digest in PINS.items():
        assert digest in readme, platform
        assert re.search(rf"^\s*{re.escape(platform)}\)\s*pinned={digest}\s*;;", source, re.MULTILINE), platform


@pytest.mark.parametrize("arch,platform", [("amd64", "linux-x64"), ("arm64", "linux-arm64")])
def test_a_manifest_that_disagrees_with_the_pin_installs_nothing(tmp_path, arch, platform):
    """A manifest and binary that agree with each other but not with the pin are refused."""
    if not shutil.which("jq"):
        pytest.skip("jq required by installer")
    fixture = tmp_path / "fixtures"
    fixture.mkdir()
    binary = b'#!/bin/sh\nprintf "2.11.0\\n"\n'
    (fixture / "binary").write_bytes(binary)
    entry = {"filename": "kimi.bin", "checksum": hashlib.sha256(binary).hexdigest()}
    (fixture / "manifest").write_text(json.dumps({"platforms": {platform: entry}}))
    destination = tmp_path / "installed"
    result = subprocess.run(["sh", str(INSTALLER), arch], capture_output=True, text=True,
                            env={**os.environ, "PATH": f"{fake_curl(tmp_path)}:{os.defpath}", "FIXTURE": str(fixture),
                                 "KIMI_INSTALL_PATH": str(destination)}, timeout=10)
    assert result.returncode != 0
    assert not destination.exists()
    assert "pinned" in result.stderr
    assert "kimi.bin" not in (fixture / "fetched").read_text()


def test_another_version_fails_before_any_download(tmp_path):
    fixture = tmp_path / "fixtures"
    fixture.mkdir()
    destination = tmp_path / "installed"
    result = subprocess.run(["sh", str(INSTALLER), "amd64"], capture_output=True, text=True,
                            env={**os.environ, "PATH": f"{fake_curl(tmp_path)}:{os.defpath}", "FIXTURE": str(fixture),
                                 "KIMI_VERSION": "2.9.0", "KIMI_INSTALL_PATH": str(destination)}, timeout=10)
    assert result.returncode != 0 and not destination.exists()
    assert "pins Kimi 2.11.0" in result.stderr
    assert not (fixture / "fetched").exists()
