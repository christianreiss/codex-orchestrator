"""The turn's own MCP endpoint: a loopback door to the `iris` server.

The CLI gets this address, never the bearer token. Only the tools the turn
names are listed or forwarded, whatever a CLI would do with the others, and
every call is reported the same way for all four engines.
"""

import http.server
import json
import secrets
import threading
import uuid
from typing import Callable, Optional

import httpx

SERVER_NAME = "iris"
MAX_REQUEST_BYTES = 4 * 1024 * 1024
MAX_REPLY_BYTES = 8 * 1024 * 1024
# A program in the sandbox may wait a minute for its turn and then run for two.
UPSTREAM_TIMEOUT = 240.0
_FORWARDED = ("initialize", "tools/list", "tools/call", "ping")


class McpProxy:
    def __init__(self, url: str, tools: list[str], known: Optional[dict] = None):
        """`known` holds the tool server's answers about itself, so a CLI can start before the turn has a token."""
        self.url, self.tools = url, set(tools)
        self.known = dict(known or {})
        self.on_start: Callable[[str, str, object], None] = lambda *call: None
        self.on_end: Callable[[str, bool], None] = lambda *call: None
        self._client = httpx.Client(timeout=UPSTREAM_TIMEOUT, trust_env=False)
        self._session: Optional[str] = None
        self._path = "/" + secrets.token_urlsafe(24)
        proxy = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def reply(self, status: int, body: object = None):
                raw = b"" if body is None else json.dumps(body).encode()
                self.send_response(status)
                if raw:
                    self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(raw)))
                self.end_headers()
                try:
                    self.wfile.write(raw)
                except (BrokenPipeError, ConnectionResetError):
                    pass

            def do_GET(self):  # no server-initiated stream
                self.reply(405 if self.path == proxy._path else 404)

            def do_DELETE(self):
                self.reply(200 if self.path == proxy._path else 404)

            def do_POST(self):
                length = int(self.headers.get("content-length") or 0)
                if self.path != proxy._path or not 0 < length <= MAX_REQUEST_BYTES:
                    self.close_connection = True
                    return self.reply(404)
                try:
                    message = json.loads(self.rfile.read(length))
                except ValueError:
                    return self.reply(400)
                if not isinstance(message, dict) or "id" not in message:
                    return self.reply(202)  # notifications and responses end here
                self.reply(200, proxy.handle(message))

        class Server(http.server.ThreadingHTTPServer):
            daemon_threads = True

            def handle_error(self, request, client_address):
                pass  # a CLI that exits drops its connections

        self._server = Server(("127.0.0.1", 0), Handler)
        threading.Thread(target=self._server.serve_forever, args=(0.1,), daemon=True).start()

    def serve(self, token: str, on_start: Callable[[str, str, object], None],
              on_end: Callable[[str, bool], None]) -> None:
        """From here on the calls belong to the turn with this token."""
        self._client.headers["Authorization"] = f"Bearer {token}"
        self.on_start, self.on_end = on_start, on_end

    @property
    def address(self) -> str:
        return f"http://127.0.0.1:{self._server.server_address[1]}{self._path}"

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()
        self._client.close()

    def list_tools(self) -> list[dict]:
        """For a CLI that takes tool definitions itself instead of an MCP server."""
        self.handle({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {
            "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "iris-chat", "version": "1"}}})
        reply = self.handle({"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}})
        if "result" not in reply:
            raise ConnectionError("the tool server did not list its tools")
        return reply["result"]["tools"]

    def call_tool(self, name: str, arguments: object) -> tuple[bool, str, list[tuple[str, str]]]:
        """Whether it worked, its text, and its images as (media type, base64)."""
        reply = self.handle({"jsonrpc": "2.0", "id": 2, "method": "tools/call",
                             "params": {"name": name, "arguments": arguments}})
        result = reply.get("result")
        if not isinstance(result, dict):
            return False, "the tool is not available", []
        content = [part for part in result.get("content") or [] if isinstance(part, dict)]
        text = "\n".join(part["text"] for part in content if isinstance(part.get("text"), str))
        images = [(part["mimeType"], part["data"]) for part in content
                  if part.get("type") == "image" and isinstance(part.get("data"), str) and isinstance(part.get("mimeType"), str)]
        return not result.get("isError"), text, images

    def handle(self, message: dict) -> dict:
        method, request_id = message.get("method"), message.get("id")

        def error(code: int, text: str) -> dict:
            return {"jsonrpc": "2.0", "id": request_id, "error": {"code": code, "message": text}}

        if method not in _FORWARDED:
            return error(-32601, "method not available")
        if method in self.known:
            return {"jsonrpc": "2.0", "id": request_id, "result": self.known[method]}
        params = message.get("params") if isinstance(message.get("params"), dict) else {}
        call = None
        if method == "tools/call":
            name = params.get("name")
            if name not in self.tools:
                return error(-32602, "tool not available")
            call = uuid.uuid4().hex
            self.on_start(call, name, params.get("arguments") or {})
        reply = None
        try:
            reply = self._forward(message)
        except (httpx.HTTPError, ValueError):
            pass
        finally:
            if call:
                result = (reply or {}).get("result")
                self.on_end(call, isinstance(result, dict) and not result.get("isError"))
        if reply is None:
            return error(-32603, "the tool server did not answer")
        # Rebuilt from the protocol's own fields: a CLI may silently drop a reply with others.
        reply = {"jsonrpc": "2.0", "id": request_id,
                 **({"error": reply["error"]} if "error" in reply else {"result": reply.get("result")})}
        result = reply.get("result")
        if method == "tools/list" and isinstance(result, dict):
            result["tools"] = [tool for tool in result.get("tools") or []
                               if isinstance(tool, dict) and tool.get("name") in self.tools]
            result.pop("nextCursor", None)
        elif method == "initialize" and isinstance(result, dict):
            # Nothing but tools passes the door.
            result["capabilities"] = {"tools": {}}
            result.pop("instructions", None)
        if method in ("initialize", "tools/list") and isinstance(result, dict):
            self.known[method] = result
        return reply

    def _forward(self, message: dict) -> Optional[dict]:
        headers = {"Accept": "application/json, text/event-stream", "Content-Type": "application/json"}
        if self._session:
            headers["Mcp-Session-Id"] = self._session
        with self._client.stream("POST", self.url, json=message, headers=headers) as response:
            if response.status_code != 200:
                return None
            self._session = response.headers.get("mcp-session-id") or self._session
            sse = response.headers.get("content-type", "").startswith("text/event-stream")
            body = bytearray()
            for chunk in response.iter_bytes():
                body.extend(chunk)
                if len(body) > MAX_REPLY_BYTES:
                    return None
        if not sse:
            value = json.loads(body)
            return value if isinstance(value, dict) else None
        for line in body.decode("utf-8", "replace").splitlines():
            if line.startswith("data:"):
                value = json.loads(line[5:])
                if isinstance(value, dict) and value.get("id") == message.get("id"):
                    return value
        return None
