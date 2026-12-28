"""`POST /fetch`: one public web page as readable text.

Every hop is resolved and approved again by `network_policy` before a socket
opens to exactly that address.
"""

import http.client
import socket
import time
from urllib import parse

import chat_extract
import network_policy

MAX_BYTES = 8 * 1024 * 1024
MAX_CHARS = 100_000
MAX_REDIRECTS = 5
DEADLINE_SECONDS = 30.0


class UrlRefused(Exception):
    pass


class FetchFailed(Exception):
    pass


def _get(url: str, deadline: float, resolver) -> tuple[int, http.client.HTTPMessage, bytes, bool]:
    try:
        parsed = parse.urlsplit(url)
        port = parsed.port
    except ValueError:
        raise UrlRefused("unreadable URL") from None
    if parsed.username is not None or parsed.password is not None:
        raise UrlRefused("URL carries credentials")
    try:
        target = network_policy.resolve_target(parsed.scheme.lower(), parsed.hostname, port, resolver=resolver)
    except network_policy.UrlPolicyError as exc:
        if str(exc).startswith("could not resolve"):
            raise FetchFailed(str(exc)) from None
        raise UrlRefused(str(exc)) from None
    except (OSError, UnicodeError) as exc:
        raise FetchFailed(str(exc)) from None
    conn = None
    try:
        conn = network_policy.connect(target)
        conn.sock.settimeout(network_policy.DEFAULT_READ_TIMEOUT)
        path = parse.quote(parsed.path or "/", safe="/%:@!$&'()*+,;=-._~")
        if parsed.query:
            path += "?" + parse.quote(parsed.query, safe="=&%:@!$'()*+,;/?-._~")
        conn.request("GET", path, headers={"User-Agent": "Iris-Chat/1.0", "Accept-Encoding": "identity",
                                           "Accept": "text/html,text/plain,application/json,application/pdf;q=0.9,*/*;q=0.1",
                                           "Connection": "close"})
        response = conn.getresponse()
        body = bytearray()
        if response.status == 200:
            while len(body) <= MAX_BYTES:
                if time.monotonic() > deadline:
                    raise FetchFailed("download timed out")
                chunk = response.read1(65536)
                if not chunk:
                    break
                body.extend(chunk)
        return response.status, response.headers, bytes(body[:MAX_BYTES]), len(body) > MAX_BYTES
    except network_policy.UrlPolicyError as exc:
        raise UrlRefused(str(exc)) from None
    except (OSError, socket.timeout, http.client.HTTPException, ValueError) as exc:
        raise FetchFailed(type(exc).__name__) from None
    finally:
        if conn:
            conn.close()


def fetch_page(url: str, *, resolver=socket.getaddrinfo) -> dict:
    deadline = time.monotonic() + DEADLINE_SECONDS
    for _ in range(MAX_REDIRECTS + 1):
        status, headers, body, cut = _get(url, deadline, resolver)
        if status in (301, 302, 303, 307, 308) and headers.get("location"):
            url = parse.urldefrag(parse.urljoin(url, headers["location"].strip())).url
            continue
        if status != 200:
            raise FetchFailed(f"HTTP {status}")
        return _read(url, headers, body, cut)
    raise UrlRefused("too many redirects")


def _read(url: str, headers: http.client.HTTPMessage, body: bytes, cut: bool) -> dict:
    kind = headers.get_content_type().lower()
    title = ""
    try:
        if kind == "application/pdf":
            if cut:
                raise FetchFailed("the PDF is too large")
            read = chat_extract.extract("pdf", body)
            title, text, cut = read["title"], read["text"], read["truncated"]
        elif kind.startswith("text/") or kind in ("application/json", "application/xml", "application/xhtml+xml") \
                or kind.endswith(("+json", "+xml")):
            try:
                text = body.decode(headers.get_content_charset() or "utf-8", "replace")
            except LookupError:
                text = body.decode("utf-8", "replace")
            if kind in ("text/html", "application/xhtml+xml"):
                read = chat_extract.extract("html", text.encode("utf-8", "replace"), url)
                title, text, cut = read["title"], read["text"], cut or read["truncated"]
        else:
            raise UrlRefused("not a text document")
    except chat_extract.ExtractError as exc:
        raise FetchFailed(str(exc)) from None
    return {"url": url, "title": title, "text": text[:MAX_CHARS], "truncated": cut or len(text) > MAX_CHARS}
