#!/usr/bin/env python3
"""Persistent NDJSON worker implementing a zero-dependency mitmproxy shim.

Compatible with Python 3.8+.
Protocol:
  - Reads one JSON request object per line from stdin.
  - Writes one JSON response object per line to the original stdout fd.
  - Redirects sys.stdout / sys.stderr during hook execution into per-call logs.
"""

from __future__ import annotations

import ast
import base64
import hashlib
import http as _http
import io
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


class _CtxLogger:
    def _emit(self, level: str, msg: Any, args: tuple) -> None:
        text = _to_str(msg)
        if args:
            try:
                text = text % args
            except Exception:
                text = text + " " + " ".join(_to_str(a) for a in args)
        for line in text.splitlines() or [""]:
            _append_log("[%s] %s" % (level, line))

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


# ---------- Read-only AST diagnostics (never compile/exec/eval/import user code) ----------

_SUPPORTED_MITMPROXY_ROOT = frozenset({"http", "ctx"})
_SUPPORTED_MITMPROXY_SUBMODS = {
    "mitmproxy.http": frozenset({"HTTPFlow", "Request", "Response", "Headers"}),
    "mitmproxy.ctx": frozenset({"log"}),
}
_SUPPORTED_FLOW_ATTRS = frozenset({"id", "request", "response", "metadata", "killed", "kill"})
_SUPPORTED_HOOK_NAMES = frozenset({"request", "response"})

_UNSUPPORTED_MITMPROXY_HOOKS = frozenset({
    "websocket_message",
    "websocket_start",
    "websocket_end",
    "http_connect",
    "http_connect_upstream",
    "requestheaders",
    "responseheaders",
    "tcp_start",
    "tcp_message",
    "tcp_end",
    "running",
    "load",
    "configure",
    "done",
    "error",
    "tls_clienthello",
    "tls_start_client",
    "tls_start_server",
    "tls_established_client",
    "tls_established_server",
    "tls_failed_client",
    "tls_failed_server",
    "clientconnect",
    "clientdisconnect",
    "serverconnect",
    "serverdisconnect",
    "next_layer",
    "udp_start",
    "udp_message",
    "udp_end",
    "quic_start_client",
    "quic_start_server",
    "dns_request",
    "dns_response",
    "dns_error",
    "update",
})


def _make_diag(
    code: str,
    severity: str,
    line: int,
    col: int,
    end_line: Optional[int],
    end_col: Optional[int],
    message: str,
    params: Optional[Dict[str, str]] = None,
) -> Dict[str, Any]:
    l = max(1, int(line or 1))
    c = max(1, int(col or 1))
    el = int(end_line) if end_line is not None else l
    if el < l:
        el = l
    ec = int(end_col) if end_col is not None else c
    if el == l and ec < c:
        ec = c
    diag: Dict[str, Any] = {
        "code": code,
        "severity": severity,
        "line": l,
        "col": c,
        "endLine": el,
        "endCol": ec,
        "message": str(message),
    }
    if params:
        diag["params"] = {str(k): str(v) for k, v in params.items()}
    return diag


def _node_range(node: ast.AST) -> Tuple[int, int, int, int]:
    lineno = max(1, int(getattr(node, "lineno", 1) or 1))
    col = max(1, int((getattr(node, "col_offset", 0) or 0) + 1))
    end_lineno = getattr(node, "end_lineno", None)
    end_col_off = getattr(node, "end_col_offset", None)
    if end_lineno is None:
        end_lineno = lineno
    if end_col_off is None:
        end_col = col
    else:
        end_col = int(end_col_off) + 1
    end_lineno = max(lineno, int(end_lineno))
    if end_lineno == lineno and end_col < col:
        end_col = col
    return lineno, col, end_lineno, end_col


