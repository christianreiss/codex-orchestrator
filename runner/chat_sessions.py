"""Native transcripts of finished turns, so the next one can continue them.

One 0700 directory per conversation, one 0600 file per saved session, holding
only what the CLI needs to resume: never a credential or a configuration. The
history in Iris is authoritative, so losing any of this costs a prompt cache.
"""

import base64
import json
import os
import re
import shutil
import time
import uuid
from typing import Optional

KEEP = 3
MAX_AGE_SECONDS = 30 * 24 * 3600
UUID_RE = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")


def root() -> str:
    return os.getenv("CHAT_SESSIONS_DIR", "/sessions").strip() or "/sessions"


def _directory(conversation: str) -> str:
    if not UUID_RE.fullmatch(conversation or ""):
        raise ValueError("conversation must be a UUID")
    return os.path.join(root(), conversation.lower())


def save(conversation: str, engine: str, native_id: str, files: dict[str, bytes]) -> str:
    directory = _directory(conversation)
    os.makedirs(directory, mode=0o700, exist_ok=True)
    session = str(uuid.uuid4())
    path = os.path.join(directory, f"{session}.{engine}.json")
    body = {"native_id": native_id,
            "files": {name: base64.b64encode(data).decode("ascii") for name, data in files.items()}}
    with os.fdopen(os.open(path + ".part", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as handle:
        json.dump(body, handle)
    os.replace(path + ".part", path)
    saved = sorted((entry for entry in os.scandir(directory) if entry.name.endswith(f".{engine}.json")),
                   key=lambda entry: entry.stat().st_mtime, reverse=True)
    for entry in saved[KEEP:]:
        _unlink(entry.path)
    return session


def load(conversation: str, engine: str, session: str) -> Optional[tuple[str, dict[str, bytes]]]:
    if not UUID_RE.fullmatch(session or ""):
        return None
    path = os.path.join(_directory(conversation), f"{session.lower()}.{engine}.json")
    try:
        with open(path, encoding="utf-8") as handle:
            body = json.load(handle)
        files = {name: base64.b64decode(data) for name, data in body["files"].items()}
        os.utime(path)
        return body["native_id"], files
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return None


def delete(conversation: str) -> None:
    shutil.rmtree(_directory(conversation), ignore_errors=True)


def sweep(now: Optional[float] = None) -> None:
    """Drop what no turn has used for a month."""
    oldest = (now if now is not None else time.time()) - MAX_AGE_SECONDS
    try:
        conversations = list(os.scandir(root()))
    except OSError:
        return
    for conversation in conversations:
        if not UUID_RE.fullmatch(conversation.name) or not conversation.is_dir(follow_symlinks=False):
            continue
        for entry in os.scandir(conversation.path):
            if entry.stat(follow_symlinks=False).st_mtime < oldest:
                _unlink(entry.path)
        try:
            os.rmdir(conversation.path)
        except OSError:
            pass  # still holds sessions


def _unlink(path: str) -> None:
    try:
        os.unlink(path)
    except OSError:
        pass
