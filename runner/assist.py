"""Skill and project drafts: the three admin assist endpoints behind one engine turn.

The request models, the prompts, the JSON clean-up and the engine turn live
here; `app.py` keeps the routes and the shared-secret guard.
"""

import json
import shutil
from typing import Literal, Optional

from fastapi import HTTPException
from pydantic import BaseModel, Field

import engines
from engine_env import DEFAULT_TIMEOUT


class SkillGenerateRequest(BaseModel):
    auth_json: dict = Field(..., description="auth.json payload used for Codex auth")
    prompt: str = Field(..., description="Free-text operator request for the skill")
    slug_hint: Optional[str] = Field(None, description="Optional slug hint from the UI")
    engine: Literal["codex", "claude", "grok", "kimi"] = Field("codex", description="AI engine to use")
    timeout_seconds: Optional[float] = Field(
        None, description="Timeout for the generation call (seconds)"
    )


class SkillAssistMessage(BaseModel):
    role: str = Field(..., description="Conversation role (user or assistant)")
    content: str = Field(..., description="Conversation message content")


class SkillAssistDraft(BaseModel):
    slug: Optional[str] = Field(None, description="Current skill slug")
    display_name: Optional[str] = Field(None, description="Current skill name")
    description: Optional[str] = Field(None, description="Current skill description")
    tags: list[str] = Field(default_factory=list, description="Current skill tags")
    what: Optional[str] = Field(None, description="Current What-this-skill-does section")
    when: Optional[str] = Field(None, description="Current When-to-use section")
    steps: Optional[str] = Field(None, description="Current Step-by-step section")


class SkillAssistRequest(BaseModel):
    auth_json: dict = Field(..., description="auth.json payload used for Codex auth")
    messages: list[SkillAssistMessage] = Field(..., description="Conversation history")
    skill: SkillAssistDraft = Field(..., description="Current skill draft")
    mode: str = Field("new", description="Whether the skill is new or existing")
    slug_locked: bool = Field(False, description="Whether the slug must stay unchanged")
    engine: Literal["codex", "claude", "grok", "kimi"] = Field("codex", description="AI engine to use")
    timeout_seconds: Optional[float] = Field(
        None, description="Timeout for the assist call (seconds)"
    )


class ProjectAssistRequest(BaseModel):
    auth_json: dict = Field(..., description="auth.json payload used for Codex auth")
    slug: str = Field(..., description="Project slug")
    project: dict = Field(..., description="Current project snapshot for drafting")
    engine: Literal["codex", "claude", "grok", "kimi"] = Field("codex", description="AI engine to use")
    timeout_seconds: Optional[float] = Field(
        None, description="Timeout for the assist call (seconds)"
    )


def _sanitize_skill_line(value: str, *, max_len: int = 200) -> str:
    sanitized = " ".join(value.replace("\r", "\n").split()).strip(" \t\n\r`\"'-")
    if len(sanitized) > max_len:
        sanitized = sanitized[: max_len - 3].rstrip(" ,;:.") + "..."
    return sanitized


def _sanitize_skill_section(value: str) -> str:
    lines = [line.rstrip() for line in value.replace("\r\n", "\n").split("\n")]
    while lines and lines[0] == "":
        lines.pop(0)
    while lines and lines[-1] == "":
        lines.pop()
    return "\n".join(lines).strip()


def _sanitize_project_section(value: str, *, max_len: int = 4000) -> str:
    sanitized = _sanitize_skill_section(value)
    if len(sanitized) > max_len:
        sanitized = sanitized[: max_len - 3].rstrip(" \n\r\t") + "..."
    return sanitized


def _sanitize_skill_tags(value: object) -> list[str]:
    if not isinstance(value, list):
        return []

    tags: list[str] = []
    for item in value:
        if not isinstance(item, str):
            continue
        tag = _sanitize_skill_line(item, max_len=60)
        if tag and tag not in tags:
            tags.append(tag)
    return tags


def _extract_json_payload(text: str) -> dict:
    candidate = text.strip()
    if candidate.startswith("```") and candidate.endswith("```"):
        lines = candidate.splitlines()
        if len(lines) >= 3:
            candidate = "\n".join(lines[1:-1]).strip()
    parsed = json.loads(candidate)
    if not isinstance(parsed, dict):
        raise ValueError("runner response was not a JSON object")
    return parsed


