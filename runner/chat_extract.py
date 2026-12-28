"""PDF and HTML to plain text, in a process of its own: the input is untrusted.

`python -I chat_extract.py pdf|html BASE` reads the document on stdin and writes
`{"title": …, "text": …, "truncated": …}`. Time and memory are limited here and
by the caller's timeout.
"""

import io
import json
import re
import resource
import subprocess
import sys
from html.parser import HTMLParser
from urllib import parse

MEMORY_BYTES = 768 * 1024 * 1024
CPU_SECONDS = 20
TIMEOUT_SECONDS = 30
MAX_PAGES = 500
MAX_TEXT = 400_000
MAX_LINKS = 200

_SKIPPED = {"script", "style", "noscript", "template", "svg", "iframe", "canvas", "select"}
_BLOCKS = {"address", "article", "aside", "blockquote", "br", "dd", "div", "dl", "dt", "figure", "footer",
           "form", "header", "hr", "main", "nav", "ol", "p", "pre", "section", "table", "tr", "ul"}


class ExtractError(Exception):
    pass


class _Readable(HTMLParser):
    def __init__(self, base: str):
        super().__init__(convert_charrefs=True)
        self.base = base
        self.links: set[str] = set()
        self.link: tuple[int, str] | None = None  # where its text starts, where it leads
        self.parts: list[str] = []
        self.title: list[str] = []
        self.size = 0
        self.skip = 0
        self.in_title = False

    def handle_starttag(self, tag, attrs):
        if tag in _SKIPPED:
            self.skip += 1
        elif tag == "title":
            self.in_title = True
        elif tag == "a" and not self.skip:
            self.link = self._target(dict(attrs).get("href"))
        elif re.fullmatch(r"h[1-6]", tag):
            self.parts.append("\n\n" + "#" * int(tag[1]) + " ")
        elif tag == "li":
            self.parts.append("\n- ")
        elif tag in ("td", "th"):
            self.parts.append(" | ")
        elif tag in _BLOCKS:
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if tag in _SKIPPED:
            self.skip = max(0, self.skip - 1)
        elif tag == "title":
            self.in_title = False
        elif tag == "a" and self.link:
            at, url = self.link
            self.link = None
            label = " ".join("".join(self.parts[at:]).split())
            if label:
                self.parts[at:] = [f"[{label}]({url})"]
                self.links.add(url)
        elif tag in _BLOCKS or re.fullmatch(r"h[1-6]", tag):
            self.parts.append("\n")

    def _target(self, href: str | None) -> tuple[int, str] | None:
        """Only the first link to an address keeps it: the chat may open what a page links to."""
        if not href or len(self.links) >= MAX_LINKS:
            return None
        try:
            url = parse.urldefrag(parse.urljoin(self.base, href.strip())).url
        except ValueError:
            return None
        known = url in self.links or url == self.base or len(url) > 2000
        return (len(self.parts), url) if url.startswith(("http://", "https://")) and not known else None

    def handle_data(self, data):
        if self.in_title:
            self.title.append(data)
        elif not self.skip and self.size <= MAX_TEXT * 2:
            text = re.sub(r"\s+", " ", data)
            self.parts.append(text)
            self.size += len(text)


def html_to_text(markup: str, base: str = "") -> tuple[str, str]:
    parser = _Readable(base)
    parser.feed(markup)
    parser.close()
    lines = [re.sub(r" {2,}", " ", line).strip() for line in "".join(parser.parts).split("\n")]
    text = re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip()
    return " ".join("".join(parser.title).split())[:300], text


def pdf_to_text(raw: bytes) -> tuple[str, str, bool]:
    from pypdf import PdfReader

    reader = PdfReader(io.BytesIO(raw))
    title = str((reader.metadata or {}).get("/Title") or "")[:300]
    pages, size = [], 0
    for number, page in enumerate(reader.pages):
        if number >= MAX_PAGES or size > MAX_TEXT:
            return title, "\n\n".join(pages), True
        pages.append((page.extract_text() or "").strip())
        size += len(pages[-1])
    return title, "\n\n".join(pages), False


def extract(kind: str, raw: bytes, base: str = "") -> dict:
    """Run the extraction in a limited child process. `base` is the address relative links start from."""
    try:
        proc = subprocess.run([sys.executable, "-I", __file__, kind, base], input=raw, capture_output=True,
                              timeout=TIMEOUT_SECONDS, check=False, env={})
        if proc.returncode != 0:
            raise ExtractError(f"the {kind} could not be read")
        return json.loads(proc.stdout)
    except (subprocess.TimeoutExpired, ValueError, OSError):
        raise ExtractError(f"the {kind} could not be read") from None


def _clean(value: str) -> str:
    """Lone surrogates from a damaged document do not survive the way out."""
    return value.encode("utf-8", "replace").decode("utf-8").replace("\0", "")


def main(kind: str, base: str) -> None:
    resource.setrlimit(resource.RLIMIT_AS, (MEMORY_BYTES, MEMORY_BYTES))
    resource.setrlimit(resource.RLIMIT_CPU, (CPU_SECONDS, CPU_SECONDS))
    raw = sys.stdin.buffer.read()
    truncated = False
    if kind == "pdf":
        title, text, truncated = pdf_to_text(raw)
    else:
        title, text = html_to_text(raw.decode("utf-8", "replace"), base)
    truncated = truncated or len(text) > MAX_TEXT
    json.dump({"title": _clean(title), "text": _clean(text[:MAX_TEXT]), "truncated": truncated}, sys.stdout)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
