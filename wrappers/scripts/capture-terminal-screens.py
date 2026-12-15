#!/usr/bin/env python3
"""Capture every user-facing terminal screen without a server.

Runs cmd/terminal-preview (and the real cxx binary, in an empty throwaway home)
under a pseudo-terminal for each engine x scene x width x mode and writes, per
capture, the raw ANSI bytes (.ansi), the stripped text (.txt) and an HTML
rendering (.html) on a dark and on a light page background, so problems on
light terminals show. One index.html lists everything; sheet-<scene>.html shows
all captures of a scene on one page.

Modes: color (truecolor TTY), nocolor (NO_COLOR=1), minimal (--minimal).
Widths: 60, 80, 100 columns.

Only the standard library is used. Nothing here reads fleet configuration,
credentials or the network: the preview scenes use fixed sample data, the real
binary runs with HOME pointing at an empty directory, and the installer runs
with a stub docker that always fails.

  go build -o $WORK/tp ./cmd/terminal-preview      (in wrappers/cxx)
  go build -o $WORK/bin/cxx ./cmd/cxx
  wrappers/scripts/capture-terminal-screens.py --preview $WORK/tp \\
      --bin-dir $WORK/bin --installer bin/install.sh --out DIR
"""

import argparse
import fcntl
import html
import os
import pty
import re
import select
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ENGINES = ("codex", "claude", "grok", "kimi")
PREFIX = {"codex": "cdx", "claude": "clx", "grok": "cgx", "kimi": "ckx"}
WIDTHS = (60, 80, 100)
MODES = ("color", "nocolor", "minimal")
ROWS = 60  # terminal height of every capture; --rows sets it (24 for a real 80x24 screen)

# Preview scenes per engine; "all" scenes do not depend on the engine.
ENGINE_SCENES = (
    "startup", "attention", "blocked", "concurrent", "stale", "forecast", "status-red",
    "security", "doctor", "doctor-fail", "help", "session", "updates", "notices",
    "progress", "prompt", "accounts", "accounts-empty",
)
ALL_SCENES = ("host-update", "launchpad")
# The launchpad on a host with one engine: Claude and Codex show the model
# cross (their sample catalogs carry tiers), Kimi's one-model menu the single
# model card.
SINGLE_LAUNCHPAD = ("claude", "codex", "kimi")
# Interactive scenes wait for input; they get Ctrl-C once they go quiet.
INTERACTIVE = ("prompt", "launchpad")
# Real-binary screens per engine: wrapper help, doctor and status without a
# signed configuration, accounts without a configuration.
BINARY_ENGINE = {"bin-doctor": "--doctor", "bin-status": "status", "bin-accounts": "accounts"}
BINARY_ALL = {"cxx-help": ["--help"], "cxx-version": ["--version"], "cxx-doctor": ["doctor"]}
INSTALLER = {"installer-help": ["--help"], "installer-doctor": ["doctor"]}


# ---------------------------------------------------------------- PTY runner

def run_pty(argv, env, width, cwd, rows=60, quiet=1.5, limit=25.0):
    """Run argv on a pty of the given width; return raw output bytes."""
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, width, 0, 0))
    proc = subprocess.Popen(argv, stdin=slave, stdout=slave, stderr=slave, env=env, cwd=cwd,
                            start_new_session=True, close_fds=True)
    os.close(slave)
    out = bytearray()
    start = last = time.monotonic()
    interrupted = False
    frame = None
    while True:
        now = time.monotonic()
        if now - start > limit:
            os.killpg(proc.pid, signal.SIGKILL)
            break
        ready, _, _ = select.select([master], [], [], 0.1)
        if ready:
            try:
                chunk = os.read(master, 65536)
            except OSError:
                break
            if not chunk:
                break
            out += chunk
            last = now
        elif proc.poll() is not None:
            # Drain what is left, then stop.
            try:
                while select.select([master], [], [], 0.05)[0]:
                    chunk = os.read(master, 65536)
                    if not chunk:
                        break
                    out += chunk
            except OSError:
                pass
            break
        elif not interrupted and now - last > quiet and argv_interactive(argv):
            # The live frame is the capture; Ctrl-C only ends the process.
            frame = bytes(out)
            os.write(master, b"\x03")
            interrupted = True
            last = now
    os.close(master)
    try:
        proc.wait(timeout=3)
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGKILL)
        proc.wait()
    return frame if frame is not None else bytes(out)


def argv_interactive(argv):
    return any(a in INTERACTIVE for a in argv)