def _normalize_generated_skill(data: dict) -> dict:
    required_keys = ["slug", "display_name", "description", "what", "when", "steps"]
    for key in required_keys:
        if not isinstance(data.get(key), str) or not data[key].strip():
            raise ValueError(f"missing required field: {key}")

    return {
        "slug": _sanitize_skill_line(data["slug"], max_len=255),
        "display_name": _sanitize_skill_line(data["display_name"], max_len=120),
        "description": _sanitize_skill_line(data["description"], max_len=180),
        "tags": _sanitize_skill_tags(data.get("tags", [])),
        "what": _sanitize_skill_section(data["what"]),
        "when": _sanitize_skill_section(data["when"]),
        "steps": _sanitize_skill_section(data["steps"]),
    }


def _normalize_assisted_skill(data: dict) -> dict:
    normalized = _normalize_generated_skill(data)
    assistant_message = _sanitize_skill_line(data.get("assistant_message", ""), max_len=240)
    if not assistant_message:
        raise ValueError("missing required field: assistant_message")
    normalized["assistant_message"] = assistant_message
    return normalized


def _normalize_assisted_project(data: dict) -> dict:
    assistant_message = _sanitize_skill_line(data.get("assistant_message", ""), max_len=240)
    if not assistant_message:
        raise ValueError("missing required field: assistant_message")

    def _string_value(key: str) -> str:
        value = data.get(key, "")
        return value if isinstance(value, str) else ""

    return {
        "assistant_message": assistant_message,
        "title": _sanitize_skill_line(_string_value("title"), max_len=120),
        "name": _sanitize_skill_line(_string_value("name"), max_len=120),
        "description": _sanitize_skill_line(_string_value("description"), max_len=220),
        "roster_markdown": _sanitize_project_section(_string_value("roster_markdown"), max_len=4000),
    }


def _skill_generation_prompt(prompt: str, slug_hint: str) -> str:
    slug_hint_block = f"Existing slug hint: {slug_hint}\n\n" if slug_hint else ""
    return (
        "You are generating a Codex SKILL.md draft for an admin dashboard.\n"
        "Return exactly one JSON object and nothing else.\n"
        "Required keys: slug, display_name, description, tags, what, when, steps.\n"
        "Rules:\n"
        "- slug: lowercase letters/numbers/dot/underscore/dash only\n"
        "- display_name: short human label\n"
        "- description: one sentence for search/results\n"
        "- tags: short string array\n"
        "- what/when/steps: plain text sections, no markdown headings\n"
        "- steps should be concise operator instructions with guardrails and success signals\n\n"
        f"{slug_hint_block}"
        "Operator request:\n"
        f"{prompt}"
    )


def _skill_assist_prompt(payload: SkillAssistRequest) -> str:
    skill = {
        "slug": payload.skill.slug or "",
        "display_name": payload.skill.display_name or "",
        "description": payload.skill.description or "",
        "tags": payload.skill.tags or [],
        "what": payload.skill.what or "",
        "when": payload.skill.when or "",
        "steps": payload.skill.steps or "",
    }
    messages = [
        {"role": message.role, "content": message.content}
        for message in payload.messages
    ]
    slug_rule = (
        f'- Keep slug exactly "{skill["slug"]}" because it is locked.\n'
        if payload.slug_locked and skill["slug"]
        else "- Slug may change if the conversation requires it.\n"
    )
    return (
        "You are revising a Codex SKILL.md draft inside an admin dashboard.\n"
        "Return exactly one JSON object and nothing else.\n"
        "Required keys: assistant_message, slug, display_name, description, tags, what, when, steps.\n"
        "Rules:\n"
        "- assistant_message: short plain-text explanation of what changed\n"
        "- slug: lowercase letters/numbers/dot/underscore/dash only\n"
        "- display_name: short human label\n"
        "- description: one sentence for search/results\n"
        "- tags: short string array\n"
        "- what/when/steps: plain text sections, no markdown headings\n"
        "- steps should be concise operator instructions with guardrails and success signals\n"
        f'- Mode: {payload.mode}\n'
        f"- Slug locked: {'yes' if payload.slug_locked else 'no'}\n"
        f"{slug_rule}\n"
        "Current skill draft JSON:\n"
        f"{json.dumps(skill, ensure_ascii=False)}\n\n"
        "Conversation history JSON:\n"
        f"{json.dumps(messages, ensure_ascii=False)}"
    )


def _project_assist_prompt(payload: ProjectAssistRequest) -> str:
    snapshot = json.dumps(payload.project, ensure_ascii=False)
    return (
        "You are drafting safe autofill suggestions for an admin project workspace.\n"
        "Return exactly one JSON object and nothing else.\n"
        "Required keys: assistant_message, title, name, description, roster_markdown.\n"
        "Rules:\n"
        "- assistant_message: short plain-text summary of what you could infer\n"
        "- title: short human-facing project title; empty string if uncertain\n"
        "- name: short internal/project label; empty string if uncertain\n"
        "- description: one sentence describing what the project is doing and why; empty string if uncertain\n"
        "- roster_markdown: concise markdown bullets or short prose for ownership/handoff context; empty string if current context is too weak\n"
        "- Prefer conservative inference from the provided project snapshot only\n"
        "- Do not invent domains, systems, owners, or requirements not supported by the snapshot\n"
        "- If a current value is already strong and you would not improve it, repeat it or return an empty string\n\n"
        f"Project slug: {payload.slug}\n\n"
        "Current project snapshot JSON:\n"
        f"{snapshot}"
    )