def _def_header_range(node: ast.AST) -> Tuple[int, int, int, int]:
    lineno = max(1, int(getattr(node, "lineno", 1) or 1))
    col = max(1, int((getattr(node, "col_offset", 0) or 0) + 1))
    name = getattr(node, "name", "") or ""
    prefix_len = 10 if isinstance(node, ast.AsyncFunctionDef) else 4
    return lineno, col, lineno, max(col, col + prefix_len + len(name))


def _alias_range(parent: ast.AST, alias: ast.alias) -> Tuple[int, int, int, int]:
    if getattr(alias, "lineno", None) is not None:
        return _node_range(alias)
    return _node_range(parent)


def _method_decorator_kind(fn: ast.AST) -> str:
    for dec in getattr(fn, "decorator_list", ()) or ():
        if isinstance(dec, ast.Name):
            if dec.id == "staticmethod":
                return "staticmethod"
            if dec.id == "classmethod":
                return "classmethod"
    return "method"


def _fn_pos_args(fn: ast.AST) -> List[ast.arg]:
    args = fn.args  # type: ignore[attr-defined]
    posonly = list(getattr(args, "posonlyargs", ()) or ())
    return posonly + list(args.args or ())


def _fn_all_arg_names(args: ast.arguments) -> set:
    names = set()
    for a in getattr(args, "posonlyargs", ()) or ():
        names.add(a.arg)
    for a in args.args or ():
        names.add(a.arg)
    for a in args.kwonlyargs or ():
        names.add(a.arg)
    if args.vararg is not None:
        names.add(args.vararg.arg)
    if args.kwarg is not None:
        names.add(args.kwarg.arg)
    return names


def _hook_arity_ok(fn: ast.AST, expected: int) -> bool:
    args = fn.args  # type: ignore[attr-defined]
    all_pos = _fn_pos_args(fn)
    total_pos = len(all_pos)
    num_defaults = len(args.defaults or ())
    min_pos = total_pos - num_defaults
    if min_pos > expected:
        return False
    if args.vararg is None and total_pos < expected:
        return False
    for kd in args.kw_defaults or ():
        if kd is None:
            return False
    return True


def _check_flow_attrs(fn: ast.AST, flow_param: str, diags: List[Dict[str, Any]]) -> None:
    def walk(node: ast.AST) -> None:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            for dec in node.decorator_list:
                walk(dec)
            for d in node.args.defaults:
                walk(d)
            for d in node.args.kw_defaults:
                if d is not None:
                    walk(d)
            if flow_param in _fn_all_arg_names(node.args):
                return
            for stmt in node.body:
                walk(stmt)
            return
        if isinstance(node, ast.Lambda):
            for d in node.args.defaults:
                walk(d)
            for d in node.args.kw_defaults:
                if d is not None:
                    walk(d)
            if flow_param in _fn_all_arg_names(node.args):
                return
            walk(node.body)
            return
        if isinstance(node, ast.Attribute):
            if isinstance(node.value, ast.Name) and node.value.id == flow_param:
                attr = node.attr
                if attr not in _SUPPORTED_FLOW_ATTRS and not (
                    attr.startswith("__") and attr.endswith("__")
                ):
                    l, c, el, ec = _node_range(node)
                    diags.append(
                        _make_diag(
                            "unsupported_mitmproxy",
                            "warning",
                            l,
                            c,
                            el,
                            ec,
                            "unsupported flow attribute '%s'" % attr,
                            {"name": "flow.%s" % attr},
                        )
                    )
        for child in ast.iter_child_nodes(node):
            walk(child)

    for stmt in getattr(fn, "body", ()) or ():
        walk(stmt)


def _extract_addon_class_names(expr: ast.AST, var_to_class: Dict[str, str], class_defs: Dict[str, ast.ClassDef]) -> List[str]:
    names: List[str] = []
    if isinstance(expr, (ast.List, ast.Tuple, ast.Set)):
        for elt in expr.elts:
            names.extend(_extract_addon_class_names(elt, var_to_class, class_defs))
    elif isinstance(expr, ast.Call):
        if isinstance(expr.func, ast.Name) and expr.func.id in class_defs:
            names.append(expr.func.id)
    elif isinstance(expr, ast.Name):
        if expr.id in class_defs:
            names.append(expr.id)
        elif expr.id in var_to_class:
            names.append(var_to_class[expr.id])
    return names


