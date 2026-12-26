#!/usr/bin/env python3
"""Persistent NDJSON worker implementing a zero-dependency mitmproxy shim.

Compatible with Python 3.8+.
Protocol:
  - Reads one JSON request object per line from stdin.
  - Writes one JSON response object per line to the original stdout fd.
  - Redirects sys.stdout / sys.stderr during hook execution into per-call logs.
"""

from __future__ import annotations

import base64
import hashlib
import http as _http
import json
import os
import sys
import traceback
import types
from typing import Any, Dict, Iterable, List, Optional, Tuple
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

# Save dedicated protocol output stream before any user code runs.
try:
    _proto_fd = os.dup(1)
    _proto_out = os.fdopen(_proto_fd, "w", encoding="utf-8", newline="\n", buffering=1)
except Exception:
    _proto_out = sys.stdout

_MAX_LOG_LINES = 500
_MAX_LOG_BYTES = 64 * 1024

_active_logs: List[str] = []


def _to_str(val: Any) -> str:
    if isinstance(val, str):
        return val
    if isinstance(val, (bytes, bytearray, memoryview)):
        b = bytes(val)
        try:
            return b.decode("utf-8")
        except UnicodeDecodeError:
            return b.decode("latin-1")
    return str(val)


def _to_bytes(val: Any) -> bytes:
    if val is None:
        return b""
    if isinstance(val, bytes):
        return val
    if isinstance(val, (bytearray, memoryview)):
        return bytes(val)
    if isinstance(val, str):
        return val.encode("utf-8")
    return str(val).encode("utf-8")


def _append_log(line: str) -> None:
    if len(_active_logs) >= _MAX_LOG_LINES:
        return
    if not line:
        return
    total = sum(len(x) for x in _active_logs)
    if total >= _MAX_LOG_BYTES:
        return
    rem = _MAX_LOG_BYTES - total
    if len(line) > rem:
        line = line[:rem] + "…"
    _active_logs.append(line)