def base_env(width, mode, home):
    env = {
        "PATH": "/usr/local/bin:/usr/bin:/bin",
        "HOME": str(home),
        "XDG_CONFIG_HOME": str(home / ".config"),
        "XDG_STATE_HOME": str(home / ".state"),
        "XDG_CACHE_HOME": str(home / ".cache"),
        "TERM": "xterm-256color",
        "COLORTERM": "truecolor",
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
        "COLUMNS": str(width),
    }
    if mode == "nocolor":
        env["NO_COLOR"] = "1"
    return env


# ------------------------------------------------------ terminal emulation

ANSI16_DARK = ["#1e1e1e", "#e06c75", "#98c379", "#e5c07b", "#61afef", "#c678dd", "#56b6c2", "#d4d4d4",
               "#5c6370", "#ff7b86", "#b5e890", "#f0d08a", "#7fc1ff", "#dd8cf0", "#6fd1de", "#ffffff"]
ANSI16_LIGHT = ["#000000", "#cd3131", "#00bc00", "#949800", "#0451a5", "#bc05bc", "#0598bc", "#555555",
                "#666666", "#cd3131", "#14ce14", "#b5ba00", "#0451a5", "#bc05bc", "#0598bc", "#a5a5a5"]
THEMES = {"dark": ("#d4d4d4", "#1e1e1e", ANSI16_DARK), "light": ("#1f2328", "#ffffff", ANSI16_LIGHT)}


