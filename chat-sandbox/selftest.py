"""Proves the limits of the sandbox in its own image (CI: .github/workflows/workers.yml).

docker run --rm --init --network none --read-only --cap-drop ALL --cap-add … chat-sandbox python -I /opt/sandbox/selftest.py
"""

import io
import json
import os
import socket
import sys
import threading
import time
import unittest
import zipfile

import av
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import supervisor  # noqa: E402


def call(job: str, files: dict[str, bytes] | None = None, **head) -> tuple[dict, dict[str, bytes]]:
    files = files or {}
    line = json.dumps({**head, "files": [{"name": name, "size": len(raw)} for name, raw in files.items()]}).encode() + b"\n"
    body = line + b"".join(files.values())
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(150)
        client.connect(supervisor.SOCKET)
        client.sendall(f"POST /{job} HTTP/1.1\r\nhost: sandbox\r\ncontent-length: {len(body)}\r\n\r\n".encode() + body)
        raw = b""
        while chunk := client.recv(1 << 20):
            raw += chunk
    answer = raw.split(b"\r\n\r\n", 1)[1]
    first, rest = answer.split(b"\n", 1)
    meta, out = json.loads(first), {}
    for entry in meta["files"]:
        out[entry["name"]], rest = rest[:entry["size"]], rest[entry["size"]:]
    return meta, out


def python(code: str, files: dict[str, bytes] | None = None) -> tuple[dict, dict[str, bytes]]:
    return call("run", files, language="python", code=code)


def recording(kind: str, codec: str, rate: int, layout: str, seconds: int) -> bytes:
    file = io.BytesIO()
    with av.open(file, "w", format=kind) as target:
        stream = target.add_stream(codec, rate=rate, layout=layout)
        tone = (np.sin(2 * np.pi * 440 * np.arange(seconds * rate) / rate) * 12_000).astype(np.int16)
        frame = av.AudioFrame.from_ndarray(np.repeat(tone, 2 if layout == "stereo" else 1)[None], format="s16", layout=layout)
        frame.sample_rate = rate
        for packet in [*stream.encode(frame), *stream.encode(None)]:
            target.mux(packet)
    return file.getvalue()


def setUpModule():
    threading.Thread(target=supervisor.main, daemon=True).start()
    for _ in range(100):
        if os.path.exists(supervisor.SOCKET):
            return
        time.sleep(0.05)
    raise RuntimeError("the supervisor did not start")


