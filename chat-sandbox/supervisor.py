"""Chat sandbox: runs code a model wrote and reads files somebody sent (docs/chat.md, "Files and code").

The supervisor is the only process that keeps rights; it never looks into a file. Every job
runs as a user id of its own, without a network, under limits, in a directory only that id can
enter. When the job ends all processes of that id are killed first; only then are its results
read, so nothing can swap a file for a link meanwhile.
"""

import contextlib
import hashlib
import http.server
import itertools
import json
import os
import shutil
import socketserver
import stat
import subprocess
import sys
import threading
import time

SOCKET = os.getenv("SANDBOX_SOCKET", "/run/sandbox/sandbox.sock")
JOBS = os.getenv("SANDBOX_JOBS", "/jobs")
HERE = os.path.dirname(os.path.abspath(__file__))
API_UID = 10001
MIB = 1024 * 1024

MAX_PARALLEL = 2
WAIT_SECONDS = 60
SECONDS = {"run": 120, "read": 60, "sheets": 60, "pages": 90, "build": 60, "export": 90, "sound": 90}
MAX_HEAD_BYTES = 2 * MIB
MAX_INPUT_BYTES = 300 * MIB
MAX_FILES_IN = 200
MAX_FILES_OUT = 20
MAX_FILE_BYTES = 30 * MIB
MAX_OUTPUT_BYTES = 100 * MIB
MAX_TEXT = 60_000
LIMITS = ["--data=2147483648", "--nproc=192", f"--fsize={256 * MIB}", "--nofile=1024", "--core=0"]
SKIPPED_DIRS = {"scratch", "__pycache__", "node_modules"}
INTERPRETERS = {"python": ("main.py", ["/usr/local/bin/python3"]), "javascript": ("main.mjs", ["/usr/local/bin/node"]),
                "bash": ("main.sh", ["/bin/bash"])}

_slots = threading.BoundedSemaphore(MAX_PARALLEL)
# A fresh id per job, with an entry in the image's /etc/passwd, because LibreOffice
# and others refuse to run for a user nobody knows.
_uids = itertools.cycle(range(20_000, 21_000))
_uid_lock = threading.Lock()


class Refused(Exception):
    def __init__(self, status: int, code: str):
        super().__init__(code)
        self.status, self.code = status, code


def _file_name(value: object) -> str:
    if (not isinstance(value, str) or not value or value in (".", "..") or "/" in value or "\0" in value
            or len(value.encode("utf-8", "replace")) > 250):
        raise Refused(400, "invalid_file_name")
    return value


def _processes(uid: int) -> bool:
    for pid in filter(str.isdigit, os.listdir("/proc")):
        with contextlib.suppress(OSError):
            if os.stat(f"/proc/{pid}").st_uid == uid:
                with open(f"/proc/{pid}/stat", encoding="utf-8", errors="replace") as handle:
                    if handle.read().rsplit(")", 1)[-1].split()[0] != "Z":
                        return True
    return False


def _kill(uid: int) -> None:
    """As the job's own user: signal 9 to everything that user may signal, until nothing is left."""
    for _ in range(50):
        subprocess.run([sys.executable, "-I", "-S", "-c", "import os; os.kill(-1, 9)"], user=uid, group=uid,
                       extra_groups=[], env={}, stderr=subprocess.DEVNULL, check=False)
        if not _processes(uid):
            return
        time.sleep(0.05)
    raise RuntimeError("a job could not be ended")


