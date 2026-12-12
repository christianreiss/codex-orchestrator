import json
import subprocess
from pathlib import Path
from unittest.mock import patch

import pytest

import no_tools

MODEL = {"slug": "gpt-a", "shell_type": "shell_command", "apply_patch_tool_type": "freeform",
         "experimental_supported_tools": ["clock"], "supports_search_tool": True, "tool_mode": "code_mode_only",
         "multi_agent_version": "v2", "context_window": 1000}
# Like gpt-5.5 in Codex 0.177.3: some fields are simply absent.
PLAIN = {key: value for key, value in MODEL.items() if key not in ("tool_mode", "multi_agent_version")}


def write(target, models, returncode=0):
    proc = subprocess.CompletedProcess([], returncode, stdout=json.dumps({"models": models}), stderr="unknown field")
    with patch.object(no_tools.subprocess, "run", return_value=proc) as run:
        no_tools.write_codex_models(str(target))
    return run.call_args.args[0]


def test_the_catalog_names_no_tool_for_any_model(tmp_path):
    target = tmp_path / "models.json"
    cmd = write(target, [MODEL, {**PLAIN, "slug": "gpt-b"}])
    # The same switches a turn uses, so an unknown one fails the build.
    assert cmd == ["codex", *no_tools.CODEX_SWITCHES, "debug", "models", "--bundled"]
    for model in json.loads(target.read_text())["models"]:
        assert model["context_window"] == 1000
        assert (model["tool_mode"], model["shell_type"], model["multi_agent_version"]) == ("direct", "disabled", "disabled")
        assert (model["apply_patch_tool_type"], model["experimental_supported_tools"]) == (None, [])


def test_the_build_fails_on_a_refused_switch_or_a_renamed_field(tmp_path):
    with pytest.raises(SystemExit, match="unknown field"):
        write(tmp_path / "a.json", [MODEL], returncode=1)
    with pytest.raises(SystemExit, match="shell_type"):
        write(tmp_path / "b.json", [{key: value for key, value in MODEL.items() if key != "shell_type"}])
    assert not list(tmp_path.iterdir())


def test_only_a_model_of_the_pinned_cli_uses_the_catalog(tmp_path):
    target = tmp_path / "models.json"
    write(target, [MODEL])
    no_tools._codex_catalog_models.cache_clear()
    try:
        with patch.object(no_tools, "CODEX_MODELS_FILE", str(target)):
            assert no_tools.codex_args(" gpt-a ")[-1] == f'model_catalog_json="{target}"'
            assert no_tools.codex_args("gpt-newer") == list(no_tools.CODEX_SWITCHES)
            assert no_tools.codex_args(None) == list(no_tools.CODEX_SWITCHES)
    finally:
        no_tools._codex_catalog_models.cache_clear()


def test_the_image_ships_the_catalog_and_the_proof():
    dockerfile = (Path(__file__).parent / "Dockerfile").read_text()
    copy = next(line for line in dockerfile.splitlines() if line.startswith("COPY --chmod=0644 app.py"))
    assert " no_tools.py " in copy and " probe_no_tools.py " in copy
    assert "python no_tools.py write-codex-models" in dockerfile
    assert dockerfile.index("write-codex-models") < dockerfile.index("USER nobody")