class Headers:
    """Case-insensitive multi-value HTTP header container."""

    def __init__(self, fields: Any = None, **kwargs: Any) -> None:
        self._fields: List[Tuple[str, str]] = []
        if fields is not None:
            if isinstance(fields, Headers):
                self._fields = list(fields._fields)
            elif hasattr(fields, "items") and callable(fields.items):
                for k, v in fields.items():
                    ks = _to_str(k)
                    if isinstance(v, (list, tuple)):
                        for item in v:
                            self._fields.append((ks, _to_str(item)))
                    else:
                        self._fields.append((ks, _to_str(v)))
            else:
                for pair in fields:
                    k, v = pair
                    self._fields.append((_to_str(k), _to_str(v)))
        for k, v in kwargs.items():
            self._fields.append((_to_str(k), _to_str(v)))

    @property
    def fields(self) -> List[Tuple[str, str]]:
        return list(self._fields)

    @fields.setter
    def fields(self, value: Iterable[Tuple[Any, Any]]) -> None:
        self._fields = [(_to_str(k), _to_str(v)) for k, v in value]

    def __getitem__(self, key: Any) -> str:
        kl = _to_str(key).lower()
        for k, v in self._fields:
            if k.lower() == kl:
                return v
        raise KeyError(key)

    def __setitem__(self, key: Any, value: Any) -> None:
        ks = _to_str(key)
        vs = _to_str(value)
        kl = ks.lower()
        new_fields: List[Tuple[str, str]] = []
        replaced = False
        for k, v in self._fields:
            if k.lower() == kl:
                if not replaced:
                    new_fields.append((ks, vs))
                    replaced = True
            else:
                new_fields.append((k, v))
        if not replaced:
            new_fields.append((ks, vs))
        self._fields = new_fields

    def __delitem__(self, key: Any) -> None:
        kl = _to_str(key).lower()
        before = len(self._fields)
        self._fields = [(k, v) for k, v in self._fields if k.lower() != kl]
        if len(self._fields) == before:
            raise KeyError(key)

    def __contains__(self, key: object) -> bool:
        kl = _to_str(key).lower()
        return any(k.lower() == kl for k, _ in self._fields)

    def __len__(self) -> int:
        return len(self.keys(multi=False))

    def __bool__(self) -> bool:
        return bool(self._fields)

    def __iter__(self):
        return iter(self.keys(multi=False))

    def __repr__(self) -> str:
        return "Headers(%r)" % (self._fields,)

    def get(self, key: Any, default: Any = None) -> Any:
        kl = _to_str(key).lower()
        for k, v in self._fields:
            if k.lower() == kl:
                return v
        return default

    def get_all(self, key: Any) -> List[str]:
        kl = _to_str(key).lower()
        return [v for k, v in self._fields if k.lower() == kl]

    def set_all(self, key: Any, values: Iterable[Any]) -> None:
        ks = _to_str(key)
        kl = ks.lower()
        self._fields = [(k, v) for k, v in self._fields if k.lower() != kl]
        for v in values:
            self._fields.append((ks, _to_str(v)))

    def add(self, key: Any, value: Any) -> None:
        self._fields.append((_to_str(key), _to_str(value)))

    def pop(self, key: Any, default: Any = None) -> Any:
        kl = _to_str(key).lower()
        found = None
        has = False
        new_fields: List[Tuple[str, str]] = []
        for k, v in self._fields:
            if k.lower() == kl:
                if not has:
                    found = v
                    has = True
            else:
                new_fields.append((k, v))
        self._fields = new_fields
        return found if has else default

    def keys(self, multi: bool = False) -> List[str]:
        if multi:
            return [k for k, _ in self._fields]
        seen = set()
        out: List[str] = []
        for k, _ in self._fields:
            kl = k.lower()
            if kl not in seen:
                seen.add(kl)
                out.append(k)
        return out

    def values(self, multi: bool = False) -> List[str]:
        if multi:
            return [v for _, v in self._fields]
        seen = set()
        out: List[str] = []
        for k, v in self._fields:
            kl = k.lower()
            if kl not in seen:
                seen.add(kl)
                out.append(v)
        return out

    def items(self, multi: bool = False) -> List[Tuple[str, str]]:
        if multi:
            return list(self._fields)
        seen = set()
        out: List[Tuple[str, str]] = []
        for k, v in self._fields:
            kl = k.lower()
            if kl not in seen:
                seen.add(kl)
                out.append((k, v))
        return out

    def update(self, other: Any) -> None:
        if isinstance(other, Headers):
            for k, v in other._fields:
                self[k] = v
        elif hasattr(other, "items") and callable(other.items):
            for k, v in other.items():
                self[k] = v
        else:
            for k, v in other:
                self[k] = v

    def copy(self) -> "Headers":
        return Headers(self._fields)

    def to_pairs(self) -> List[List[str]]:
        return [[k, v] for k, v in self._fields]