def xterm256(n, table):
    if n < 16:
        return table[n]
    if n < 232:
        n -= 16
        levels = [0, 95, 135, 175, 215, 255]
        return "#%02x%02x%02x" % (levels[n // 36], levels[(n // 6) % 6], levels[n % 6])
    v = 8 + (n - 232) * 10
    return "#%02x%02x%02x" % (v, v, v)


def char_width(ch):
    if unicodedata.combining(ch):
        return 0
    return 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1


class Style:
    __slots__ = ("fg", "bg", "bold", "dim", "italic", "underline", "reverse")

    def __init__(self):
        self.fg = self.bg = None  # None default, int 0-255 palette, tuple rgb
        self.bold = self.dim = self.italic = self.underline = self.reverse = False

    def copy(self):
        s = Style()
        for k in self.__slots__:
            setattr(s, k, getattr(self, k))
        return s

    def key(self):
        return tuple(getattr(self, k) for k in self.__slots__)


class Screen:
    """A small VT emulator: enough for cards, tables, spinners and prompts."""

    def __init__(self, width):
        self.width = width
        self.rows = [[]]  # each row: list of (char, style_key) of length width
        self.x = self.y = 0
        self.style = Style()
        self.saved = (0, 0)

    def _row(self, y):
        while len(self.rows) <= y:
            self.rows.append([])
        row = self.rows[y]
        while len(row) < self.width:
            row.append((" ", Style().key()))
        return row

    def put(self, ch):
        w = char_width(ch)
        if w == 0:
            return
        if self.x + w > self.width:
            self.x = 0
            self.y += 1
        row = self._row(self.y)
        row[self.x] = (ch, self.style.key())
        if w == 2 and self.x + 1 < self.width:
            row[self.x + 1] = ("", self.style.key())
        self.x += w

    def feed(self, data):
        text = data.decode("utf-8", errors="replace")
        i, n = 0, len(text)
        while i < n:
            ch = text[i]
            if ch == "\x1b":
                i = self.escape(text, i)
                continue
            if ch == "\n":
                self.y += 1
            elif ch == "\r":
                self.x = 0
            elif ch == "\b":
                self.x = max(0, self.x - 1)
            elif ch == "\t":
                self.x = min(self.width - 1, (self.x // 8 + 1) * 8)
            elif ch >= " " and ch != "\x7f":
                self.put(ch)
            i += 1
        self._row(self.y)

    def escape(self, text, i):
        n = len(text)
        if i + 1 >= n:
            return n
        kind = text[i + 1]
        if kind == "[":
            j = i + 2
            while j < n and not ("@" <= text[j] <= "~"):
                j += 1
            if j >= n:
                return n
            self.csi(text[i + 2:j], text[j])
            return j + 1
        if kind == "]":  # OSC: until BEL or ST
            j = i + 2
            while j < n and text[j] != "\x07" and not (text[j] == "\x1b" and text[j + 1:j + 2] == "\\"):
                j += 1
            return j + (2 if j < n and text[j] == "\x1b" else 1)
        if kind == "7":
            self.saved = (self.x, self.y)
        elif kind == "8":
            self.x, self.y = self.saved
        return i + 2

    def csi(self, params, final):
        # "CSI > 4;2 m" (modifyOtherKeys), "CSI = 1;1 u" (kitty keyboard) and
        # "CSI ? 2026 $ p" are terminal-mode queries, never SGR or cursor moves.
        private = params[:1] in ("?", ">", "=", "<") or "$" in params or (final == "u" and params != "")
        nums = [int(p) if p.isdigit() else 0 for p in params.lstrip("?>=<").split(";")] if params else []
        arg = lambda k, d: (nums[k] if len(nums) > k and nums[k] else d)
        if private:
            return
        if final == "m":
            self.sgr(nums or [0])
        elif final == "A":
            self.y = max(0, self.y - arg(0, 1))
        elif final == "B":
            self.y += arg(0, 1)
        elif final == "C":
            self.x = min(self.width - 1, self.x + arg(0, 1))
        elif final == "D":
            self.x = max(0, self.x - arg(0, 1))
        elif final == "E":
            self.y += arg(0, 1)
            self.x = 0
        elif final == "F":
            self.y = max(0, self.y - arg(0, 1))
            self.x = 0
        elif final == "G":
            self.x = min(self.width - 1, arg(0, 1) - 1)
        elif final in "Hf":
            self.y = arg(0, 1) - 1
            self.x = min(self.width - 1, arg(1, 1) - 1)
        elif final == "J":
            mode = nums[0] if nums else 0
            if mode in (2, 3):
                self.rows = [[]]
                self.x = self.y = 0
            elif mode == 0:
                self.erase_line(0)
                del self.rows[self.y + 1:]
        elif final == "K":
            self.erase_line(nums[0] if nums else 0)
        elif final == "X":
            row = self._row(self.y)
            for k in range(self.x, min(self.width, self.x + arg(0, 1))):
                row[k] = self.blank()
        elif final == "s":
            self.saved = (self.x, self.y)
        elif final == "u":
            self.x, self.y = self.saved

    def blank(self):
        """An erased cell: background-colour erase (BCE), the way xterm and
        every terminal the wrapper targets draw it. Only the current
        background survives an erase; the foreground and attributes reset.
        Without this a card's trailing erase leaves default-coloured holes in
        the canvas, and a light page shows a false patchwork."""
        style = Style()
        style.bg = self.style.bg
        return (" ", style.key())

    def erase_line(self, mode):
        row = self._row(self.y)
        blank = self.blank()
        lo, hi = {0: (self.x, self.width), 1: (0, self.x + 1), 2: (0, self.width)}.get(mode, (0, 0))
        for k in range(lo, min(hi, self.width)):
            row[k] = blank

    def sgr(self, nums):
        s = self.style
        k = 0
        while k < len(nums):
            c = nums[k]
            if c == 0:
                self.style = s = Style()
            elif c == 1:
                s.bold = True
            elif c == 2:
                s.dim = True
            elif c == 3:
                s.italic = True
            elif c == 4:
                s.underline = True
            elif c == 7:
                s.reverse = True
            elif c == 22:
                s.bold = s.dim = False
            elif c == 23:
                s.italic = False
            elif c == 24:
                s.underline = False
            elif c == 27:
                s.reverse = False
            elif 30 <= c <= 37:
                s.fg = c - 30
            elif 90 <= c <= 97:
                s.fg = c - 90 + 8
            elif 40 <= c <= 47:
                s.bg = c - 40
            elif 100 <= c <= 107:
                s.bg = c - 100 + 8
            elif c == 39:
                s.fg = None
            elif c == 49:
                s.bg = None
            elif c in (38, 48):
                color = None
                if k + 2 < len(nums) and nums[k + 1] == 5:
                    color = nums[k + 2]
                    k += 2
                elif k + 4 < len(nums) and nums[k + 1] == 2:
                    color = (nums[k + 2], nums[k + 3], nums[k + 4])
                    k += 4
                if color is not None:
                    if c == 38:
                        s.fg = color
                    else:
                        s.bg = color
            k += 1

    def lines(self):
        rows = [r for r in self.rows]
        while rows and all(c[0] == " " and c[1] == Style().key() for c in rows[-1]):
            rows.pop()
        return rows


def css_color(value, table):
    if value is None:
        return None
    if isinstance(value, tuple):
        return "#%02x%02x%02x" % value
    return xterm256(value, table)


def render_html_pre(screen, theme):
    default_fg, default_bg, table = THEMES[theme]
    out = []
    for row in screen.lines():
        # Trim trailing default blanks.
        end = len(row)
        blank = Style().key()
        while end and row[end - 1][0] == " " and row[end - 1][1] == blank:
            end -= 1
        spans, cur, buf = [], None, []
        for ch, key in row[:end]:
            if key != cur:
                if buf:
                    spans.append((cur, "".join(buf)))
                cur, buf = key, []
            buf.append(ch)
        if buf:
            spans.append((cur, "".join(buf)))
        parts = []
        for key, text in spans:
            fg, bg, bold, dim, italic, underline, reverse = key
            f = css_color(fg, table) or default_fg
            b = css_color(bg, table)
            if reverse:
                f, b = (b or default_bg), f
            decl = []
            if f != default_fg:
                decl.append("color:" + f)
            if b:
                decl.append("background:" + b)
            if bold:
                decl.append("font-weight:700")
            if dim:
                decl.append("opacity:.6")
            if italic:
                decl.append("font-style:italic")
            if underline:
                decl.append("text-decoration:underline")
            esc = html.escape(text)
            parts.append('<span style="%s">%s</span>' % (";".join(decl), esc) if decl else esc)
        out.append("".join(parts))
    return "\n".join(out)


def to_text(data):
    screen = Screen(300)
    screen.feed(data)
    lines = []
    for row in screen.lines():
        lines.append("".join(c[0] for c in row).rstrip())
    return "\n".join(lines) + "\n"


PAGE_CSS = """
body{margin:0;font:14px/1.4 system-ui,sans-serif;background:#f3f4f6;color:#111}
h1,h2{font-weight:600} main{padding:16px 24px}
.pair{display:flex;gap:16px;flex-wrap:wrap}
.panel{border:1px solid #9994;border-radius:6px;overflow:auto;max-width:100%}
.panel b{display:block;font:11px system-ui;padding:3px 8px;opacity:.7}
pre{margin:0;padding:8px 12px;font:13px/1.25 "JetBrains Mono","DejaVu Sans Mono",monospace;white-space:pre}
a{color:#0a54cd} table{border-collapse:collapse} td,th{padding:3px 8px;border:1px solid #ccc;font-size:13px}
.cap{margin:0 0 28px} .meta{font:12px monospace;margin:8px 0 4px}
"""


def capture_html(data, width, title):
    pair = []
    for theme in ("dark", "light"):
        screen = Screen(width)
        screen.feed(data)
        fg, bg, _ = THEMES[theme]
        pair.append('<div class="panel" style="background:%s;color:%s"><b style="color:%s">%s page</b><pre>%s</pre></div>'
                    % (bg, fg, fg, theme, render_html_pre(screen, theme)))
    return '<div class="pair">%s</div>' % "".join(pair)


def page(title, body):
    return ("<!doctype html><meta charset=utf-8><title>%s</title><style>%s</style><main><h1>%s</h1>%s</main>"
            % (html.escape(title), PAGE_CSS, html.escape(title), body))


# ------------------------------------------------------------------ jobs

class Job:
    def __init__(self, engine, scene, width, mode, argv, env_extra=None, cwd=None):
        self.engine, self.scene, self.width, self.mode = engine, scene, width, mode
        self.argv, self.env_extra, self.cwd = argv, env_extra or {}, cwd

    @property
    def stem(self):
        return "%s/%s/%d-%s" % (self.engine, self.scene, self.width, self.mode)


def build_jobs(args, work):
    home = work / "home"
    home.mkdir(parents=True, exist_ok=True)
    jobs = []
    pv = str(args.preview)
    for width in WIDTHS:
        for mode in MODES:
            flag = ["-minimal"] if mode == "minimal" else []
            for engine in ENGINES:
                for scene in ENGINE_SCENES:
                    if scene == "security" and engine != "claude":
                        continue
                    jobs.append(Job(engine, scene, width, mode, [pv, "-engine", engine, "-scene", scene] + flag))
            for scene in ALL_SCENES:
                extra = ["-engines", "codex,claude,grok,kimi"] if scene == "launchpad" else []
                jobs.append(Job("all", scene, width, mode, [pv, "-scene", scene] + extra + flag))
            for engine in SINGLE_LAUNCHPAD:
                jobs.append(Job(engine, "launchpad-single", width, mode, [pv, "-scene", "launchpad", "-engines", engine] + flag))
            if args.bin_dir:
                b = Path(args.bin_dir)
                mflag = ["--minimal"] if mode == "minimal" else []
                for scene, rest in BINARY_ALL.items():
                    jobs.append(Job("all", scene, width, mode, [str(b / "cxx")] + rest + (mflag if scene == "cxx-doctor" else []), cwd=str(work)))
                for engine in ENGINES:
                    p = PREFIX[engine]
                    jobs.append(Job(engine, "bin-wrapper-help", width, mode, [str(b / p), "--wrapper-help"], cwd=str(work)))
                    for scene, sub in BINARY_ENGINE.items():
                        jobs.append(Job(engine, scene, width, mode, [str(b / p), sub] + mflag, cwd=str(work)))
            if args.installer:
                stub = work / "stub"
                stub.mkdir(exist_ok=True)
                docker = stub / "docker"
                docker.write_text("#!/bin/sh\nexit 1\n")
                docker.chmod(0o755)
                for scene, rest in INSTALLER.items():
                    jobs.append(Job("installer", scene, width, mode, ["bash", str(args.installer)] + rest,
                                    env_extra={"PATH": "%s:/usr/local/bin:/usr/bin:/bin" % stub}, cwd=str(work / "installer-cwd")))
    return jobs, home


def run_job(job, out, work, home):
    env = base_env(job.width, job.mode, home)
    env.update(job.env_extra)
    if job.cwd:
        Path(job.cwd).mkdir(parents=True, exist_ok=True)
    data = run_pty(job.argv, env, job.width, job.cwd or str(work), rows=ROWS)
    base = out / job.stem
    base.parent.mkdir(parents=True, exist_ok=True)
    base.with_suffix(".ansi").write_bytes(data)
    base.with_suffix(".txt").write_text(to_text(data))
    title = "%s / %s / %d columns / %s" % (job.engine, job.scene, job.width, job.mode)
    base.with_suffix(".html").write_text(page(title, capture_html(data, job.width, title)))
    return job, len(data)


def write_index(out, jobs):
    scenes = {}
    for j in jobs:
        scenes.setdefault(j.scene, {}).setdefault(j.engine, []).append(j)
    rows = []
    for scene in sorted(scenes):
        body = []
        for engine in sorted(scenes[scene]):
            cells = []
            for width in WIDTHS:
                for mode in MODES:
                    cells.append('<a href="%s/%s/%d-%s.html">%d %s</a>' % (engine, scene, width, mode, width, mode))
            body.append("<tr><td>%s</td><td>%s</td></tr>" % (engine, " &middot; ".join(cells)))
            # contact sheet entries
        sheet = []
        for engine in sorted(scenes[scene]):
            for width in WIDTHS:
                for mode in MODES:
                    p = out / engine / scene / ("%d-%s.html" % (width, mode))
                    if not p.exists():
                        continue
                    inner = re.search(r'(<div class="pair">.*</div>)</main>', p.read_text(), re.S)
                    sheet.append('<section class="cap"><div class="meta">%s / %d columns / %s</div>%s</section>'
                                 % (engine, width, mode, inner.group(1) if inner else ""))
        (out / ("sheet-%s.html" % scene)).write_text(page("Scene " + scene, "\n".join(sheet)))
        rows.append("<h2>%s <small><a href=\"sheet-%s.html\">all on one page</a></small></h2><table>%s</table>"
                    % (html.escape(scene), scene, "".join(body)))
    (out / "index.html").write_text(page("Terminal screens before phase 6", "\n".join(rows)))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--preview", required=True, type=Path, help="built cmd/terminal-preview")
    ap.add_argument("--bin-dir", type=Path, help="directory with cxx and the cdx/clx/cgx/ckx symlinks")
    ap.add_argument("--installer", type=Path, help="bin/install.sh")
    ap.add_argument("--out", required=True, type=Path)
    ap.add_argument("--jobs", type=int, default=8)
    ap.add_argument("--rows", type=int, default=60, help="terminal height in rows (default 60)")
    args = ap.parse_args()
    global ROWS
    ROWS = args.rows
    args.out.mkdir(parents=True, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix="capture-terminal-"))
    try:
        jobs, home = build_jobs(args, work)
        done = []
        with ThreadPoolExecutor(args.jobs) as pool:
            for job, size in pool.map(lambda j: run_job(j, args.out, work, home), jobs):
                done.append(job)
                if size == 0:
                    print("empty output:", job.stem, file=sys.stderr)
        write_index(args.out, done)
        print("%d captures, index %s" % (len(done), args.out / "index.html"))
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    main()