class Limits(unittest.TestCase):
    def setUp(self):
        supervisor.SECONDS["run"] = 8

    def tearDown(self):
        self.assertEqual(os.listdir(supervisor.JOBS), [], "a job left files behind")

    def test_runs_the_three_languages_and_returns_what_changed(self):
        meta, files = python("print(open('a.csv').read()); open('b.txt','w').write('neu'); open('a.csv','a').write('3')", {"a.csv": b"1,2", "same.txt": b"x"})
        self.assertEqual((meta["exit_code"], meta["stdout"]), (0, "1,2\n"))
        self.assertEqual(files, {"a.csv": b"1,23", "b.txt": b"neu"})
        self.assertEqual(call("run", language="javascript", code="console.log(6*7)")[0]["stdout"], "42\n")
        self.assertEqual(call("run", language="bash", code="echo $((6*7)); exit 3")[0]["exit_code"], 3)
        self.assertEqual(call("run", language="ruby", code="1")[0]["error"], "invalid_code")

    def test_has_no_network_no_rights_and_no_way_to_the_supervisor(self):
        meta, _ = python(f"""
import os, socket, subprocess
def attempt(name, call):
    try: call(); print(name, 'WORKED')
    except Exception as error: print(name, type(error).__name__)
def connect(family, address):
    s = socket.socket(family); s.settimeout(2); s.connect(address)
attempt('internet', lambda: connect(socket.AF_INET, ('1.1.1.1', 443)))
attempt('name', lambda: socket.getaddrinfo('example.com', 443))
attempt('supervisor', lambda: connect(socket.AF_UNIX, {supervisor.SOCKET!r}))
attempt('folder', lambda: os.listdir({os.path.dirname(supervisor.SOCKET)!r}))
attempt('jobs', lambda: os.listdir({supervisor.JOBS!r}))
attempt('shadow', lambda: open('/etc/shadow').read())
attempt('root', lambda: open('/opt/sandbox/x', 'w'))
attempt('tmp', lambda: open('/tmp/x', 'w'))
attempt('setuid', lambda: os.setuid(0))
attempt('signal', lambda: os.kill({os.getpid()}, 9))
attempt('environ', lambda: open('/proc/{os.getpid()}/environ').read())
print('caps', [line.split()[1] for line in open('/proc/self/status') if line.startswith('CapEff')], os.getgroups(), sorted(os.environ))
""")
        self.assertNotIn("WORKED", meta["stdout"], meta["stdout"])
        self.assertEqual(meta["stdout"].lower().count("error"), 11, meta["stdout"] + meta["stderr"])
        self.assertIn("caps ['0000000000000000'] []", meta["stdout"])
        self.assertNotIn("SECRET", meta["stdout"])

    def test_cannot_see_or_disturb_another_job(self):
        first: list = []
        thread = threading.Thread(target=lambda: first.append(python("import time; open('secret.txt','w').write('s'); time.sleep(4); print('alive')")))
        thread.start()
        time.sleep(1.5)
        meta, _ = python("""
import os, signal
seen = [p for p in os.listdir('/proc') if p.isdigit() and os.stat('/proc/' + p).st_uid not in (0, os.getuid())]
print('others', bool(seen))
for pid in seen:
    for path in ('cwd/secret.txt', 'environ', 'mem', 'root/etc/hostname'):
        try: open(f'/proc/{pid}/{path}').read(); print('READ', path)
        except OSError: pass
    try: os.kill(int(pid), signal.SIGKILL); print('KILLED')
    except OSError: pass
""")
        thread.join()
        self.assertEqual(meta["stdout"], "others True\n")
        self.assertEqual((first[0][0]["stdout"], first[0][1]), ("alive\n", {"secret.txt": b"s"}))

    def test_returns_no_link_pipe_or_hidden_file(self):
        meta, files = python("""
import os
os.symlink('/etc/passwd', 'passwd.txt'); os.symlink('/etc', 'etc'); os.mkfifo('pipe')
try: os.link('/etc/passwd', 'hard.txt')
except OSError: pass
os.makedirs('charts'); open('charts/a.txt','w').write('a'); open('.hidden','w').write('h')
os.makedirs('scratch'); open('scratch/x.txt','w').write('x'); open('empty','w')
""")
        self.assertEqual((meta["exit_code"], files), (0, {"charts-a.txt": b"a"}))
        for name in ("../x", "/etc/x", "..", "a/b", "", "a\0b"):
            self.assertEqual(call("run", {name: b"x"}, language="python", code="")[0].get("error"), "invalid_file_name")

    def test_ends_loops_background_processes_and_fork_bombs(self):
        started = time.monotonic()
        meta, files = python("open('partial.txt','w').write('so far')\nwhile True: pass")
        self.assertTrue(meta["timed_out"])
        self.assertLess(time.monotonic() - started, 14)
        self.assertEqual(files, {"partial.txt": b"so far"})
        call("run", language="bash", code="setsid nohup sleep 300 >/dev/null 2>&1 & disown; touch /dev/shm/left; echo ok")
        meta, _ = call("run", language="bash", code=":(){ :|:& };:; sleep 20")
        self.assertIn("exit_code", meta)
        own = {pid for pid in os.listdir("/proc") if pid.isdigit() and _uid(pid) >= 20_000}
        self.assertEqual(own, set())
        self.assertEqual(os.listdir("/dev/shm"), [])

    def test_survives_a_job_that_wants_everything(self):
        meta, _ = python("a = []\nwhile True: a.append(bytearray(50_000_000))")
        self.assertNotEqual(meta["exit_code"], 0)
        meta, files = python("f = open('big.bin','wb')\nwhile True: f.write(b'x' * 10_000_000)")
        self.assertNotEqual(meta["exit_code"], 0)
        self.assertEqual((files, meta["skipped"]), ({}, ["big.bin"]))
        meta, files = python("for n in range(30): open(f'{n:02}.txt','w').write('x')\nprint('y' * 500_000)")
        self.assertEqual((len(files), len(meta["skipped"])), (20, 10))
        self.assertLess(len(meta["stdout"]), 70_000)
        self.assertEqual(python("print(1)")[0]["stdout"], "1\n")


def _uid(pid: str) -> int:
    try:
        return os.stat(f"/proc/{pid}").st_uid
    except OSError:
        return 0