class _QueryProxy:
    """Dict-like query parameter view synchronized back to Request.path / url."""

    def __init__(self, req: "Request") -> None:
        self._req = req

    def _pairs(self) -> List[Tuple[str, str]]:
        parts = urlsplit(self._req._path)
        return parse_qsl(parts.query, keep_blank_values=True)

    def _write(self, pairs: List[Tuple[str, str]]) -> None:
        parts = urlsplit(self._req._path)
        new_q = urlencode(pairs, doseq=True)
        path_only = parts.path or "/"
        self._req._path = urlunsplit(("", "", path_only, new_q, parts.fragment))

    def __getitem__(self, key: str) -> str:
        for k, v in self._pairs():
            if k == key:
                return v
        raise KeyError(key)

    def __setitem__(self, key: str, value: Any) -> None:
        ks = _to_str(key)
        vs = _to_str(value)
        pairs = self._pairs()
        out: List[Tuple[str, str]] = []
        replaced = False
        for k, v in pairs:
            if k == ks:
                if not replaced:
                    out.append((ks, vs))
                    replaced = True
            else:
                out.append((k, v))
        if not replaced:
            out.append((ks, vs))
        self._write(out)

    def __delitem__(self, key: str) -> None:
        ks = _to_str(key)
        pairs = self._pairs()
        out = [(k, v) for k, v in pairs if k != ks]
        if len(out) == len(pairs):
            raise KeyError(key)
        self._write(out)

    def __contains__(self, key: object) -> bool:
        ks = _to_str(key)
        return any(k == ks for k, _ in self._pairs())

    def __len__(self) -> int:
        return len(self.keys())

    def __iter__(self):
        return iter(self.keys())

    def __bool__(self) -> bool:
        return bool(self._pairs())

    def __repr__(self) -> str:
        return "Query(%r)" % (self._pairs(),)

    def get(self, key: str, default: Any = None) -> Any:
        for k, v in self._pairs():
            if k == key:
                return v
        return default

    def get_all(self, key: str) -> List[str]:
        return [v for k, v in self._pairs() if k == key]

    def set_all(self, key: str, values: Iterable[Any]) -> None:
        ks = _to_str(key)
        out = [(k, v) for k, v in self._pairs() if k != ks]
        for v in values:
            out.append((ks, _to_str(v)))
        self._write(out)

    def add(self, key: str, value: Any) -> None:
        pairs = self._pairs()
        pairs.append((_to_str(key), _to_str(value)))
        self._write(pairs)

    def pop(self, key: str, default: Any = None) -> Any:
        ks = _to_str(key)
        found = None
        has = False
        out: List[Tuple[str, str]] = []
        for k, v in self._pairs():
            if k == ks:
                if not has:
                    found = v
                    has = True
            else:
                out.append((k, v))
        self._write(out)
        return found if has else default

    def clear(self) -> None:
        self._write([])

    def keys(self, multi: bool = False) -> List[str]:
        pairs = self._pairs()
        if multi:
            return [k for k, _ in pairs]
        seen = set()
        out: List[str] = []
        for k, _ in pairs:
            if k not in seen:
                seen.add(k)
                out.append(k)
        return out

    def values(self, multi: bool = False) -> List[str]:
        pairs = self._pairs()
        if multi:
            return [v for _, v in pairs]
        seen = set()
        out: List[str] = []
        for k, v in pairs:
            if k not in seen:
                seen.add(k)
                out.append(v)
        return out

    def items(self, multi: bool = False) -> List[Tuple[str, str]]:
        pairs = self._pairs()
        if multi:
            return pairs
        seen = set()
        out: List[Tuple[str, str]] = []
        for k, v in pairs:
            if k not in seen:
                seen.add(k)
                out.append((k, v))
        return out

    def update(self, other: Any) -> None:
        if hasattr(other, "items") and callable(other.items):
            for k, v in other.items():
                self[k] = v
        else:
            for k, v in other:
                self[k] = v

    def to_dict(self) -> Dict[str, str]:
        return dict(self.items(multi=False))


def _default_port(scheme: str) -> int:
    s = (scheme or "").lower()
    if s in ("https", "wss"):
        return 443
    return 80


def _format_host(host: str, port: int, scheme: str) -> str:
    h = host or ""
    if ":" in h and not h.startswith("["):
        h = "[%s]" % h
    if port and port != _default_port(scheme):
        return "%s:%d" % (h, port)
    return h


class Request:
    """Lightweight mitmproxy.http.Request implementation."""

    def __init__(
        self,
        method: str = "GET",
        url: str = "http://localhost/",
        headers: Any = None,
        content: Any = b"",
    ) -> None:
        self.method: str = method or "GET"
        self.scheme: str = "http"
        self.host: str = ""
        self.port: int = 80
        self._path: str = "/"
        self.headers: Headers = Headers(headers)
        self._content: bytes = _to_bytes(content)
        self._query_proxy = _QueryProxy(self)
        self.url = url

    @property
    def path(self) -> str:
        return self._path

    @path.setter
    def path(self, value: str) -> None:
        s = _to_str(value)
        if not s:
            self._path = "/"
        elif not s.startswith("/"):
            self._path = "/" + s
        else:
            self._path = s

    @property
    def url(self) -> str:
        netloc = _format_host(self.host, self.port, self.scheme)
        if not netloc:
            return self._path
        return "%s://%s%s" % (self.scheme or "http", netloc, self._path)

    @url.setter
    def url(self, value: str) -> None:
        raw = _to_str(value)
        parts = urlsplit(raw)
        if parts.scheme:
            self.scheme = parts.scheme.lower()
        if parts.hostname is not None:
            self.host = parts.hostname
        if parts.port is not None:
            self.port = int(parts.port)
        elif parts.scheme:
            self.port = _default_port(parts.scheme)
        p = parts.path or "/"
        self._path = urlunsplit(("", "", p, parts.query, parts.fragment))

    @property
    def pretty_url(self) -> str:
        return self.url

    @property
    def pretty_host(self) -> str:
        return self.host

    @property
    def query(self) -> _QueryProxy:
        return self._query_proxy

    @query.setter
    def query(self, value: Any) -> None:
        parts = urlsplit(self._path)
        if value is None:
            new_q = ""
        elif isinstance(value, str):
            new_q = value.lstrip("?")
        elif hasattr(value, "items") and callable(value.items):
            new_q = urlencode(list(value.items()), doseq=True)
        else:
            new_q = urlencode(list(value), doseq=True)
        self._path = urlunsplit(("", "", parts.path or "/", new_q, parts.fragment))

    @property
    def content(self) -> bytes:
        return self._content

    @content.setter
    def content(self, value: Any) -> None:
        self._content = _to_bytes(value)

    @property
    def raw_content(self) -> bytes:
        return self._content

    @raw_content.setter
    def raw_content(self, value: Any) -> None:
        self._content = _to_bytes(value)

    @property
    def text(self) -> str:
        return self._content.decode("utf-8", errors="replace")

    @text.setter
    def text(self, value: str) -> None:
        self._content = _to_bytes(value)

    def get_text(self, strict: Optional[bool] = True, default: Optional[str] = None) -> Optional[str]:
        if not self._content:
            return default if default is not None else ""
        if strict:
            return self._content.decode("utf-8", errors="strict")
        return self._content.decode("utf-8", errors="replace")

    def json(self) -> Any:
        return json.loads(self.text)

    def set_text(self, text: str) -> None:
        self.text = text