def _check_script(code: str, phase: str) -> List[Dict[str, Any]]:
    norm_phase = (phase or "").strip().lower()
    if norm_phase not in ("request", "response", "both"):
        norm_phase = ""

    if not code or not code.strip():
        return []

    try:
        tree = ast.parse(code, filename="<script>")
    except SyntaxError as exc:
        line = getattr(exc, "lineno", None) or 1
        col = getattr(exc, "offset", None) or 1
        end_line = getattr(exc, "end_lineno", None) or line
        end_col = getattr(exc, "end_offset", None)
        if end_col is None:
            end_col = col
        msg = exc.msg or str(exc)
        return [_make_diag("syntax_error", "error", line, col, end_line, end_col, msg)]
    except ValueError as exc:
        return [_make_diag("syntax_error", "error", 1, 1, 1, 1, str(exc))]

    diags: List[Dict[str, Any]] = []

    # 1. Unsupported mitmproxy imports anywhere in the module.
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                name = alias.name
                if name == "mitmproxy" or name in _SUPPORTED_MITMPROXY_SUBMODS:
                    continue
                if name.startswith("mitmproxy."):
                    l, c, el, ec = _alias_range(node, alias)
                    diags.append(
                        _make_diag(
                            "unsupported_mitmproxy",
                            "warning",
                            l,
                            c,
                            el,
                            ec,
                            "unsupported mitmproxy import '%s'" % name,
                            {"name": name},
                        )
                    )
        elif isinstance(node, ast.ImportFrom):
            if node.level and node.level > 0:
                continue
            mod = node.module or ""
            if mod == "mitmproxy":
                for alias in node.names:
                    if alias.name == "*":
                        l, c, el, ec = _alias_range(node, alias)
                        diags.append(
                            _make_diag(
                                "unsupported_mitmproxy",
                                "warning",
                                l,
                                c,
                                el,
                                ec,
                                "unsupported mitmproxy import 'mitmproxy.*'",
                                {"name": "mitmproxy.*"},
                            )
                        )
                    elif alias.name not in _SUPPORTED_MITMPROXY_ROOT:
                        full = "mitmproxy.%s" % alias.name
                        l, c, el, ec = _alias_range(node, alias)
                        diags.append(
                            _make_diag(
                                "unsupported_mitmproxy",
                                "warning",
                                l,
                                c,
                                el,
                                ec,
                                "unsupported mitmproxy import '%s'" % full,
                                {"name": full},
                            )
                        )
            elif mod in _SUPPORTED_MITMPROXY_SUBMODS:
                allowed = _SUPPORTED_MITMPROXY_SUBMODS[mod]
                for alias in node.names:
                    if alias.name == "*":
                        full = "%s.*" % mod
                        l, c, el, ec = _alias_range(node, alias)
                        diags.append(
                            _make_diag(
                                "unsupported_mitmproxy",
                                "warning",
                                l,
                                c,
                                el,
                                ec,
                                "unsupported mitmproxy import '%s'" % full,
                                {"name": full},
                            )
                        )
                    elif alias.name not in allowed:
                        full = "%s.%s" % (mod, alias.name)
                        l, c, el, ec = _alias_range(node, alias)
                        diags.append(
                            _make_diag(
                                "unsupported_mitmproxy",
                                "warning",
                                l,
                                c,
                                el,
                                ec,
                                "unsupported mitmproxy import '%s'" % full,
                                {"name": full},
                            )
                        )
            elif mod.startswith("mitmproxy."):
                l, c, el, ec = _node_range(node)
                diags.append(
                    _make_diag(
                        "unsupported_mitmproxy",
                        "warning",
                        l,
                        c,
                        el,
                        ec,
                        "unsupported mitmproxy import '%s'" % mod,
                        {"name": mod},
                    )
                )

    # 2. Collect top-level functions, classes, and addons references.
    top_funcs: Dict[str, ast.AST] = {}
    class_defs: Dict[str, ast.ClassDef] = {}
    var_to_class: Dict[str, str] = {}
    addon_exprs: List[ast.AST] = []

    for stmt in tree.body:
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if stmt.name in _SUPPORTED_HOOK_NAMES:
                top_funcs[stmt.name] = stmt
            elif stmt.name in _UNSUPPORTED_MITMPROXY_HOOKS:
                l, c, el, ec = _def_header_range(stmt)
                diags.append(
                    _make_diag(
                        "unsupported_mitmproxy",
                        "warning",
                        l,
                        c,
                        el,
                        ec,
                        "unsupported mitmproxy hook '%s'" % stmt.name,
                        {"name": stmt.name},
                    )
                )
        elif isinstance(stmt, ast.ClassDef):
            class_defs[stmt.name] = stmt
        elif isinstance(stmt, ast.Assign):
            for target in stmt.targets:
                if isinstance(target, ast.Name):
                    if target.id == "addons":
                        addon_exprs.append(stmt.value)
                    elif isinstance(stmt.value, ast.Call) and isinstance(stmt.value.func, ast.Name):
                        var_to_class[target.id] = stmt.value.func.id
                    elif isinstance(stmt.value, ast.Name):
                        var_to_class[target.id] = stmt.value.id
        elif isinstance(stmt, ast.AnnAssign):
            if isinstance(stmt.target, ast.Name) and stmt.value is not None:
                if stmt.target.id == "addons":
                    addon_exprs.append(stmt.value)
                elif isinstance(stmt.value, ast.Call) and isinstance(stmt.value.func, ast.Name):
                    var_to_class[stmt.target.id] = stmt.value.func.id
                elif isinstance(stmt.value, ast.Name):
                    var_to_class[stmt.target.id] = stmt.value.id
        elif isinstance(stmt, ast.AugAssign):
            if isinstance(stmt.target, ast.Name) and stmt.target.id == "addons":
                addon_exprs.append(stmt.value)
        elif isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Call):
            call = stmt.value
            if (
                isinstance(call.func, ast.Attribute)
                and isinstance(call.func.value, ast.Name)
                and call.func.value.id == "addons"
                and call.func.attr in ("append", "extend")
                and call.args
            ):
                addon_exprs.append(call.args[0])

    # Resolve transitive simple aliases (e.g. a = Cls(); b = a; addons = [b]).
    def resolve_class(name: str) -> Optional[str]:
        seen = set()
        cur = name
        while cur not in class_defs and cur in var_to_class and cur not in seen:
            seen.add(cur)
            cur = var_to_class[cur]
        return cur if cur in class_defs else None

    resolved_var_to_class: Dict[str, str] = {}
    for var_name, target_name in var_to_class.items():
        cls = resolve_class(target_name)
        if cls is not None:
            resolved_var_to_class[var_name] = cls

    req_defs: List[ast.AST] = []
    resp_defs: List[ast.AST] = []

    def check_hook_def(fn: ast.AST, expected_arity: int, is_method: bool) -> None:
        if fn.name == "request":  # type: ignore[attr-defined]
            req_defs.append(fn)
        else:
            resp_defs.append(fn)
        if not _hook_arity_ok(fn, expected_arity):
            all_pos = _fn_pos_args(fn)
            l, c, el, ec = _def_header_range(fn)
            if is_method and expected_arity == 2:
                msg = "addon method '%s' must accept 2 positional arguments (self, flow), got %d" % (
                    fn.name,  # type: ignore[attr-defined]
                    len(all_pos),
                )
            else:
                msg = "hook '%s' must accept 1 positional argument (flow), got %d" % (
                    fn.name,  # type: ignore[attr-defined]
                    len(all_pos),
                )
            diags.append(
                _make_diag(
                    "bad_hook_arity",
                    "warning",
                    l,
                    c,
                    el,
                    ec,
                    msg,
                    {
                        "name": fn.name,  # type: ignore[attr-defined]
                        "expected": str(expected_arity),
                        "found": str(len(all_pos)),
                    },
                )
            )
        all_pos = _fn_pos_args(fn)
        flow_idx = expected_arity - 1
        if len(all_pos) > flow_idx:
            _check_flow_attrs(fn, all_pos[flow_idx].arg, diags)

    for hook_name in ("request", "response"):
        if hook_name in top_funcs:
            check_hook_def(top_funcs[hook_name], 1, False)

    seen_addon_classes = set()
    for expr in addon_exprs:
        for cls_name in _extract_addon_class_names(expr, resolved_var_to_class, class_defs):
            if cls_name in seen_addon_classes:
                continue
            seen_addon_classes.add(cls_name)
            cls_node = class_defs[cls_name]
            for stmt in cls_node.body:
                if not isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    continue
                if stmt.name in _SUPPORTED_HOOK_NAMES:
                    kind = _method_decorator_kind(stmt)
                    expected = 1 if kind == "staticmethod" else 2
                    check_hook_def(stmt, expected, kind != "staticmethod")
                elif stmt.name in _UNSUPPORTED_MITMPROXY_HOOKS:
                    l, c, el, ec = _def_header_range(stmt)
                    diags.append(
                        _make_diag(
                            "unsupported_mitmproxy",
                            "warning",
                            l,
                            c,
                            el,
                            ec,
                            "unsupported mitmproxy hook '%s'" % stmt.name,
                            {"name": stmt.name},
                        )
                    )

    has_req = bool(req_defs)
    has_resp = bool(resp_defs)

    if not has_req and not has_resp:
        diags.append(
            _make_diag(
                "no_hook",
                "warning",
                1,
                1,
                1,
                1,
                "no request(flow) or response(flow) hook found",
            )
        )
    elif norm_phase == "request" and not has_req and has_resp:
        l, c, el, ec = _def_header_range(resp_defs[0])
        diags.append(
            _make_diag(
                "phase_mismatch",
                "warning",
                l,
                c,
                el,
                ec,
                "rule phase is 'request' but script only defines 'response'",
                {"expected": "request", "found": "response"},
            )
        )
    elif norm_phase == "response" and not has_resp and has_req:
        l, c, el, ec = _def_header_range(req_defs[0])
        diags.append(
            _make_diag(
                "phase_mismatch",
                "warning",
                l,
                c,
                el,
                ec,
                "rule phase is 'response' but script only defines 'request'",
                {"expected": "response", "found": "request"},
            )
        )

    diags.sort(key=lambda d: (d["line"], d["col"], d["code"]))
    return diags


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


def _flush_captured(buf: io.StringIO, prefix: str = "") -> None:
    text = buf.getvalue()
    if not text:
        return
    for line in text.splitlines():
        _append_log(prefix + line)


def _handle_one(msg: Dict[str, Any]) -> Dict[str, Any]:
    global _active_logs
    _active_logs = []

    op = msg.get("op") or "request"
    script_path = msg.get("scriptPath") or ""
    inline_code = msg.get("code") or ""
    flow_id = msg.get("flowId") or ""
    phase = msg.get("phase") or op

    if op == "check":
        check_phase = msg.get("phase") or ""
        try:
            diagnostics = _check_script(inline_code, check_phase)
            return {
                "ok": True,
                "error": "",
                "logs": [],
                "diagnostics": diagnostics,
            }
        except Exception as exc:
            return {
                "ok": False,
                "error": str(exc),
                "logs": [],
                "diagnostics": [],
            }

    out_buf = io.StringIO()
    err_buf = io.StringIO()
    old_stdout, old_stderr = sys.stdout, sys.stderr
    sys.stdout, sys.stderr = out_buf, err_buf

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
        _flush_captured(out_buf)
        _flush_captured(err_buf, "[STDERR] ")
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
