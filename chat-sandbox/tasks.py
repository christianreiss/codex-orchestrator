"""What the sandbox itself does with a file: text, sheets, pages, a preview. Runs confined like any other job.

usage: tasks.py <job> <file in the working directory> <output directory> <options as JSON>
"""

import csv
import glob
import io
import itertools
import json
import os
import re
import subprocess
import sys
import zipfile

MAX_CHARS = 2_000_000
SHEET_ROWS, SHEET_COLUMNS, SHEETS = 200, 40, 20
MAX_PAGES = 200
MAX_SOUND_SECONDS = 15 * 60
OFFICE = {".doc", ".docx", ".odt", ".rtf", ".xls", ".xlsx", ".xlsm", ".ods", ".ppt", ".pptx", ".odp", ".csv", ".tsv", ".epub", ".html"}


def cell(value: object) -> str:
    return "" if value is None else str(value)[:500]


def workbook(name: str, rows: int):
    """Yields (sheet, rows, more). Values as they were last calculated, formulas are not run."""
    ending = os.path.splitext(name)[1].lower()
    if ending in (".csv", ".tsv", ".txt"):
        with open(name, encoding="utf-8-sig", errors="replace", newline="") as handle:
            sample = handle.read(64_000)
            handle.seek(0)
            try:
                dialect = csv.Sniffer().sniff(sample, delimiters=",;\t|")
            except csv.Error:
                dialect = csv.excel
            table, more = [], False
            for index, row in enumerate(csv.reader(handle, dialect)):
                if index >= rows:
                    more = True
                    break
                table.append([cell(value) for value in row[:SHEET_COLUMNS]])
        yield os.path.basename(name), table, more
        return
    if ending in (".xls", ".ods"):
        name = convert(name, "xlsx")
    import openpyxl
    book = openpyxl.load_workbook(name, read_only=True, data_only=True)
    for sheet in book.worksheets[:SHEETS]:
        table, more = [], False
        for index, row in enumerate(sheet.iter_rows(max_col=SHEET_COLUMNS, values_only=True)):
            if index >= rows:
                more = True
                break
            table.append([cell(value) for value in row])
        while table and not any(table[-1]):
            table.pop()
        width = max((index + 1 for row in table for index, value in enumerate(row) if value), default=0)
        yield sheet.title, [row[:width] for row in table], more


def convert(name: str, target: str) -> str:
    out = os.environ["TMPDIR"]
    subprocess.run(["soffice", "--headless", "--norestore", f"-env:UserInstallation=file://{os.environ['HOME']}/office",
                    "--convert-to", target, "--outdir", out, name], check=True, stdout=subprocess.DEVNULL, timeout=80)
    path = os.path.join(out, os.path.splitext(os.path.basename(name))[0] + "." + target.split(":")[0])
    if not os.path.isfile(path):
        raise ValueError("the file could not be converted")
    return path


def docx_text(name: str) -> str:
    import docx
    from docx.table import Table
    document, parts = docx.Document(name), []
    for block in document.iter_inner_content():
        if isinstance(block, Table):
            parts.extend(" | ".join(entry.text.strip() for entry in row.cells) for row in block.rows)
        elif block.text.strip():
            level = re.fullmatch(r"Heading (\d)", block.style.name if block.style else "")
            parts.append(("#" * int(level[1]) + " " if level else "") + block.text)
    return "\n\n".join(parts)


def pptx_text(name: str) -> str:
    import pptx
    parts = []
    for number, slide in enumerate(pptx.Presentation(name).slides, 1):
        lines = [f"## Slide {number}"]
        for shape in slide.shapes:
            if shape.has_text_frame and shape.text_frame.text.strip():
                lines.append(shape.text_frame.text)
            if getattr(shape, "has_table", False) and shape.has_table:
                lines.extend(" | ".join(entry.text for entry in row.cells) for row in shape.table.rows)
        if slide.has_notes_slide and slide.notes_slide.notes_text_frame and slide.notes_slide.notes_text_frame.text.strip():
            lines.append(f"Notes: {slide.notes_slide.notes_text_frame.text}")
        parts.append("\n".join(lines))
    return "\n\n".join(parts)


def html_text(raw: bytes) -> str:
    from bs4 import BeautifulSoup
    soup = BeautifulSoup(raw, "lxml")
    for tag in soup(["script", "style", "noscript"]):
        tag.decompose()
    return re.sub(r"\n{3,}", "\n\n", soup.get_text("\n", strip=True))


def epub_text(name: str) -> str:
    from bs4 import BeautifulSoup
    with zipfile.ZipFile(name) as book:
        container = BeautifulSoup(book.read("META-INF/container.xml"), "xml")
        package = container.find("rootfile")["full-path"]
        opf = BeautifulSoup(book.read(package), "xml")
        items = {item["id"]: item["href"] for item in opf.find_all("item")}
        parts, size = [], 0
        for ref in opf.find_all("itemref"):
            with book.open(os.path.normpath(os.path.join(os.path.dirname(package), items[ref["idref"]]))) as page:
                parts.append(html_text(page.read(20_000_000)))
            size += len(parts[-1])
            if size > MAX_CHARS:
                break
    return "\n\n".join(parts)