def _reason_for_status(code: int) -> str:
    try:
        return _http.HTTPStatus(int(code)).phrase
    except Exception:
        return ""


class Response:
    """Lightweight mitmproxy.http.Response implementation."""

    def __init__(
        self,
        status_code: int = 200,
        headers: Any = None,
        content: Any = b"",
        reason: Optional[str] = None,
    ) -> None:
        self.status_code: int = int(status_code)
        self.reason: str = (
            _reason_for_status(self.status_code) if reason is None else _to_str(reason)
        )
        self.headers: Headers = Headers(headers)
        self._content: bytes = _to_bytes(content)

    @classmethod
    def make(
        cls,
        status_code: int = 200,
        content: Any = b"",
        headers: Any = None,
    ) -> "Response":
        return cls(
            status_code=status_code,
            headers=headers,
            content=content,
            reason=_reason_for_status(status_code),
        )

    @property
    def content(self) -> bytes:
        return self._content

    @content.setter
    def content(self, value: Any) -> None:
        self._content = _to_bytes(value)

    @property
    def raw_content(self) -> bytes:
        return self._content

    @raw_content.setter
    def raw_content(self, value: Any) -> None:
        self._content = _to_bytes(value)

    @property
    def text(self) -> str:
        return self._content.decode("utf-8", errors="replace")

    @text.setter
    def text(self, value: str) -> None:
        self._content = _to_bytes(value)

    def get_text(self, strict: Optional[bool] = True, default: Optional[str] = None) -> Optional[str]:
        if not self._content:
            return default if default is not None else ""
        if strict:
            return self._content.decode("utf-8", errors="strict")
        return self._content.decode("utf-8", errors="replace")

    def json(self) -> Any:
        return json.loads(self.text)

    def set_text(self, text: str) -> None:
        self.text = text


class HTTPFlow:
    """Lightweight mitmproxy.http.HTTPFlow implementation."""

    def __init__(
        self,
        flow_id: str,
        request: Request,
        response: Optional[Response] = None,
        metadata: Optional[Dict[str, Any]] = None,
    ) -> None:
        self.id: str = flow_id
        self.request: Request = request
        self.response: Optional[Response] = response
        self.metadata: Dict[str, Any] = dict(metadata) if metadata is not None else {}
        self.killed: bool = False

    def kill(self) -> None:
        self.killed = True


def _format_log_arg(val: Any) -> str:
    if isinstance(val, (dict, list)):
        try:
            return json.dumps(val, ensure_ascii=False)
        except (TypeError, ValueError, RecursionError):
            return _to_str(val)
    return _to_str(val)


class _CtxLogger:
    def _emit(self, level: str, msg: Any, args: tuple) -> None:
        if not args:
            text = _format_log_arg(msg)
        else:
            formatted: Optional[str] = None
            if isinstance(msg, str):
                try:
                    formatted = msg % args
                except Exception:
                    formatted = None
            if formatted is not None:
                text = formatted
            else:
                text = " ".join(_format_log_arg(x) for x in (msg, *args))
        _append_log("[%s] %s" % (level, text))

    def debug(self, msg: Any, *args: Any) -> None:
        self._emit("DEBUG", msg, args)

    def info(self, msg: Any, *args: Any) -> None:
        self._emit("INFO", msg, args)

    def warn(self, msg: Any, *args: Any) -> None:
        self._emit("WARN", msg, args)

    def warning(self, msg: Any, *args: Any) -> None:
        self._emit("WARNING", msg, args)

    def error(self, msg: Any, *args: Any) -> None:
        self._emit("ERROR", msg, args)