class Files(unittest.TestCase):

    @classmethod
    def make(cls) -> dict[str, bytes]:
        supervisor.SECONDS["run"] = 60
        meta, files = python("""
import docx, pptx, openpyxl, subprocess
from pptx.util import Inches
d = docx.Document(); d.add_heading('Bericht', 1); d.add_paragraph('Umsatz stieg um 12 %.'); t = d.add_table(1, 2); t.rows[0].cells[0].text = 'Größe'; t.rows[0].cells[1].text = '42'; d.save('a.docx')
p = pptx.Presentation(); s = p.slides.add_slide(p.slide_layouts[5]); s.shapes.title.text = 'Folie eins'; p.save('a.pptx')
w = openpyxl.Workbook(); w.active.title = 'Zahlen'; w.active.append(['Monat', 'Umsatz'])
for n in range(300): w.active.append([n, n * 2])
w.save('a.xlsx')
import matplotlib.pyplot as plt; plt.plot([1, 2, 3]); plt.savefig('a.png')
from reportlab.pdfgen import canvas; c = canvas.Canvas('a.pdf'); c.drawString(72, 720, 'Seite eins'); c.showPage(); c.drawString(72, 720, 'Seite zwei'); c.save()
open('a.rtf','w').write(r'{\\rtf1 Hallo RTF}')
subprocess.run(['soffice','--headless','--convert-to','odt','a.docx'], check=True, stdout=subprocess.DEVNULL)
""")
        if meta["exit_code"] != 0:
            raise AssertionError(meta)
        return files

    def test_reads_shows_and_draws(self):
        files = self.make()
        self.assertEqual(sorted(files), ["a.docx", "a.odt", "a.pdf", "a.png", "a.pptx", "a.rtf", "a.xlsx"])
        self.assertTrue(files["a.png"].startswith(b"\x89PNG"))
        for name, wanted in {"a.docx": "# Bericht", "a.odt": "Größe | 42", "a.pdf": "Seite zwei", "a.pptx": "Folie eins", "a.rtf": "Hallo RTF", "a.xlsx": "Monat\tUmsatz"}.items():
            with self.subTest(name):
                meta, _ = call("read", {name: files[name]})
                self.assertIn(wanted, meta.get("text", str(meta)))
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, "w") as handle:
            handle.writestr("ordner/x.txt", "x")
        self.assertIn("ordner/x.txt", call("read", {"a.zip": archive.getvalue()})[0]["text"])
        self.assertEqual(call("read", {"a.bin": b"\0\1\2"})[0]["error"], "unreadable")
        self.assertEqual(call("read", {"a.docx": b"PK\3\4 broken"})[0]["error"], "unreadable")
        sheet, = call("sheets", {"a.xlsx": files["a.xlsx"]})[0]["sheets"]
        self.assertEqual((sheet["name"], sheet["rows"][1], len(sheet["rows"]), sheet["more"]), ("Zahlen", ["0", "0"], 200, True))
        self.assertEqual(call("sheets", {"a.csv": "Name;Ort\nJö;Köln\n".encode()})[0]["sheets"][0]["rows"], [["Name", "Ort"], ["Jö", "Köln"]])
        for name, count in {"a.pdf": 2, "a.docx": 1, "a.pptx": 1}.items():
            with self.subTest(name):
                meta, images = call("pages", {name: files[name]}, first=1, last=4)
                self.assertEqual((meta["count"], len(images)), (count, count))
                self.assertTrue(images["0001.png"].startswith(b"\x89PNG"))

    def test_turns_a_recording_into_raw_sound(self):
        for kind, codec, rate, layout in (("wav", "pcm_s16le", 44_100, "stereo"), ("ogg", "libopus", 48_000, "mono"), ("mp4", "aac", 44_100, "mono")):
            with self.subTest(kind):
                _, files = call("sound", {"recording": recording(kind, codec, rate, layout, 2)})
                sound = np.frombuffer(files["sound.pcm"], np.int16)
                self.assertAlmostEqual(sound.size / 16_000, 2, delta=0.1)
                self.assertEqual(round(np.abs(np.fft.rfft(sound[:16_000])).argmax(), -1), 440)
        self.assertEqual(call("sound", {"recording": recording("wav", "pcm_s16le", 8000, "mono", 901)})[0].get("too_long"), True)
        self.assertEqual(call("sound", {"recording": b"OggS no sound"})[1], {})

    def test_exports_a_text(self):
        text = "# Titel\n\nGrößer: **fett** und $a^2$\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n![x](/etc/passwd)".encode()
        for target, start in {"docx": b"PK\x03\x04", "pdf": b"%PDF-"}.items():
            with self.subTest(target):
                meta, files = call("export", {"text.md": text}, format=target)
                self.assertTrue(files.get(f"text.{target}", b"").startswith(start), meta)
        self.assertIn("Titel", call("read", {"text.docx": call("export", {"text.md": text}, format="docx")[1]["text.docx"]})[0]["text"])

    def test_builds_a_page_that_needs_nothing_else(self):
        source = b"import { useState } from 'react'; import { LineChart } from 'recharts'; export default function App() { const [n] = useState<number>(1); return <h1>Zahl {n}<LineChart width={1} height={1} data={[]} /></h1>; }"
        meta, _ = call("build", {"App.tsx": source}, kind="react")
        self.assertIn('<div id="root">', meta.get("html", str(meta)))
        self.assertNotIn("src=", meta["html"].split("<script>", 1)[0])
        self.assertIn("mermaid", call("build", {"d.mmd": b"graph TD; A-->B"}, kind="mermaid")[0].get("html", ""))
        self.assertIn("line 1", call("build", {"App.tsx": b"export default <h1>"}, kind="react")[0]["error"])
        for path in ("../../tasks.py", "/etc/passwd", "file:///etc/passwd", "fs"):
            meta, _ = call("build", {"App.tsx": f"import x from '{path}'; export default () => x".encode()}, kind="react")
            self.assertIn("error", meta, path)


if __name__ == "__main__":
    unittest.main(verbosity=2)