def listing(name: str) -> str:
    with zipfile.ZipFile(name) as archive:
        entries = archive.infolist()
        lines = [f"{entry.file_size:>12}  {entry.filename}" for entry in entries[:2000]]
    return f"Archive with {len(entries)} entries:\n" + "\n".join(lines)


def pdf_text(name: str) -> str:
    done = subprocess.run(["pdftotext", "-layout", "-enc", "UTF-8", name, "-"], check=True, capture_output=True, timeout=50)
    return done.stdout.decode("utf-8", "replace")


def table_text(name: str) -> str:
    parts = []
    for title, rows, more in workbook(name, 50):
        body = "\n".join("\t".join(row) for row in rows)
        parts.append(f"## Sheet {title}\n{body}" + ("\n(The sheet goes on.)" if more else ""))
    return "\n\n".join(parts)


def read(name: str) -> dict:
    ending = os.path.splitext(name)[1].lower()
    if ending in (".xlsx", ".xlsm", ".xls", ".ods"):
        text = table_text(name)
    elif ending == ".docx":
        text = docx_text(name)
    elif ending == ".pptx":
        text = pptx_text(name)
    elif ending == ".epub":
        text = epub_text(name)
    elif ending == ".pdf":
        text = pdf_text(name)
    elif ending in (".html", ".htm"):
        with open(name, "rb") as handle:
            text = html_text(handle.read())
    elif ending in (".doc", ".odt", ".rtf"):
        with open(convert(name, "docx"), "rb") as handle:
            text = docx_text(io.BytesIO(handle.read()))
    elif ending in (".ppt", ".odp"):
        text = pptx_text(convert(name, "pptx"))
    elif zipfile.is_zipfile(name):
        text = listing(name)
    else:
        raise ValueError("not a readable type")
    return {"text": text[:MAX_CHARS], "truncated": len(text) > MAX_CHARS}


def sheets(name: str) -> dict:
    return {"sheets": [{"name": title, "rows": rows, "more": more} for title, rows, more in workbook(name, SHEET_ROWS)]}


def pages(name: str, out: str, first: int, last: int) -> dict:
    import pypdf
    path = name if name.lower().endswith(".pdf") else convert(name, "pdf")
    count = min(len(pypdf.PdfReader(path).pages), MAX_PAGES)
    first, last = max(1, first), min(last, count, first + 9)
    if last >= first:
        subprocess.run(["pdftoppm", "-png", "-f", str(first), "-l", str(last), "-scale-to-x", "1240", "-scale-to-y", "-1", path,
                        os.path.join(out, "page")], check=True, timeout=80)
        for image in glob.glob(os.path.join(out, "page-*.png")):
            number = int(re.search(r"-(\d+)\.png$", image)[1])
            os.rename(image, os.path.join(out, f"{number:04d}.png"))
    return {"count": count}


def build(name: str, kind: str) -> dict:
    done = subprocess.run(["node", os.path.join(os.environ["SANDBOX_HOME"], "preview", "build.mjs"), kind, name],
                          capture_output=True, timeout=50, check=False)
    if done.returncode != 0:
        return {"error": done.stderr.decode("utf-8", "replace")[-4000:]}
    return {"html": done.stdout.decode("utf-8")}


def export(name: str, out: str, target: str) -> dict:
    """Markdown to Word, and from there to PDF. (pandoc's own --sandbox cannot find its template in Debian 12.)"""
    document = os.path.join(os.environ["TMPDIR"], "text.docx")
    subprocess.run(["pandoc", "--from", "gfm+tex_math_dollars", "--to", "docx", "--output", document, name], check=True, timeout=60)
    os.replace(convert(document, "pdf") if target == "pdf" else document, os.path.join(out, f"text.{target}"))
    return {}


def sound(name: str, out: str) -> dict:
    """A recording as raw 16-bit sound, one channel, 16 kHz."""
    import av
    seen = 0
    with av.open(name) as source, open(os.path.join(out, "sound.pcm"), "wb") as target:
        resampler = av.AudioResampler(format="s16", layout="mono", rate=16_000)
        for frame in itertools.chain(source.decode(audio=0), [None]):
            for piece in resampler.resample(frame):
                raw = bytes(piece.planes[0])[: piece.samples * 2]
                seen += len(raw)
                if seen > MAX_SOUND_SECONDS * 32_000:
                    target.truncate(0)
                    return {"too_long": True}
                target.write(raw)
    return {}


def main() -> None:
    job, name, out, options = sys.argv[1], sys.argv[2], sys.argv[3], json.loads(sys.argv[4])
    name = os.path.join(os.getcwd(), name)
    result = {
        "read": lambda: read(name),
        "sheets": lambda: sheets(name),
        "pages": lambda: pages(name, out, int(options.get("first") or 1), int(options.get("last") or 1)),
        "sound": lambda: sound(name, out),
        "build": lambda: build(name, str(options.get("kind"))),
        "export": lambda: export(name, out, "pdf" if options.get("format") == "pdf" else "docx"),
    }[job]()
    with open(os.path.join(out, "result.json"), "w", encoding="utf-8", errors="replace") as handle:
        json.dump(result, handle)


if __name__ == "__main__":
    main()