def _install_mitmproxy_shim() -> None:
    mitm_mod = types.ModuleType("mitmproxy")
    http_mod = types.ModuleType("mitmproxy.http")
    ctx_mod = types.ModuleType("mitmproxy.ctx")

    http_mod.Headers = Headers
    http_mod.Request = Request
    http_mod.Response = Response
    http_mod.HTTPFlow = HTTPFlow

    ctx_mod.log = _CtxLogger()

    mitm_mod.http = http_mod
    mitm_mod.ctx = ctx_mod

    sys.modules["mitmproxy"] = mitm_mod
    sys.modules["mitmproxy.http"] = http_mod
    sys.modules["mitmproxy.ctx"] = ctx_mod


_install_mitmproxy_shim()


_script_cache: Dict[str, Dict[str, Any]] = {}
_mod_seq = 0


def _compile_entry(source: bytes, filename: str, label: str) -> Dict[str, Any]:
    global _mod_seq
    _mod_seq += 1
    mod_name = "_qing_user_script_%d" % _mod_seq
    mod = types.ModuleType(mod_name)
    mod.__file__ = filename
    mod.__package__ = ""

    script_dir = os.path.dirname(os.path.abspath(filename)) if filename else ""
    inserted = False
    if script_dir and script_dir not in sys.path:
        sys.path.insert(0, script_dir)
        inserted = True
    try:
        code_obj = compile(source, label, "exec")
        exec(code_obj, mod.__dict__)
    finally:
        if inserted:
            try:
                sys.path.remove(script_dir)
            except ValueError:
                pass

    raw_addons = getattr(mod, "addons", None)
    addons: List[Any] = []
    if isinstance(raw_addons, (list, tuple)):
        addons = list(raw_addons)

    has_req = callable(getattr(mod, "request", None)) or any(
        callable(getattr(a, "request", None)) for a in addons
    )
    has_resp = callable(getattr(mod, "response", None)) or any(
        callable(getattr(a, "response", None)) for a in addons
    )
    return {
        "module": mod,
        "addons": addons,
        "hasRequest": bool(has_req),
        "hasResponse": bool(has_resp),
    }


def _load_script(script_path: str, inline_code: str) -> Dict[str, Any]:
    if inline_code:
        label = script_path or "<dryrun>"
        return _compile_entry(inline_code.encode("utf-8"), label, label)

    if not script_path:
        raise ValueError("脚本路径为空")
    with open(script_path, "rb") as fh:
        raw = fh.read()
    digest = hashlib.sha256(raw).hexdigest()
    cached = _script_cache.get(script_path)
    if cached is not None and cached.get("hash") == digest:
        return cached
    entry = _compile_entry(raw, script_path, script_path)
    entry["hash"] = digest
    _script_cache[script_path] = entry
    return entry


def _sanitize_metadata(meta: Any) -> Dict[str, Any]:
    if not isinstance(meta, dict):
        return {}
    try:
        return json.loads(json.dumps(meta, ensure_ascii=False, default=str))
    except Exception:
        return {}


def _req_from_msg(data: Optional[Dict[str, Any]]) -> Request:
    if not data:
        return Request()
    body_b64 = data.get("bodyB64") or ""
    body = base64.b64decode(body_b64) if body_b64 else b""
    return Request(
        method=data.get("method") or "GET",
        url=data.get("url") or "http://localhost/",
        headers=data.get("headers") or [],
        content=body,
    )


def _resp_from_msg(data: Optional[Dict[str, Any]]) -> Optional[Response]:
    if data is None:
        return None
    body_b64 = data.get("bodyB64") or ""
    body = base64.b64decode(body_b64) if body_b64 else b""
    return Response(
        status_code=int(data.get("statusCode") or 200),
        headers=data.get("headers") or [],
        content=body,
        reason=data.get("reason"),
    )


def _req_snapshot(req: Request) -> Tuple[str, str, List[List[str]], bytes]:
    return (req.method, req.url, req.headers.to_pairs(), bytes(req.content))