def generate_skill(payload: SkillGenerateRequest) -> dict:
    prompt = payload.prompt.strip()
    slug_hint = (payload.slug_hint or "").strip()
    if prompt == "":
        raise HTTPException(status_code=400, detail="prompt is required")

    engine = payload.engine
    env, home_dir, _ = engines.prepare_env(payload.auth_json, engine)
    try:
        timeout = payload.timeout_seconds or DEFAULT_TIMEOUT
        proc, latency_ms = engines.run(_skill_generation_prompt(prompt, slug_hint), env, timeout, engine)
        stdout = (proc.stdout or "").strip()
        stderr = (proc.stderr or "").strip()

        try:
            generated = _normalize_generated_skill(_extract_json_payload(stdout))
        except Exception as exc:
            generated = None
            parse_error = str(exc)
        else:
            parse_error = ""

        ok = proc.returncode == 0 and generated is not None
        result = {
            "status": "ok" if ok else "fail",
            "latency_ms": latency_ms,
            "reachable": True,
            engines.version_key(engine): engines.version(env, engine),
        }
        if ok and generated is not None:
            result.update(generated)
            return result

        parts = [p for p in [parse_error, stderr, stdout] if p]
        message = "\n".join(parts).strip()
        result["reason"] = message[:600] if message else "skill generation failed"
        return result
    finally:
        shutil.rmtree(home_dir, ignore_errors=True)


def assist_skill(payload: SkillAssistRequest) -> dict:
    if not payload.messages:
        raise HTTPException(status_code=400, detail="messages are required")

    engine = payload.engine
    env, home_dir, _ = engines.prepare_env(payload.auth_json, engine)
    try:
        timeout = payload.timeout_seconds or DEFAULT_TIMEOUT
        proc, latency_ms = engines.run(_skill_assist_prompt(payload), env, timeout, engine)
        stdout = (proc.stdout or "").strip()
        stderr = (proc.stderr or "").strip()

        try:
            assisted = _normalize_assisted_skill(_extract_json_payload(stdout))
        except Exception as exc:
            assisted = None
            parse_error = str(exc)
        else:
            parse_error = ""

        ok = proc.returncode == 0 and assisted is not None
        result = {
            "status": "ok" if ok else "fail",
            "latency_ms": latency_ms,
            "reachable": True,
            engines.version_key(engine): engines.version(env, engine),
        }
        if ok and assisted is not None:
            result.update(assisted)
            return result

        parts = [p for p in [parse_error, stderr, stdout] if p]
        message = "\n".join(parts).strip()
        result["reason"] = message[:600] if message else "skill assist failed"
        return result
    finally:
        shutil.rmtree(home_dir, ignore_errors=True)


def assist_project(payload: ProjectAssistRequest) -> dict:
    slug = payload.slug.strip()
    if slug == "":
        raise HTTPException(status_code=400, detail="slug is required")
    if not isinstance(payload.project, dict) or not payload.project:
        raise HTTPException(status_code=400, detail="project is required")

    engine = payload.engine
    env, home_dir, _ = engines.prepare_env(payload.auth_json, engine)
    try:
        timeout = payload.timeout_seconds or DEFAULT_TIMEOUT
        proc, latency_ms = engines.run(_project_assist_prompt(payload), env, timeout, engine)
        stdout = (proc.stdout or "").strip()
        stderr = (proc.stderr or "").strip()

        try:
            assisted = _normalize_assisted_project(_extract_json_payload(stdout))
        except Exception as exc:
            assisted = None
            parse_error = str(exc)
        else:
            parse_error = ""

        ok = proc.returncode == 0 and assisted is not None
        result = {
            "status": "ok" if ok else "fail",
            "latency_ms": latency_ms,
            "reachable": True,
            engines.version_key(engine): engines.version(env, engine),
        }
        if ok and assisted is not None:
            result.update(assisted)
            return result

        parts = [p for p in [parse_error, stderr, stdout] if p]
        message = "\n".join(parts).strip()
        result["reason"] = message[:600] if message else "project assist failed"
        return result
    finally:
        shutil.rmtree(home_dir, ignore_errors=True)