class Job:
    def __init__(self, kind: str):
        self.kind = kind
        with _uid_lock:
            self.uid = next(_uids)
        self.root = os.path.join(JOBS, str(self.uid))
        self.work, self.home, self.tmp = (os.path.join(self.root, name) for name in ("work", "home", "tmp"))

    def __enter__(self) -> "Job":
        shutil.rmtree(self.root, ignore_errors=True)
        os.mkdir(self.root, 0o700)
        for path in (self.work, self.home, self.tmp):
            os.mkdir(path, 0o700)
        shutil.copytree(os.path.join(HERE, "mpl"), os.path.join(self.home, "mpl"), dirs_exist_ok=True)
        for base, dirs, names in os.walk(self.root):
            for name in [base, *(os.path.join(base, entry) for entry in dirs + names)]:
                os.chown(name, self.uid, self.uid)
        return self

    def __exit__(self, *_) -> None:
        try:
            _kill(self.uid)
        finally:
            shutil.rmtree(self.root, ignore_errors=True)
            with contextlib.suppress(OSError):
                for entry in os.scandir("/dev/shm"):
                    if entry.stat(follow_symlinks=False).st_uid == self.uid:
                        with contextlib.suppress(OSError):
                            shutil.rmtree(entry.path) if entry.is_dir(follow_symlinks=False) else os.unlink(entry.path)

    def put(self, path: str, source, size: int) -> str:
        digest = hashlib.sha256()
        handle = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(handle, "wb") as target:
            left = size
            while left:
                chunk = source.read(min(left, MIB))
                if not chunk:
                    raise Refused(400, "body_too_short")
                target.write(chunk)
                digest.update(chunk)
                left -= len(chunk)
            os.fchown(target.fileno(), self.uid, self.uid)
        return digest.hexdigest()

    def execute(self, argv: list[str]) -> dict:
        """Runs one command to its end or its time limit. Its output goes to files a background process cannot hold open."""
        seconds = SECONDS[self.kind]
        env = {
            "PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": self.home, "TMPDIR": self.tmp, "LANG": "C.UTF-8", "TZ": "UTC",
            "MPLBACKEND": "Agg", "MPLCONFIGDIR": os.path.join(self.home, "mpl"), "PYTHONDONTWRITEBYTECODE": "1",
            "PYTHONUNBUFFERED": "1", "OMP_NUM_THREADS": "2", "OPENBLAS_NUM_THREADS": "2", "SANDBOX_HOME": HERE,
        }
        limited = ["/usr/bin/choom", "-n", "1000", "--", "/usr/bin/prlimit", f"--cpu={seconds * 2}", *LIMITS, "--", *argv]
        paths = [os.path.join(self.root, name) for name in ("stdout", "stderr")]
        timed_out = False
        with open(paths[0], "xb") as out, open(paths[1], "xb") as err:
            process = subprocess.Popen(limited, cwd=self.work, env=env, stdin=subprocess.DEVNULL, stdout=out, stderr=err,
                                       user=self.uid, group=self.uid, extra_groups=[], umask=0o077, start_new_session=True)
            try:
                process.wait(seconds)
            except subprocess.TimeoutExpired:
                timed_out = True
            _kill(self.uid)
            process.wait()
        return {"exit_code": process.returncode, "timed_out": timed_out, "stdout": _excerpt(paths[0]), "stderr": _excerpt(paths[1])}

    def results(self, folder: str, before: dict[str, str]) -> tuple[list[tuple[str, str, int]], list[str]]:
        """New and changed files below `folder`, as (name, path, size), and the names that were left out."""
        found, skipped, total = [], [], 0
        for base, dirs, names in os.walk(folder):
            dirs[:] = sorted(name for name in dirs if name not in SKIPPED_DIRS and not name.startswith("."))
            for name in sorted(names):
                path = os.path.join(base, name)
                shown = os.path.relpath(path, folder).replace("/", "-").encode("utf-8", "replace").decode()
                try:
                    handle = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
                except OSError:
                    continue  # a link, or gone
                with os.fdopen(handle, "rb") as source:
                    info = os.fstat(source.fileno())
                    if not stat.S_ISREG(info.st_mode) or name.startswith(".") or not info.st_size:
                        continue
                    if info.st_size <= MAX_FILE_BYTES and hashlib.file_digest(source, "sha256").hexdigest() == before.get(shown):
                        continue
                if len(found) >= MAX_FILES_OUT or info.st_size > MAX_FILE_BYTES or total + info.st_size > MAX_OUTPUT_BYTES:
                    skipped.append(shown[:200])
                    continue
                total += info.st_size
                found.append((shown[-200:], path, info.st_size))
        return found, skipped[:50]