def _resp_snapshot(resp: Response) -> Tuple[int, str, List[List[str]], bytes]:
    return (int(resp.status_code), resp.reason, resp.headers.to_pairs(), bytes(resp.content))


def _run_hook(entry: Dict[str, Any], flow: HTTPFlow, phase: str) -> None:
    mod = entry["module"]
    addons = entry["addons"]
    top_fn = getattr(mod, phase, None)
    if callable(top_fn):
        top_fn(flow)
    for addon in addons:
        if flow.killed:
            break
        if phase == "request" and flow.response is not None:
            break
        fn = getattr(addon, phase, None)
        if callable(fn):
            fn(flow)


class _LogStream:
    """Line-buffered stream replacing sys.stdout/sys.stderr in chronological order."""

    encoding = "utf-8"
    errors = "replace"
    closed = False

    def __init__(self, prefix: str = "") -> None:
        self._prefix = prefix
        self._buf: List[str] = []

    def _emit_buffer(self) -> None:
        if not self._buf:
            return
        chunk = "".join(self._buf)
        self._buf.clear()
        if chunk.endswith("\r\n"):
            chunk = chunk[:-2]
        elif chunk.endswith("\n"):
            chunk = chunk[:-1]
        if chunk:
            _append_log(self._prefix + chunk)

    def write(self, s: Any) -> int:
        if s is None:
            return 0
        text = s if isinstance(s, str) else _to_str(s)
        if not text:
            return 0
        self._buf.append(text)
        if text.endswith("\n"):
            self._emit_buffer()
        return len(text)

    def writelines(self, lines: Iterable[Any]) -> None:
        for line in lines:
            self.write(line)

    def flush(self) -> None:
        pass

    def finalize(self) -> None:
        self._emit_buffer()

    def isatty(self) -> bool:
        return False

    def writable(self) -> bool:
        return True

    def readable(self) -> bool:
        return False

    def seekable(self) -> bool:
        return False


def _handle_one(msg: Dict[str, Any]) -> Dict[str, Any]:
    global _active_logs
    _active_logs = []

    op = msg.get("op") or "request"
    script_path = msg.get("scriptPath") or ""
    inline_code = msg.get("code") or ""
    flow_id = msg.get("flowId") or ""
    phase = msg.get("phase") or op

    out_stream = _LogStream("")
    err_stream = _LogStream("[STDERR] ")
    old_stdout, old_stderr = sys.stdout, sys.stderr
    sys.stdout, sys.stderr = out_stream, err_stream

    res: Dict[str, Any] = {
        "ok": True,
        "error": "",
        "logs": [],
        "hasRequest": False,
        "hasResponse": False,
        "killed": False,
        "mock": False,
        "requestChanged": False,
        "responseChanged": False,
        "metadataChanged": False,
        "metadata": {},
    }

    try:
        entry = _load_script(script_path, inline_code)
        res["hasRequest"] = entry["hasRequest"]
        res["hasResponse"] = entry["hasResponse"]

        req_obj = _req_from_msg(msg.get("request"))
        meta_in = _sanitize_metadata(msg.get("metadata") or {})
        meta_before_json = json.dumps(meta_in, sort_keys=True, ensure_ascii=False)

        req_before = _req_snapshot(req_obj)
        resp_msg = msg.get("response")

        if op == "request":
            flow = HTTPFlow(flow_id, req_obj, None, meta_in)
            _run_hook(entry, flow, "request")
            res["killed"] = bool(flow.killed)
            req_after = _req_snapshot(flow.request)
            if req_after != req_before:
                res["requestChanged"] = True
                res["request"] = {
                    "method": req_after[0],
                    "url": req_after[1],
                    "headers": req_after[2],
                    "bodyChanged": req_after[3] != req_before[3],
                    "bodyB64": base64.b64encode(req_after[3]).decode("ascii")
                    if req_after[3] != req_before[3]
                    else "",
                }
            if not flow.killed and flow.response is not None:
                res["mock"] = True
                mr = flow.response
                res["response"] = {
                    "statusCode": int(mr.status_code),
                    "reason": mr.reason,
                    "headers": mr.headers.to_pairs(),
                    "bodyChanged": True,
                    "bodyB64": base64.b64encode(bytes(mr.content)).decode("ascii"),
                }
            meta_out = _sanitize_metadata(flow.metadata)
            res["metadata"] = meta_out
            res["metadataChanged"] = (
                json.dumps(meta_out, sort_keys=True, ensure_ascii=False) != meta_before_json
            )

        elif op == "response":
            resp_obj = _resp_from_msg(resp_msg) if resp_msg is not None else Response()
            resp_before = _resp_snapshot(resp_obj)
            flow = HTTPFlow(flow_id, req_obj, resp_obj, meta_in)
            _run_hook(entry, flow, "response")
            res["killed"] = bool(flow.killed)
            if flow.response is not None:
                resp_after = _resp_snapshot(flow.response)
                if resp_after != resp_before:
                    res["responseChanged"] = True
                    res["response"] = {
                        "statusCode": resp_after[0],
                        "reason": resp_after[1],
                        "headers": resp_after[2],
                        "bodyChanged": resp_after[3] != resp_before[3],
                        "bodyB64": base64.b64encode(resp_after[3]).decode("ascii")
                        if resp_after[3] != resp_before[3]
                        else "",
                    }
            meta_out = _sanitize_metadata(flow.metadata)
            res["metadata"] = meta_out
            res["metadataChanged"] = (
                json.dumps(meta_out, sort_keys=True, ensure_ascii=False) != meta_before_json
            )

        elif op == "dryrun":
            run_req = phase in ("request", "both")
            run_resp = phase in ("response", "both")
            resp_obj = _resp_from_msg(resp_msg) if resp_msg is not None else Response()
            resp_before = _resp_snapshot(resp_obj)

            flow = HTTPFlow(
                flow_id,
                req_obj,
                None if run_req else resp_obj,
                meta_in,
            )

            if run_req:
                _run_hook(entry, flow, "request")
                res["killed"] = bool(flow.killed)
                req_after = _req_snapshot(flow.request)
                if req_after != req_before:
                    res["requestChanged"] = True
                    res["request"] = {
                        "method": req_after[0],
                        "url": req_after[1],
                        "headers": req_after[2],
                        "bodyChanged": req_after[3] != req_before[3],
                        "bodyB64": base64.b64encode(req_after[3]).decode("ascii")
                        if req_after[3] != req_before[3]
                        else "",
                    }
                if not flow.killed and flow.response is not None:
                    res["mock"] = True
                    mr = flow.response
                    res["response"] = {
                        "statusCode": int(mr.status_code),
                        "reason": mr.reason,
                        "headers": mr.headers.to_pairs(),
                        "bodyChanged": True,
                        "bodyB64": base64.b64encode(bytes(mr.content)).decode("ascii"),
                    }
                    run_resp = False

            if run_resp and not flow.killed:
                if flow.response is None:
                    flow.response = resp_obj
                _run_hook(entry, flow, "response")
                res["killed"] = bool(flow.killed)
                if flow.response is not None:
                    resp_after = _resp_snapshot(flow.response)
                    if resp_after != resp_before:
                        res["responseChanged"] = True
                        res["response"] = {
                            "statusCode": resp_after[0],
                            "reason": resp_after[1],
                            "headers": resp_after[2],
                            "bodyChanged": resp_after[3] != resp_before[3],
                            "bodyB64": base64.b64encode(resp_after[3]).decode("ascii")
                            if resp_after[3] != resp_before[3]
                            else "",
                        }

            meta_out = _sanitize_metadata(flow.metadata)
            res["metadata"] = meta_out
            res["metadataChanged"] = (
                json.dumps(meta_out, sort_keys=True, ensure_ascii=False) != meta_before_json
            )
        else:
            raise ValueError("unknown op: %s" % op)

    except (Exception, SystemExit) as exc:
        res["ok"] = False
        tb = traceback.format_exc()
        res["error"] = tb.strip() if tb and tb.strip() != "NoneType: None" else str(exc)
    finally:
        sys.stdout, sys.stderr = old_stdout, old_stderr
        out_stream.finalize()
        err_stream.finalize()
        res["logs"] = list(_active_logs)

    return res


def main() -> None:
    while True:
        line = sys.stdin.readline()
        if not line:
            break
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except Exception as exc:
            resp = {
                "ok": False,
                "error": "invalid request json: %s" % exc,
                "logs": [],
            }
        else:
            resp = _handle_one(msg)
        _proto_out.write(json.dumps(resp, ensure_ascii=False) + "\n")
        _proto_out.flush()


if __name__ == "__main__":
    main()