def _excerpt(path: str) -> str:
    """The beginning and the end; the end is where an error stands."""
    size = os.path.getsize(path)
    with open(path, "rb") as handle:
        if size <= MAX_TEXT:
            return handle.read().decode("utf-8", "replace")
        head = handle.read(MAX_TEXT // 3)
        handle.seek(size - MAX_TEXT * 2 // 3)
        return f"{head.decode('utf-8', 'replace')}\n[… {size - MAX_TEXT} bytes left out …]\n{handle.read().decode('utf-8', 'replace')}"


def handle(kind: str, head: dict, body, answer) -> None:
    """`answer(meta, files)` sends the result while the job's directory still exists."""
    files = head.get("files") or []
    if not isinstance(files, list) or len(files) > MAX_FILES_IN:
        raise Refused(400, "invalid_files")
    names = [(_file_name(entry.get("name")), entry.get("size")) for entry in files]
    if any(not isinstance(size, int) or size < 0 for _, size in names) or sum(size for _, size in names) > MAX_INPUT_BYTES:
        raise Refused(413, "files_too_large")
    if len({name for name, _ in names}) != len(names):
        raise Refused(400, "invalid_files")
    if kind != "run" and len(names) != 1:
        raise Refused(400, "invalid_files")
    if not _slots.acquire(timeout=WAIT_SECONDS):
        raise Refused(503, "sandbox_busy")
    try:
        with Job(kind) as job:
            before = {name: job.put(os.path.join(job.work, name), body, size) for name, size in names}
            if kind == "run":
                main, argv = INTERPRETERS.get(head.get("language"), (None, None))
                code = head.get("code")
                if main is None or not isinstance(code, str):
                    raise Refused(400, "invalid_code")
                path = os.path.join(job.root, main)
                raw = code.encode("utf-8", "replace")
                job.put(path, _Bytes(raw), len(raw))
                result = job.execute([*argv, path])
                found, result["skipped"] = job.results(job.work, before)
                return answer(result, found)
            out = os.path.join(job.root, "out")
            os.mkdir(out, 0o700)
            os.chown(out, job.uid, job.uid)
            task = json.dumps({key: head.get(key) for key in ("first", "last", "kind", "format")})
            result = job.execute([sys.executable, "-I", os.path.join(HERE, "tasks.py"), kind, names[0][0], out, task])
            meta_path = os.path.join(out, "result.json")
            if result["exit_code"] != 0 or os.path.islink(meta_path) or not os.path.isfile(meta_path):
                return answer({"error": "timeout" if result["timed_out"] else "unreadable", "detail": result["stderr"][-2000:]}, [])
            with open(meta_path, encoding="utf-8") as source:
                meta = json.load(source)
            os.unlink(meta_path)
            return answer(meta, job.results(out, {})[0])
    finally:
        _slots.release()


class _Bytes:
    def __init__(self, raw: bytes):
        self.raw, self.at = raw, 0

    def read(self, size: int) -> bytes:
        chunk = self.raw[self.at:self.at + size]
        self.at += len(chunk)
        return chunk


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 60

    def log_message(self, *args):
        pass

    def address_string(self) -> str:
        return "api"

    def answer(self, meta: dict, files: list = (), status: int = 200) -> None:
        head = json.dumps({**meta, "files": [{"name": name, "size": size} for name, _, size in files]}).encode() + b"\n"
        self.send_response(status)
        self.send_header("content-type", "application/octet-stream")
        self.send_header("content-length", str(len(head) + sum(size for *_, size in files)))
        self.send_header("connection", "close")
        self.end_headers()
        self.wfile.write(head)
        for _, path, size in files:
            with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), "rb") as source:
                shutil.copyfileobj(source, self.wfile, MIB)
        self.close_connection = True

    def do_GET(self):
        self.answer({"ok": True}) if self.path == "/health" else self.answer({"error": "not_found"}, status=404)

    def do_POST(self):
        kind = self.path.strip("/")
        started = time.monotonic()
        try:
            if kind not in SECONDS:
                raise Refused(404, "not_found")
            line = self.rfile.readline(MAX_HEAD_BYTES + 1)
            if not line.endswith(b"\n"):
                raise Refused(413, "request_too_large")
            head = json.loads(line)
            if not isinstance(head, dict):
                raise ValueError
            handle(kind, head, self.rfile, self.answer)
        except Refused as error:
            self.answer({"error": error.code}, status=error.status)
        except (ValueError, AttributeError):
            self.answer({"error": "invalid_request"}, status=400)
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            self.close_connection = True
        except Exception as error:  # the next job must still run
            print(f"sandbox {kind} failed: {type(error).__name__}: {error}", file=sys.stderr, flush=True)
            with contextlib.suppress(OSError):
                self.answer({"error": "sandbox_failed"}, status=500)
        print(f"sandbox {kind} {time.monotonic() - started:.1f}s", flush=True)


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True
    request_queue_size = 32


def main() -> None:
    for name in os.listdir(JOBS):
        shutil.rmtree(os.path.join(JOBS, name), ignore_errors=True)
    os.chmod(JOBS, 0o711)
    folder = os.path.dirname(SOCKET)
    os.chown(folder, 0, API_UID)
    os.chmod(folder, 0o750)
    with contextlib.suppress(FileNotFoundError):
        os.unlink(SOCKET)
    old = os.umask(0o177)
    server = Server(SOCKET, Handler)
    os.umask(old)
    os.chown(SOCKET, API_UID, API_UID)
    server.serve_forever()


if __name__ == "__main__":
    main()
