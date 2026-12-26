/* ==========================================================================
   script_intellisense.js
   Python / mitmproxy-shim IntelliSense extensions for CodeMirror 6.
   Exposes window.QPY_INTEL:
     - extensions(opts)
     - _schema
     - setReadOnly(view, ro)
     - nextDiagnostic(view)
     - triggerLint(view)
   ========================================================================== */
(function(){
  'use strict';

  var VIEW_CTX = (typeof WeakMap === 'function') ? new WeakMap() : null;
  var RECHECK_EFFECT = null;

  function qcm(){
    return window.QCM || null;
  }

  function ensureRecheckEffect(Q){
    if(RECHECK_EFFECT) return RECHECK_EFFECT;
    if(Q && Q.StateEffect && typeof Q.StateEffect.define === 'function'){
      RECHECK_EFFECT = Q.StateEffect.define();
    }
    return RECHECK_EFFECT;
  }

  function tr(key, fallback, params){
    var out = '';
    try{
      if(window.QI18N && typeof window.QI18N.t === 'function'){
        var res = window.QI18N.t(key, params);
        if(res && res !== key) return res;
      }
    }catch(e){}
    out = String(fallback == null ? key : fallback);
    if(params && typeof params === 'object'){
      out = out.replace(/\{(\w+)\}/g, function(_, k){
        return (Object.prototype.hasOwnProperty.call(params, k) && params[k] != null)
          ? String(params[k]) : ('{' + k + '}');
      });
    }
    return out;
  }

  function docOf(item){
    if(!item) return '';
    if(item.docKey) return tr(item.docKey, item.docFallback || '', item.docParams);
    return item.doc || '';
  }

  /* ----------------------------------------------------------------------
     Contract C: mitmproxy shim API schema (exact names preserved in _schema)
     ---------------------------------------------------------------------- */
  var SCHEMA = {
    modules: {
      'mitmproxy': {
        docKey: 'sc.intel_mod_mitmproxy',
        docFallback: 'Qing mitmproxy compatibility shim package.',
        members: {
          http: { kind: 'module', ref: 'mitmproxy.http', docKey: 'sc.intel_mod_http', docFallback: 'HTTP flow, request, response, and headers classes.' },
          ctx:  { kind: 'module', ref: 'mitmproxy.ctx',  docKey: 'sc.intel_mod_ctx',  docFallback: 'Script execution context and logger.' }
        }
      },
      'mitmproxy.http': {
        docKey: 'sc.intel_mod_http',
        docFallback: 'HTTP flow, request, response, and headers classes.',
        members: {
          HTTPFlow: { kind: 'class', ref: 'HTTPFlow', docKey: 'sc.intel_cls_httpflow', docFallback: 'Represents a single intercepted HTTP flow.' },
          Request:  { kind: 'class', ref: 'Request',  docKey: 'sc.intel_cls_request',  docFallback: 'HTTP request object for the intercepted flow.' },
          Response: { kind: 'class', ref: 'Response', docKey: 'sc.intel_cls_response', docFallback: 'HTTP response object for the intercepted flow.' },
          Headers:  { kind: 'class', ref: 'Headers',  docKey: 'sc.intel_cls_headers',  docFallback: 'Case-insensitive HTTP header mapping.' }
        }
      },
      'mitmproxy.ctx': {
        docKey: 'sc.intel_mod_ctx',
        docFallback: 'Script execution context and logger.',
        members: {
          log: { kind: 'property', type: '_CtxLogger', docKey: 'sc.intel_prop_ctx_log', docFallback: 'Logger instance for emitting script console messages.' }
        }
      }
    },
    classes: {
      HTTPFlow: {
        docKey: 'sc.intel_cls_httpflow',
        docFallback: 'Represents a single intercepted HTTP flow.',
        properties: {
          id:       { type: 'str',      docKey: 'sc.intel_prop_flow_id',       docFallback: 'Unique identifier of the HTTP flow.' },
          request:  { type: 'Request',  docKey: 'sc.intel_prop_flow_request',  docFallback: 'Outgoing HTTP request.' },
          response: { type: 'Response', docKey: 'sc.intel_prop_flow_response', docFallback: 'HTTP response (None until received or mocked).' },
          metadata: { type: 'dict',     docKey: 'sc.intel_prop_flow_metadata', docFallback: 'Per-flow dictionary for sharing state between hooks.' },
          killed:   { type: 'bool',     docKey: 'sc.intel_prop_flow_killed',   docFallback: 'Whether flow.kill() has been called.' }
        },
        methods: {
          kill: { sig: 'kill() -> None', returns: 'None', docKey: 'sc.intel_fn_flow_kill', docFallback: 'Abort the HTTP flow without forwarding it.' }
        }
      },
      Request: {
        docKey: 'sc.intel_cls_request',
        docFallback: 'HTTP request object for the intercepted flow.',
        properties: {
          method:      { type: 'str',         docKey: 'sc.intel_prop_req_method',      docFallback: 'HTTP request method (e.g. GET, POST).' },
          scheme:      { type: 'str',         docKey: 'sc.intel_prop_req_scheme',      docFallback: "URL scheme ('http' or 'https')." },
          host:        { type: 'str',         docKey: 'sc.intel_prop_req_host',        docFallback: 'Target host name.' },
          port:        { type: 'int',         docKey: 'sc.intel_prop_req_port',        docFallback: 'Target TCP port.' },
          path:        { type: 'str',         docKey: 'sc.intel_prop_req_path',        docFallback: 'Request path including query string.' },
          url:         { type: 'str',         docKey: 'sc.intel_prop_req_url',         docFallback: 'Full request URL.' },
          pretty_url:  { type: 'str',         docKey: 'sc.intel_prop_req_pretty_url',  docFallback: 'Full request URL (returns request.url in this shim).' },
          pretty_host: { type: 'str',         docKey: 'sc.intel_prop_req_pretty_host', docFallback: 'Target host name (returns request.host in this shim).' },
          headers:     { type: 'Headers',     docKey: 'sc.intel_prop_req_headers',     docFallback: 'Mutable HTTP request headers.' },
          query:       { type: '_QueryProxy', docKey: 'sc.intel_prop_req_query',       docFallback: 'Mutable URL query parameters.' },
          content:     { type: 'bytes',       docKey: 'sc.intel_prop_req_content',     docFallback: 'Decoded request body bytes.' },
          raw_content: { type: 'bytes',       docKey: 'sc.intel_prop_req_raw_content', docFallback: 'Raw request body bytes.' },
          text:        { type: 'str',         docKey: 'sc.intel_prop_req_text',        docFallback: 'Request body decoded as text.' }
        },
        methods: {
          get_text: { sig: 'get_text(strict=True, default=None) -> str | None', returns: 'str',  docKey: 'sc.intel_fn_get_text', docFallback: 'Decode body bytes as UTF-8 text; returns default when empty (strict=False replaces invalid bytes).' },
          json:     { sig: 'json() -> Any',                              returns: 'dict', docKey: 'sc.intel_fn_json',     docFallback: 'Parse the body text as JSON.' },
          set_text: { sig: 'set_text(text) -> None',                     returns: 'None', docKey: 'sc.intel_fn_set_text', docFallback: 'Replace the body bytes by UTF-8 encoding text.' }
        }
      },
      Response: {
        docKey: 'sc.intel_cls_response',
        docFallback: 'HTTP response object for the intercepted flow.',
        properties: {
          status_code: { type: 'int',     docKey: 'sc.intel_prop_resp_status_code', docFallback: 'HTTP status code (e.g. 200, 404).' },
          reason:      { type: 'str',     docKey: 'sc.intel_prop_resp_reason',      docFallback: 'HTTP status reason phrase.' },
          headers:     { type: 'Headers', docKey: 'sc.intel_prop_resp_headers',     docFallback: 'Mutable HTTP response headers.' },
          content:     { type: 'bytes',   docKey: 'sc.intel_prop_resp_content',     docFallback: 'Decoded response body bytes.' },
          raw_content: { type: 'bytes',   docKey: 'sc.intel_prop_resp_raw_content', docFallback: 'Raw response body bytes.' },
          text:        { type: 'str',     docKey: 'sc.intel_prop_resp_text',        docFallback: 'Response body decoded as text.' }
        },
        methods: {
          make:     { sig: 'make(status_code=200, content=b"", headers=None) -> Response', classmethod: true, returns: 'Response', docKey: 'sc.intel_fn_resp_make', docFallback: 'Create a synthetic HTTP Response object.' },
          get_text: { sig: 'get_text(strict=True, default=None) -> str | None', returns: 'str',  docKey: 'sc.intel_fn_get_text', docFallback: 'Decode body bytes as UTF-8 text; returns default when empty (strict=False replaces invalid bytes).' },
          json:     { sig: 'json() -> Any',                              returns: 'dict', docKey: 'sc.intel_fn_json',     docFallback: 'Parse the body text as JSON.' },
          set_text: { sig: 'set_text(text) -> None',                     returns: 'None', docKey: 'sc.intel_fn_set_text', docFallback: 'Replace the body bytes by UTF-8 encoding text.' }
        }
      },
      Headers: {
        docKey: 'sc.intel_cls_headers',
        docFallback: 'Case-insensitive HTTP header mapping.',
        properties: {
          fields: { type: 'list', docKey: 'sc.intel_prop_headers_fields', docFallback: 'List of (str, str) header pairs.' }
        },
        methods: {
          get:      { sig: 'get(key, default=None) -> str | None',       returns: 'str',     docKey: 'sc.intel_fn_map_get',         docFallback: 'Return the first value for key, or default if absent.' },
          get_all:  { sig: 'get_all(key) -> list[str]',                  returns: 'list',    docKey: 'sc.intel_fn_map_get_all',     docFallback: 'Return all values matching key as a list.' },
          set_all:  { sig: 'set_all(key, values) -> None',               returns: 'None',    docKey: 'sc.intel_fn_map_set_all',     docFallback: 'Replace all entries for key with values.' },
          add:      { sig: 'add(key, value) -> None',                    returns: 'None',    docKey: 'sc.intel_fn_map_add',         docFallback: 'Append a new (key, value) entry.' },
          pop:      { sig: 'pop(key, default=None) -> str | None',       returns: 'str',     docKey: 'sc.intel_fn_map_pop',         docFallback: 'Remove key and return its first value, or default.' },
          keys:     { sig: 'keys(multi=False) -> list[str]',             returns: 'list',    docKey: 'sc.intel_fn_map_keys',        docFallback: 'Return keys (include duplicates when multi=True).' },
          values:   { sig: 'values(multi=False) -> list[str]',           returns: 'list',    docKey: 'sc.intel_fn_map_values',      docFallback: 'Return values (include duplicates when multi=True).' },
          items:    { sig: 'items(multi=False) -> list[tuple[str, str]]',returns: 'list',    docKey: 'sc.intel_fn_map_items',       docFallback: 'Return (key, value) pairs (include duplicates when multi=True).' },
          update:   { sig: 'update(other) -> None',                      returns: 'None',    docKey: 'sc.intel_fn_map_update',      docFallback: 'Merge entries from a mapping or iterable of pairs.' },
          copy:     { sig: 'copy() -> Headers',                          returns: 'Headers', docKey: 'sc.intel_fn_headers_copy',    docFallback: 'Return a shallow copy of this Headers object.' },
          to_pairs: { sig: 'to_pairs() -> list[list[str]]',              returns: 'list',    docKey: 'sc.intel_fn_headers_to_pairs',docFallback: 'Return all headers as a list of [str, str] pairs.' }
        }
      },
      _QueryProxy: {
        docKey: 'sc.intel_cls_query',
        docFallback: 'Mutable URL query parameter mapping.',
        properties: {},
        methods: {
          get:     { sig: 'get(key, default=None) -> str | None',        returns: 'str',  docKey: 'sc.intel_fn_map_get',       docFallback: 'Return the first value for key, or default if absent.' },
          get_all: { sig: 'get_all(key) -> list[str]',                   returns: 'list', docKey: 'sc.intel_fn_map_get_all',   docFallback: 'Return all values matching key as a list.' },
          set_all: { sig: 'set_all(key, values) -> None',                returns: 'None', docKey: 'sc.intel_fn_map_set_all',   docFallback: 'Replace all entries for key with values.' },
          add:     { sig: 'add(key, value) -> None',                     returns: 'None', docKey: 'sc.intel_fn_map_add',       docFallback: 'Append a new (key, value) entry.' },
          pop:     { sig: 'pop(key, default=None) -> str | None',        returns: 'str',  docKey: 'sc.intel_fn_map_pop',       docFallback: 'Remove key and return its first value, or default.' },
          clear:   { sig: 'clear() -> None',                             returns: 'None', docKey: 'sc.intel_fn_map_clear',     docFallback: 'Remove all query parameters.' },
          keys:    { sig: 'keys(multi=False) -> list[str]',              returns: 'list', docKey: 'sc.intel_fn_map_keys',      docFallback: 'Return keys (include duplicates when multi=True).' },
          values:  { sig: 'values(multi=False) -> list[str]',            returns: 'list', docKey: 'sc.intel_fn_map_values',    docFallback: 'Return values (include duplicates when multi=True).' },
          items:   { sig: 'items(multi=False) -> list[tuple[str, str]]', returns: 'list', docKey: 'sc.intel_fn_map_items',     docFallback: 'Return (key, value) pairs (include duplicates when multi=True).' },
          update:  { sig: 'update(other) -> None',                       returns: 'None', docKey: 'sc.intel_fn_map_update',    docFallback: 'Merge entries from a mapping or iterable of pairs.' },
          to_dict: { sig: 'to_dict() -> dict[str, str]',                 returns: 'dict', docKey: 'sc.intel_fn_query_to_dict', docFallback: 'Return query parameters as a plain dict.' }
        }
      },
      _CtxLogger: {
        docKey: 'sc.intel_cls_logger',
        docFallback: 'Logger writing messages to the script console.',
        properties: {},
        methods: {
          debug:   { sig: 'debug(msg, *args) -> None',   returns: 'None', docKey: 'sc.intel_fn_log_debug', docFallback: 'Emit a debug log message.' },
          info:    { sig: 'info(msg, *args) -> None',    returns: 'None', docKey: 'sc.intel_fn_log_info',  docFallback: 'Emit an info log message.' },
          warn:    { sig: 'warn(msg, *args) -> None',    returns: 'None', docKey: 'sc.intel_fn_log_warn',  docFallback: 'Emit a warning log message.' },
          warning: { sig: 'warning(msg, *args) -> None', returns: 'None', docKey: 'sc.intel_fn_log_warn',  docFallback: 'Emit a warning log message.' },
          error:   { sig: 'error(msg, *args) -> None',   returns: 'None', docKey: 'sc.intel_fn_log_error', docFallback: 'Emit an error log message.' }
        }
      }
    }
  };

  /* ----------------------------------------------------------------------
     Curated Python standard library modules (English signatures + docs)
     ---------------------------------------------------------------------- */
  var STDLIB = {
    json: {
      doc: 'JSON encoder and decoder.',
      members: {
        loads: { kind: 'func', sig: 'loads(s, *, object_hook=None, parse_float=None) -> Any', returns: 'dict', doc: 'Deserialize a JSON str or bytes instance to a Python object.' },
        dumps: { kind: 'func', sig: 'dumps(obj, *, ensure_ascii=True, indent=None, separators=None, sort_keys=False) -> str', returns: 'str', doc: 'Serialize obj to a JSON formatted str.' },
        load:  { kind: 'func', sig: 'load(fp, *, object_hook=None) -> Any', returns: 'dict', doc: 'Deserialize JSON from a file-like object.' },
        dump:  { kind: 'func', sig: 'dump(obj, fp, *, ensure_ascii=True, indent=None) -> None', returns: 'None', doc: 'Serialize obj as JSON to a file-like object.' },
        JSONDecodeError: { kind: 'class', sig: 'JSONDecodeError(msg, doc, pos)', doc: 'Exception raised when JSON decoding fails.' }
      }
    },
    re: {
      doc: 'Regular expression operations.',
      members: {
        match:    { kind: 'func', sig: 'match(pattern, string, flags=0) -> Match | None', doc: 'Match pattern at the start of string.' },
        search:   { kind: 'func', sig: 'search(pattern, string, flags=0) -> Match | None', doc: 'Scan string for the first match of pattern.' },
        fullmatch:{ kind: 'func', sig: 'fullmatch(pattern, string, flags=0) -> Match | None', doc: 'Match pattern against the entire string.' },
        findall:  { kind: 'func', sig: 'findall(pattern, string, flags=0) -> list', returns: 'list', doc: 'Return all non-overlapping matches of pattern in string.' },
        finditer: { kind: 'func', sig: 'finditer(pattern, string, flags=0) -> Iterator[Match]', doc: 'Return an iterator yielding Match objects.' },
        sub:      { kind: 'func', sig: 'sub(pattern, repl, string, count=0, flags=0) -> str', returns: 'str', doc: 'Replace occurrences of pattern in string with repl.' },
        subn:     { kind: 'func', sig: 'subn(pattern, repl, string, count=0, flags=0) -> tuple[str, int]', doc: 'Like sub(), also returning the number of substitutions.' },
        split:    { kind: 'func', sig: 'split(pattern, string, maxsplit=0, flags=0) -> list[str]', returns: 'list', doc: 'Split string by occurrences of pattern.' },
        compile:  { kind: 'func', sig: 'compile(pattern, flags=0) -> Pattern', doc: 'Compile a regular expression pattern into a Pattern object.' },
        escape:   { kind: 'func', sig: 'escape(pattern) -> str', returns: 'str', doc: 'Escape special regex characters in pattern.' },
        IGNORECASE: { kind: 'const', sig: 'IGNORECASE: RegexFlag', doc: 'Perform case-insensitive matching (alias re.I).' },
        MULTILINE:  { kind: 'const', sig: 'MULTILINE: RegexFlag', doc: 'Make ^ and $ match line boundaries (alias re.M).' },
        DOTALL:     { kind: 'const', sig: 'DOTALL: RegexFlag', doc: 'Make . match newline characters as well (alias re.S).' }
      }
    },
    hashlib: {
      doc: 'Secure hashes and message digests.',
      members: {
        md5:    { kind: 'func', sig: 'md5(data=b"") -> Hash', doc: 'Return an MD5 hash object.' },
        sha1:   { kind: 'func', sig: 'sha1(data=b"") -> Hash', doc: 'Return a SHA-1 hash object.' },
        sha256: { kind: 'func', sig: 'sha256(data=b"") -> Hash', doc: 'Return a SHA-256 hash object.' },
        sha512: { kind: 'func', sig: 'sha512(data=b"") -> Hash', doc: 'Return a SHA-512 hash object.' },
        new:    { kind: 'func', sig: 'new(name, data=b"") -> Hash', doc: 'Return a new hash object by algorithm name.' },
        pbkdf2_hmac: { kind: 'func', sig: 'pbkdf2_hmac(hash_name, password, salt, iterations, dklen=None) -> bytes', returns: 'bytes', doc: 'Derive a key using PBKDF2-HMAC.' }
      }
    },
    hmac: {
      doc: 'Keyed-hashing for message authentication.',
      members: {
        new:            { kind: 'func', sig: 'new(key, msg=None, digestmod="") -> HMAC', doc: 'Return a new HMAC object.' },
        digest:         { kind: 'func', sig: 'digest(key, msg, digest) -> bytes', returns: 'bytes', doc: 'Compute digest for given key and message.' },
        compare_digest: { kind: 'func', sig: 'compare_digest(a, b) -> bool', doc: 'Constant-time equality comparison for digests.' }
      }
    },
    base64: {
      doc: 'Base16, Base32, Base64 data encodings.',
      members: {
        b64encode:         { kind: 'func', sig: 'b64encode(s, altchars=None) -> bytes', returns: 'bytes', doc: 'Encode bytes-like object s using standard Base64.' },
        b64decode:         { kind: 'func', sig: 'b64decode(s, altchars=None, validate=False) -> bytes', returns: 'bytes', doc: 'Decode a Base64-encoded bytes-like object or ASCII string.' },
        urlsafe_b64encode: { kind: 'func', sig: 'urlsafe_b64encode(s) -> bytes', returns: 'bytes', doc: 'Encode bytes using URL-safe Base64 alphabet.' },
        urlsafe_b64decode: { kind: 'func', sig: 'urlsafe_b64decode(s) -> bytes', returns: 'bytes', doc: 'Decode URL-safe Base64 data.' },
        b16encode:         { kind: 'func', sig: 'b16encode(s) -> bytes', returns: 'bytes', doc: 'Encode bytes using Base16 (hex).' },
        b16decode:         { kind: 'func', sig: 'b16decode(s, casefold=False) -> bytes', returns: 'bytes', doc: 'Decode Base16 (hex) encoded bytes.' }
      }
    },
    time: {
      doc: 'Time access and conversions.',
      members: {
        time:      { kind: 'func', sig: 'time() -> float', doc: 'Return current time in seconds since the Unix epoch.' },
        time_ns:   { kind: 'func', sig: 'time_ns() -> int', doc: 'Return current time in nanoseconds since the Unix epoch.' },
        monotonic: { kind: 'func', sig: 'monotonic() -> float', doc: 'Return monotonic clock time in seconds.' },
        sleep:     { kind: 'func', sig: 'sleep(secs) -> None', doc: 'Suspend execution for secs seconds.' },
        strftime:  { kind: 'func', sig: 'strftime(format, t=None) -> str', returns: 'str', doc: 'Format a time tuple according to format.' },
        strptime:  { kind: 'func', sig: 'strptime(string, format="%a %b %d %H:%M:%S %Y") -> struct_time', doc: 'Parse a time string according to format.' },
        gmtime:    { kind: 'func', sig: 'gmtime(secs=None) -> struct_time', doc: 'Convert seconds since epoch to UTC struct_time.' },
        localtime: { kind: 'func', sig: 'localtime(secs=None) -> struct_time', doc: 'Convert seconds since epoch to local struct_time.' },
        mktime:    { kind: 'func', sig: 'mktime(t) -> float', doc: 'Convert a local struct_time to seconds since epoch.' }
      }
    },
    datetime: {
      doc: 'Basic date and time types.',
      members: {
        datetime:  { kind: 'class', sig: 'datetime(year, month, day, hour=0, minute=0, second=0, microsecond=0, tzinfo=None)', doc: 'Combination of a date and a time.' },
        date:      { kind: 'class', sig: 'date(year, month, day)', doc: 'Idealized naive date.' },
        time:      { kind: 'class', sig: 'time(hour=0, minute=0, second=0, microsecond=0, tzinfo=None)', doc: 'Idealized time independent of any particular day.' },
        timedelta: { kind: 'class', sig: 'timedelta(days=0, seconds=0, microseconds=0, milliseconds=0, minutes=0, hours=0, weeks=0)', doc: 'Difference between two date or datetime instances.' },
        timezone:  { kind: 'class', sig: 'timezone(offset, name=None)', doc: 'Fixed offset from UTC.' }
      }
    },
    uuid: {
      doc: 'UUID objects (universally unique identifiers).',
      members: {
        uuid4: { kind: 'func', sig: 'uuid4() -> UUID', doc: 'Generate a random UUID (version 4).' },
        uuid1: { kind: 'func', sig: 'uuid1(node=None, clock_seq=None) -> UUID', doc: 'Generate a UUID from host ID and current time.' },
        uuid5: { kind: 'func', sig: 'uuid5(namespace, name) -> UUID', doc: 'Generate a UUID using SHA-1 hash of namespace and name.' },
        UUID:  { kind: 'class', sig: 'UUID(hex=None, bytes=None, int=None)', doc: 'Immutable UUID object.' }
      }
    },
    urllib: {
      doc: 'URL handling modules.',
      members: {
        parse: { kind: 'module', ref: 'urllib.parse', doc: 'Parse URLs into components and encode/decode query strings.' }
      }
    },
    'urllib.parse': {
      doc: 'Parse URLs into components and encode/decode query strings.',
      members: {
        urlparse:     { kind: 'func', sig: 'urlparse(urlstring, scheme="", allow_fragments=True) -> ParseResult', doc: 'Parse a URL into 6 components.' },
        urlunparse:   { kind: 'func', sig: 'urlunparse(components) -> str', returns: 'str', doc: 'Construct a URL string from parsed components.' },
        urlsplit:     { kind: 'func', sig: 'urlsplit(urlstring, scheme="", allow_fragments=True) -> SplitResult', doc: 'Parse a URL into 5 components (without params).' },
        urlunsplit:   { kind: 'func', sig: 'urlunsplit(components) -> str', returns: 'str', doc: 'Combine components returned by urlsplit() into a URL.' },
        parse_qs:     { kind: 'func', sig: 'parse_qs(qs, keep_blank_values=False) -> dict[str, list[str]]', returns: 'dict', doc: 'Parse a query string into a dict mapping names to lists.' },
        parse_qsl:    { kind: 'func', sig: 'parse_qsl(qs, keep_blank_values=False) -> list[tuple[str, str]]', returns: 'list', doc: 'Parse a query string into a list of (name, value) pairs.' },
        urlencode:    { kind: 'func', sig: 'urlencode(query, doseq=False) -> str', returns: 'str', doc: 'Encode a mapping or sequence of pairs as a query string.' },
        quote:        { kind: 'func', sig: 'quote(string, safe="/") -> str', returns: 'str', doc: 'Percent-encode special characters in string.' },
        quote_plus:   { kind: 'func', sig: 'quote_plus(string, safe="") -> str', returns: 'str', doc: 'Like quote(), also replacing spaces with plus signs.' },
        unquote:      { kind: 'func', sig: 'unquote(string) -> str', returns: 'str', doc: 'Decode percent-encoded sequences in string.' },
        unquote_plus: { kind: 'func', sig: 'unquote_plus(string) -> str', returns: 'str', doc: 'Like unquote(), also replacing plus signs with spaces.' },
        urljoin:      { kind: 'func', sig: 'urljoin(base, url, allow_fragments=True) -> str', returns: 'str', doc: 'Join a base URL and a relative URL.' }
      }
    },
    os: {
      doc: 'Miscellaneous operating system interfaces.',
      members: {
        environ: { kind: 'prop', type: 'dict', sig: 'environ: Mapping[str, str]', doc: 'Mapping representing the string environment.' },
        getenv:  { kind: 'func', sig: 'getenv(key, default=None) -> str | None', returns: 'str', doc: 'Return the value of an environment variable if it exists.' },
        path:    { kind: 'module', ref: 'os.path', doc: 'Common pathname manipulations.' },
        getcwd:  { kind: 'func', sig: 'getcwd() -> str', returns: 'str', doc: 'Return the current working directory.' },
        listdir: { kind: 'func', sig: 'listdir(path=".") -> list[str]', returns: 'list', doc: 'Return a list of entry names in directory path.' },
        urandom: { kind: 'func', sig: 'urandom(size) -> bytes', returns: 'bytes', doc: 'Return size random bytes suitable for cryptographic use.' }
      }
    },
    'os.path': {
      doc: 'Common pathname manipulations.',
      members: {
        join:     { kind: 'func', sig: 'join(a, *p) -> str', returns: 'str', doc: 'Join one or more path components intelligently.' },
        dirname:  { kind: 'func', sig: 'dirname(p) -> str', returns: 'str', doc: 'Return the directory name of pathname p.' },
        basename: { kind: 'func', sig: 'basename(p) -> str', returns: 'str', doc: 'Return the final component of pathname p.' },
        splitext: { kind: 'func', sig: 'splitext(p) -> tuple[str, str]', doc: 'Split pathname p into (root, ext).' },
        exists:   { kind: 'func', sig: 'exists(path) -> bool', doc: 'Return True if path refers to an existing path.' }
      }
    },
    math: {
      doc: 'Mathematical functions.',
      members: {
        ceil:  { kind: 'func', sig: 'ceil(x) -> int', doc: 'Return the ceiling of x as an integer.' },
        floor: { kind: 'func', sig: 'floor(x) -> int', doc: 'Return the floor of x as an integer.' },
        trunc: { kind: 'func', sig: 'trunc(x) -> int', doc: 'Truncate x toward zero to an integer.' },
        fabs:  { kind: 'func', sig: 'fabs(x) -> float', doc: 'Return the absolute value of float x.' },
        sqrt:  { kind: 'func', sig: 'sqrt(x) -> float', doc: 'Return the square root of x.' },
        pow:   { kind: 'func', sig: 'pow(x, y) -> float', doc: 'Return x raised to the power y.' },
        exp:   { kind: 'func', sig: 'exp(x) -> float', doc: 'Return e raised to the power x.' },
        log:   { kind: 'func', sig: 'log(x, base=e) -> float', doc: 'Return the logarithm of x to the given base.' },
        log10: { kind: 'func', sig: 'log10(x) -> float', doc: 'Return the base-10 logarithm of x.' },
        sin:   { kind: 'func', sig: 'sin(x) -> float', doc: 'Return the sine of x radians.' },
        cos:   { kind: 'func', sig: 'cos(x) -> float', doc: 'Return the cosine of x radians.' },
        tan:   { kind: 'func', sig: 'tan(x) -> float', doc: 'Return the tangent of x radians.' },
        isnan: { kind: 'func', sig: 'isnan(x) -> bool', doc: 'Return True if x is a NaN.' },
        isinf: { kind: 'func', sig: 'isinf(x) -> bool', doc: 'Return True if x is infinite.' },
        pi:    { kind: 'const', sig: 'pi: float = 3.141592653589793', doc: 'Mathematical constant pi.' },
        e:     { kind: 'const', sig: 'e: float = 2.718281828459045', doc: "Euler's number e." }
      }
    },
    copy: {
      doc: 'Shallow and deep copy operations.',
      members: {
        copy:     { kind: 'func', sig: 'copy(x) -> Any', doc: 'Return a shallow copy of x.' },
        deepcopy: { kind: 'func', sig: 'deepcopy(x, memo=None) -> Any', doc: 'Return a deep copy of x.' }
      }
    },
    random: {
      doc: 'Generate pseudo-random numbers.',
      members: {
        random:    { kind: 'func', sig: 'random() -> float', doc: 'Return a random float in [0.0, 1.0).' },
        randint:   { kind: 'func', sig: 'randint(a, b) -> int', doc: 'Return a random integer N such that a <= N <= b.' },
        randrange: { kind: 'func', sig: 'randrange(start, stop=None, step=1) -> int', doc: 'Return a randomly selected element from range.' },
        uniform:   { kind: 'func', sig: 'uniform(a, b) -> float', doc: 'Return a random float N between a and b.' },
        choice:    { kind: 'func', sig: 'choice(seq) -> Any', doc: 'Return a random element from a non-empty sequence.' },
        choices:   { kind: 'func', sig: 'choices(population, weights=None, k=1) -> list', returns: 'list', doc: 'Return a k-sized list of elements chosen with replacement.' },
        sample:    { kind: 'func', sig: 'sample(population, k) -> list', returns: 'list', doc: 'Return a k-length list of unique elements.' },
        shuffle:   { kind: 'func', sig: 'shuffle(x) -> None', doc: 'Shuffle sequence x in place.' }
      }
    },
    collections: {
      doc: 'Specialized container datatypes.',
      members: {
        defaultdict: { kind: 'class', sig: 'defaultdict(default_factory=None)', returns: 'dict', doc: 'Dict subclass that calls a factory for missing keys.' },
        Counter:     { kind: 'class', sig: 'Counter(iterable=None, **kwds)', returns: 'dict', doc: 'Dict subclass for counting hashable objects.' },
        OrderedDict: { kind: 'class', sig: 'OrderedDict(*args, **kwds)', returns: 'dict', doc: 'Dict subclass remembering insertion order.' },
        deque:       { kind: 'class', sig: 'deque(iterable=(), maxlen=None)', doc: 'Double-ended queue with fast appends/pops on both ends.' },
        namedtuple:  { kind: 'func',  sig: 'namedtuple(typename, field_names)', doc: 'Create a tuple subclass with named fields.' }
      }
    },
    typing: {
      doc: 'Support for type hints.',
      members: {
        Any:      { kind: 'type', sig: 'Any', doc: 'Special type indicating an unconstrained type.' },
        Optional: { kind: 'type', sig: 'Optional[T]', doc: 'Equivalent to Union[T, None].' },
        Union:    { kind: 'type', sig: 'Union[X, Y]', doc: 'Union type representing either X or Y.' },
        List:     { kind: 'type', sig: 'List[T]', doc: 'Generic list type alias.' },
        Dict:     { kind: 'type', sig: 'Dict[K, V]', doc: 'Generic dict type alias.' },
        Tuple:    { kind: 'type', sig: 'Tuple[T, ...]', doc: 'Generic tuple type alias.' },
        Set:      { kind: 'type', sig: 'Set[T]', doc: 'Generic set type alias.' },
        Sequence: { kind: 'type', sig: 'Sequence[T]', doc: 'Generic immutable sequence type.' },
        Mapping:  { kind: 'type', sig: 'Mapping[K, V]', doc: 'Generic read-only mapping type.' },
        Callable: { kind: 'type', sig: 'Callable[[Args], Return]', doc: 'Generic callable type.' },
        Iterable: { kind: 'type', sig: 'Iterable[T]', doc: 'Generic iterable type.' },
        Iterator: { kind: 'type', sig: 'Iterator[T]', doc: 'Generic iterator type.' }
      }
    }
  };

  /* ----------------------------------------------------------------------
     Builtin type methods (str, dict, list, bytes, set)
     ---------------------------------------------------------------------- */
  var BUILTIN_TYPES = {
    str: {
      lower:        { sig: 'lower() -> str', returns: 'str', doc: 'Return a copy converted to lowercase.' },
      upper:        { sig: 'upper() -> str', returns: 'str', doc: 'Return a copy converted to uppercase.' },
      title:        { sig: 'title() -> str', returns: 'str', doc: 'Return a titlecased version of the string.' },
      capitalize:   { sig: 'capitalize() -> str', returns: 'str', doc: 'Capitalize the first character and lowercase the rest.' },
      strip:        { sig: 'strip(chars=None) -> str', returns: 'str', doc: 'Remove leading and trailing characters.' },
      lstrip:       { sig: 'lstrip(chars=None) -> str', returns: 'str', doc: 'Remove leading characters.' },
      rstrip:       { sig: 'rstrip(chars=None) -> str', returns: 'str', doc: 'Remove trailing characters.' },
      startswith:   { sig: 'startswith(prefix, start=0, end=None) -> bool', doc: 'Return True if the string starts with prefix.' },
      endswith:     { sig: 'endswith(suffix, start=0, end=None) -> bool', doc: 'Return True if the string ends with suffix.' },
      find:         { sig: 'find(sub, start=0, end=None) -> int', doc: 'Return lowest index of sub, or -1 if not found.' },
      rfind:        { sig: 'rfind(sub, start=0, end=None) -> int', doc: 'Return highest index of sub, or -1 if not found.' },
      index:        { sig: 'index(sub, start=0, end=None) -> int', doc: 'Like find(), but raises ValueError if not found.' },
      replace:      { sig: 'replace(old, new, count=-1) -> str', returns: 'str', doc: 'Return copy with occurrences of old replaced by new.' },
      split:        { sig: 'split(sep=None, maxsplit=-1) -> list[str]', returns: 'list', doc: 'Return a list of substrings split by sep.' },
      rsplit:       { sig: 'rsplit(sep=None, maxsplit=-1) -> list[str]', returns: 'list', doc: 'Split from the right using sep.' },
      splitlines:   { sig: 'splitlines(keepends=False) -> list[str]', returns: 'list', doc: 'Split the string at line boundaries.' },
      join:         { sig: 'join(iterable) -> str', returns: 'str', doc: 'Concatenate iterable strings using this string as separator.' },
      encode:       { sig: 'encode(encoding="utf-8", errors="strict") -> bytes', returns: 'bytes', doc: 'Encode the string into bytes.' },
      format:       { sig: 'format(*args, **kwargs) -> str', returns: 'str', doc: 'Format string using positional and keyword arguments.' },
      isdigit:      { sig: 'isdigit() -> bool', doc: 'Return True if all characters are digits.' },
      isalpha:      { sig: 'isalpha() -> bool', doc: 'Return True if all characters are alphabetic.' },
      isalnum:      { sig: 'isalnum() -> bool', doc: 'Return True if all characters are alphanumeric.' },
      isspace:      { sig: 'isspace() -> bool', doc: 'Return True if all characters are whitespace.' },
      count:        { sig: 'count(sub, start=0, end=None) -> int', doc: 'Count non-overlapping occurrences of sub.' },
      removeprefix: { sig: 'removeprefix(prefix) -> str', returns: 'str', doc: 'Remove the given prefix if present.' },
      removesuffix: { sig: 'removesuffix(suffix) -> str', returns: 'str', doc: 'Remove the given suffix if present.' },
      zfill:        { sig: 'zfill(width) -> str', returns: 'str', doc: 'Pad string on the left with zeros to fill width.' }
    },
    dict: {
      get:        { sig: 'get(key, default=None) -> Any', doc: 'Return the value for key if present, else default.' },
      keys:       { sig: 'keys() -> dict_keys', doc: 'Return a view of the dictionary keys.' },
      values:     { sig: 'values() -> dict_values', doc: 'Return a view of the dictionary values.' },
      items:      { sig: 'items() -> dict_items', doc: 'Return a view of (key, value) pairs.' },
      pop:        { sig: 'pop(key, default=...) -> Any', doc: 'Remove key and return its value, or default.' },
      popitem:    { sig: 'popitem() -> tuple[Any, Any]', doc: 'Remove and return the last inserted (key, value) pair.' },
      update:     { sig: 'update(other=(), **kwargs) -> None', doc: 'Update dict with key/value pairs from other.' },
      setdefault: { sig: 'setdefault(key, default=None) -> Any', doc: 'Insert key with default if absent and return its value.' },
      clear:      { sig: 'clear() -> None', doc: 'Remove all items from the dictionary.' },
      copy:       { sig: 'copy() -> dict', returns: 'dict', doc: 'Return a shallow copy of the dictionary.' },
      fromkeys:   { sig: 'fromkeys(iterable, value=None) -> dict', returns: 'dict', doc: 'Create a new dict with keys from iterable.' }
    },
    list: {
      append:  { sig: 'append(object) -> None', doc: 'Append object to the end of the list.' },
      extend:  { sig: 'extend(iterable) -> None', doc: 'Extend list by appending elements from iterable.' },
      insert:  { sig: 'insert(index, object) -> None', doc: 'Insert object before index.' },
      pop:     { sig: 'pop(index=-1) -> Any', doc: 'Remove and return item at index.' },
      remove:  { sig: 'remove(value) -> None', doc: 'Remove first occurrence of value.' },
      clear:   { sig: 'clear() -> None', doc: 'Remove all items from the list.' },
      index:   { sig: 'index(value, start=0, stop=...) -> int', doc: 'Return first index of value.' },
      count:   { sig: 'count(value) -> int', doc: 'Return number of occurrences of value.' },
      sort:    { sig: 'sort(*, key=None, reverse=False) -> None', doc: 'Sort the list in place.' },
      reverse: { sig: 'reverse() -> None', doc: 'Reverse the elements of the list in place.' },
      copy:    { sig: 'copy() -> list', returns: 'list', doc: 'Return a shallow copy of the list.' }
    },
    bytes: {
      decode:     { sig: 'decode(encoding="utf-8", errors="strict") -> str', returns: 'str', doc: 'Decode bytes to a string.' },
      hex:        { sig: 'hex(sep=None) -> str', returns: 'str', doc: 'Return hexadecimal representation of the bytes.' },
      strip:      { sig: 'strip(chars=None) -> bytes', returns: 'bytes', doc: 'Remove leading and trailing bytes.' },
      lstrip:     { sig: 'lstrip(chars=None) -> bytes', returns: 'bytes', doc: 'Remove leading bytes.' },
      rstrip:     { sig: 'rstrip(chars=None) -> bytes', returns: 'bytes', doc: 'Remove trailing bytes.' },
      startswith: { sig: 'startswith(prefix, start=0, end=None) -> bool', doc: 'Return True if bytes start with prefix.' },
      endswith:   { sig: 'endswith(suffix, start=0, end=None) -> bool', doc: 'Return True if bytes end with suffix.' },
      find:       { sig: 'find(sub, start=0, end=None) -> int', doc: 'Return lowest index of sub, or -1.' },
      replace:    { sig: 'replace(old, new, count=-1) -> bytes', returns: 'bytes', doc: 'Return copy with occurrences of old replaced by new.' },
      split:      { sig: 'split(sep=None, maxsplit=-1) -> list[bytes]', returns: 'list', doc: 'Split bytes by separator.' },
      join:       { sig: 'join(iterable) -> bytes', returns: 'bytes', doc: 'Concatenate iterable of bytes objects.' },
      lower:      { sig: 'lower() -> bytes', returns: 'bytes', doc: 'Return copy with ASCII letters lowercased.' },
      upper:      { sig: 'upper() -> bytes', returns: 'bytes', doc: 'Return copy with ASCII letters uppercased.' },
      count:      { sig: 'count(sub, start=0, end=None) -> int', doc: 'Count non-overlapping occurrences of sub.' }
    },
    set: {
      add:                  { sig: 'add(elem) -> None', doc: 'Add element elem to the set.' },
      remove:               { sig: 'remove(elem) -> None', doc: 'Remove elem; raises KeyError if absent.' },
      discard:              { sig: 'discard(elem) -> None', doc: 'Remove elem if present.' },
      pop:                  { sig: 'pop() -> Any', doc: 'Remove and return an arbitrary set element.' },
      clear:                { sig: 'clear() -> None', doc: 'Remove all elements from the set.' },
      copy:                 { sig: 'copy() -> set', returns: 'set', doc: 'Return a shallow copy of the set.' },
      update:               { sig: 'update(*others) -> None', doc: 'Update set adding elements from others.' },
      union:                { sig: 'union(*others) -> set', returns: 'set', doc: 'Return a new set with elements from all sets.' },
      intersection:         { sig: 'intersection(*others) -> set', returns: 'set', doc: 'Return a new set with common elements.' },
      difference:           { sig: 'difference(*others) -> set', returns: 'set', doc: 'Return elements in this set not in others.' },
      symmetric_difference: { sig: 'symmetric_difference(other) -> set', returns: 'set', doc: 'Return elements in either set, not both.' },
      issubset:             { sig: 'issubset(other) -> bool', doc: 'Return True if every element is in other.' },
      issuperset:           { sig: 'issuperset(other) -> bool', doc: 'Return True if set contains all elements of other.' }
    }
  };

  /* ----------------------------------------------------------------------
     Python builtins & keywords
     ---------------------------------------------------------------------- */
  var BUILTINS = {
    len:        { sig: 'len(obj) -> int', doc: 'Return the number of items in a container.' },
    str:        { sig: 'str(object="") -> str', returns: 'str', doc: 'Return a string representation of object.' },
    int:        { sig: 'int(x=0, base=10) -> int', doc: 'Convert a number or string to an integer.' },
    float:      { sig: 'float(x=0.0) -> float', doc: 'Convert a string or number to a floating point number.' },
    bool:       { sig: 'bool(x=False) -> bool', doc: 'Return True or False using standard truth testing.' },
    bytes:      { sig: 'bytes(source=b"", encoding=None) -> bytes', returns: 'bytes', doc: 'Return an immutable sequence of bytes.' },
    bytearray:  { sig: 'bytearray(source=b"") -> bytearray', returns: 'bytes', doc: 'Return a mutable sequence of bytes.' },
    list:       { sig: 'list(iterable=()) -> list', returns: 'list', doc: 'Return a new list containing items from iterable.' },
    dict:       { sig: 'dict(**kwargs) -> dict', returns: 'dict', doc: 'Return a new dictionary.' },
    set:        { sig: 'set(iterable=()) -> set', returns: 'set', doc: 'Return a new set object.' },
    tuple:      { sig: 'tuple(iterable=()) -> tuple', returns: 'list', doc: 'Return an immutable sequence tuple.' },
    print:      { sig: 'print(*values, sep=" ", end="\\n") -> None', doc: 'Print values to stdout (captured in script logs).' },
    range:      { sig: 'range(start, stop=None, step=1) -> range', doc: 'Return an immutable sequence of integers.' },
    enumerate:  { sig: 'enumerate(iterable, start=0)', doc: 'Yield (index, item) pairs from iterable.' },
    zip:        { sig: 'zip(*iterables, strict=False)', doc: 'Iterate over several iterables in parallel.' },
    map:        { sig: 'map(function, *iterables)', doc: 'Apply function to every item of iterable(s).' },
    filter:     { sig: 'filter(function, iterable)', doc: 'Yield items for which function returns true.' },
    sorted:     { sig: 'sorted(iterable, *, key=None, reverse=False) -> list', returns: 'list', doc: 'Return a new sorted list from iterable.' },
    reversed:   { sig: 'reversed(seq)', doc: 'Return a reverse iterator over seq.' },
    sum:        { sig: 'sum(iterable, start=0)', doc: 'Return the sum of iterable items.' },
    min:        { sig: 'min(*args, key=None, default=...)', doc: 'Return the smallest item.' },
    max:        { sig: 'max(*args, key=None, default=...)', doc: 'Return the largest item.' },
    abs:        { sig: 'abs(x)', doc: 'Return the absolute value of a number.' },
    round:      { sig: 'round(number, ndigits=None)', doc: 'Round number to ndigits precision.' },
    any:        { sig: 'any(iterable) -> bool', doc: 'Return True if any element of iterable is true.' },
    all:        { sig: 'all(iterable) -> bool', doc: 'Return True if all elements of iterable are true.' },
    isinstance: { sig: 'isinstance(object, classinfo) -> bool', doc: 'Return True if object is an instance of classinfo.' },
    issubclass: { sig: 'issubclass(class, classinfo) -> bool', doc: 'Return True if class is a subclass of classinfo.' },
    hasattr:    { sig: 'hasattr(object, name) -> bool', doc: 'Return True if object has the named attribute.' },
    getattr:    { sig: 'getattr(object, name, default=...) -> Any', doc: 'Return the value of the named attribute of object.' },
    setattr:    { sig: 'setattr(object, name, value) -> None', doc: 'Set the named attribute on object.' },
    type:       { sig: 'type(object) -> type', doc: 'Return the type of object.' },
    repr:       { sig: 'repr(object) -> str', returns: 'str', doc: 'Return canonical string representation of object.' },
    ord:        { sig: 'ord(c) -> int', doc: 'Return the Unicode code point for a one-character string.' },
    chr:        { sig: 'chr(i) -> str', returns: 'str', doc: 'Return the string representing a Unicode code point.' },
    hex:        { sig: 'hex(x) -> str', returns: 'str', doc: 'Convert an integer to a lowercase hexadecimal string.' },
    id:         { sig: 'id(object) -> int', doc: 'Return the identity integer of object.' },
    hash:       { sig: 'hash(object) -> int', doc: 'Return the hash value of object.' },
    dir:        { sig: 'dir(object=None) -> list[str]', returns: 'list', doc: 'Return list of names in scope or attributes of object.' },
    open:       { sig: 'open(file, mode="r", encoding=None)', doc: 'Open file and return a file object.' },
    Exception:      { sig: 'Exception(*args)', doc: 'Base class for all non-exit exceptions.' },
    ValueError:     { sig: 'ValueError(*args)', doc: 'Raised when an argument has the right type but an inappropriate value.' },
    TypeError:      { sig: 'TypeError(*args)', doc: 'Raised when an operation is applied to an inappropriate type.' },
    KeyError:       { sig: 'KeyError(*args)', doc: 'Raised when a mapping key is not found.' },
    IndexError:     { sig: 'IndexError(*args)', doc: 'Raised when a sequence subscript is out of range.' },
    AttributeError: { sig: 'AttributeError(*args)', doc: 'Raised when an attribute reference or assignment fails.' },
    RuntimeError:   { sig: 'RuntimeError(*args)', doc: 'Raised when an error does not fall into other categories.' }
  };

  var KEYWORDS = [
    'and', 'as', 'assert', 'async', 'await', 'break', 'case', 'class', 'continue',
    'def', 'del', 'elif', 'else', 'except', 'False', 'finally', 'for', 'from',
    'global', 'if', 'import', 'in', 'is', 'lambda', 'match', 'None', 'nonlocal',
    'not', 'or', 'pass', 'raise', 'return', 'self', 'True', 'try', 'while',
    'with', 'yield'
  ];

  var SNIPPETS = [
    {
      label: 'defreq',
      detailKey: 'sc.intel_snip_defreq',
      detailFallback: 'request(flow) hook',
      template: 'def request(flow: http.HTTPFlow) -> None:\n    ${1:pass}'
    },
    {
      label: 'defresp',
      detailKey: 'sc.intel_snip_defresp',
      detailFallback: 'response(flow) hook',
      template: 'def response(flow: http.HTTPFlow) -> None:\n    if flow.response is not None:\n        ${1:pass}'
    },
    {
      label: 'mockjson',
      detailKey: 'sc.intel_snip_mockjson',
      detailFallback: 'Mock JSON response',
      template: 'flow.response = http.Response.make(\n    ${1:200},\n    json.dumps(${2:{"ok": True}}),\n    {"Content-Type": "application/json"},\n)'
    },
    {
      label: 'patchjson',
      detailKey: 'sc.intel_snip_patchjson',
      detailFallback: 'Modify JSON response body',
      template: 'if flow.response is not None:\n    data = flow.response.json()\n    ${1:data["patched"] = True}\n    flow.response.set_text(json.dumps(data, ensure_ascii=False))'
    },
    {
      label: 'addon',
      detailKey: 'sc.intel_snip_addon',
      detailFallback: 'mitmproxy addon class',
      template: 'class ${1:QingAddon}:\n    def request(self, flow: http.HTTPFlow) -> None:\n        ${2:pass}\n\n    def response(self, flow: http.HTTPFlow) -> None:\n        ${3:pass}\n\n\naddons = [${1:QingAddon}()]'
    }
  ];

  /* ----------------------------------------------------------------------
     Lightweight local symbol & type tracker
     ---------------------------------------------------------------------- */
  var _lastDocText = null;
  var _lastAnalysis = null;

  function normTypeName(raw){
    if(!raw) return '';
    var s = String(raw).trim().replace(/^["']|["']$/g, '');
    s = s.replace(/\[.*\]$/, '');
    if(s.indexOf('http.') === 0) s = s.slice(5);
    if(s.indexOf('mitmproxy.http.') === 0) s = s.slice(15);
    if(s === 'HTTPFlow' || s === 'Request' || s === 'Response' || s === 'Headers' || s === '_QueryProxy' || s === '_CtxLogger') return s;
    if(s === 'Query') return '_QueryProxy';
    if(s === 'str' || s === 'dict' || s === 'list' || s === 'bytes' || s === 'set') return s;
    if(s === 'Dict' || s === 'Mapping') return 'dict';
    if(s === 'List' || s === 'Sequence') return 'list';
    if(s === 'Set') return 'set';
    if(s === 'bytes' || s === 'bytearray') return 'bytes';
    return '';
  }

  function resolveModuleDef(modName){
    if(!modName) return null;
    if(SCHEMA.modules[modName]) return { isShim: true, name: modName, def: SCHEMA.modules[modName] };
    if(STDLIB[modName]) return { isShim: false, name: modName, def: STDLIB[modName] };
    return null;
  }

  function resolveMemberOfType(typeName, member){
    if(!typeName || !member) return null;
    var cls = SCHEMA.classes[typeName];
    if(cls){
      if(cls.properties && cls.properties[member]){
        var p = cls.properties[member];
        return { kind: 'property', name: member, type: p.type, sig: member + ': ' + p.type, docKey: p.docKey, docFallback: p.docFallback };
      }
      if(cls.methods && cls.methods[member]){
        var m = cls.methods[member];
        return { kind: m.classmethod ? 'classmethod' : 'method', name: member, returns: m.returns, sig: m.sig, docKey: m.docKey, docFallback: m.docFallback };
      }
    }
    var bt = BUILTIN_TYPES[typeName];
    if(bt && bt[member]){
      var bm = bt[member];
      return { kind: 'method', name: member, returns: bm.returns, sig: bm.sig, doc: bm.doc };
    }
    return null;
  }

  function resolveMemberOfModule(modName, member){
    var md = resolveModuleDef(modName);
    if(!md || !md.def.members || !md.def.members[member]) return null;
    var ent = md.def.members[member];
    return Object.assign({ name: member, module: modName }, ent);
  }

  function listMembersOfType(typeName){
    var out = [];
    var cls = SCHEMA.classes[typeName];
    if(cls){
      if(cls.properties){
        Object.keys(cls.properties).forEach(function(k){
          var p = cls.properties[k];
          out.push({ label: k, type: 'property', detail: p.type, info: docOf(p), boost: 12 });
        });
      }
      if(cls.methods){
        Object.keys(cls.methods).forEach(function(k){
          var m = cls.methods[k];
          out.push({ label: k, type: 'method', detail: m.sig, info: docOf(m), apply: k + '(', boost: 10 });
        });
      }
      return out;
    }
    var bt = BUILTIN_TYPES[typeName];
    if(bt){
      Object.keys(bt).forEach(function(k){
        var bm = bt[k];
        out.push({ label: k, type: 'method', detail: bm.sig, info: bm.doc, apply: k + '(', boost: 8 });
      });
    }
    return out;
  }

  function listMembersOfModule(modName){
    var md = resolveModuleDef(modName);
    if(!md || !md.def.members) return [];
    var out = [];
    Object.keys(md.def.members).forEach(function(k){
      var ent = md.def.members[k];
      var cmType = ent.kind === 'class' ? 'class'
        : ent.kind === 'module' ? 'namespace'
        : ent.kind === 'func' ? 'function'
        : ent.kind === 'const' ? 'constant'
        : ent.kind === 'type' ? 'type' : 'property';
      out.push({
        label: k,
        type: cmType,
        detail: ent.sig || ent.ref || ent.type || '',
        info: docOf(ent),
        apply: ent.kind === 'func' ? (k + '(') : undefined,
        boost: md.isShim ? 15 : 11
      });
    });
    return out;
  }

  function inferExprType(expr, symMap, depth){
    if(!expr || (depth || 0) > 6) return '';
    var e = expr.trim();
    if(!e) return '';
    if(/^f?b["']/.test(e) || /^b["']/.test(e)) return 'bytes';
    if(/^(?:f|r|u|fr|rf)?["']/.test(e)) return 'str';
    if(e[0] === '{') return 'dict';
    if(e[0] === '[') return 'list';
    if(/^set\s*\(/.test(e)) return 'set';
    if(/^dict\s*\(/.test(e)) return 'dict';
    if(/^list\s*\(/.test(e)) return 'list';
    if(/^str\s*\(/.test(e)) return 'str';
    if(/^bytes\s*\(/.test(e)) return 'bytes';
    if(/^bytearray\s*\(/.test(e)) return 'bytes';

    // Handle calls like foo.bar.baz(...)
    var callMatch = e.match(/^([A-Za-z_][A-Za-z0-9_.]*)\s*\(/);
    if(callMatch){
      var resolved = resolveChain(callMatch[1], symMap);
      if(resolved){
        if(resolved.returns) return resolved.returns;
        if(resolved.kind === 'class' && resolved.ref) return resolved.ref;
        if(resolved.type) return resolved.type;
      }
      if(callMatch[1] === 'json.loads' || callMatch[1] === 'json.load') return 'dict';
      if(callMatch[1] === 'json.dumps') return 'str';
      return '';
    }

    // Handle plain dotted chain
    if(/^[A-Za-z_][A-Za-z0-9_.]*$/.test(e)){
      var r = resolveChain(e, symMap);
      if(r){
        if(r.type) return r.type;
        if(r.kind === 'class' && r.ref) return r.ref;
      }
    }
    return '';
  }

  function resolveChain(chainStr, symMap){
    var parts = String(chainStr || '').split('.').filter(Boolean);
    if(!parts.length) return null;
    var root = parts[0];
    var sym = symMap[root];
    if(!sym){
      if(BUILTINS[root]){
        var bi = BUILTINS[root];
        if(parts.length === 1) return { kind: 'func', name: root, sig: bi.sig, returns: bi.returns, doc: bi.doc };
        return null;
      }
      return null;
    }

    var cur = sym;
    for(var i = 1; i < parts.length; i++){
      var seg = parts[i];
      if(cur.kind === 'module' && cur.ref){
        var mm = resolveMemberOfModule(cur.ref, seg);
        if(!mm) return null;
        cur = mm;
        continue;
      }
      if(cur.kind === 'class' && cur.ref){
        var cm = resolveMemberOfType(cur.ref, seg);
        if(!cm) return null;
        cur = cm;
        continue;
      }
      if(cur.type){
        var tm = resolveMemberOfType(cur.type, seg);
        if(!tm) return null;
        cur = tm;
        continue;
      }
      return null;
    }
    return cur;
  }

  function analyzeDoc(text){
    if(text === _lastDocText && _lastAnalysis) return _lastAnalysis;
    var lines = String(text || '').split('\n');
    var imports = Object.create(null);
    var topDefs = Object.create(null);
    var topVars = Object.create(null);
    var funcScopes = []; // { startLine, endLine, indent, name, params }
    var currentFunc = null;
    var currentClass = null;

    function addImportSymbol(alias, ent){
      imports[alias] = ent;
    }

    for(var i = 0; i < lines.length; i++){
      var raw = lines[i];
      var stripped = raw.replace(/#.*$/, '');
      var trim = stripped.trim();
      if(!trim) continue;
      var indent = (raw.match(/^[ \t]*/) || [''])[0].length;

      // Close func/class scopes when dedented
      if(currentFunc && indent <= currentFunc.indent){
        currentFunc.endLine = i;
        currentFunc = null;
      }
      if(currentClass && indent <= currentClass.indent){
        currentClass.endLine = i;
        currentClass = null;
      }

      // from ... import ...
      var mFrom = trim.match(/^from\s+([A-Za-z_][A-Za-z0-9_.]*)\s+import\s+(.+)$/);
      if(mFrom){
        var srcMod = mFrom[1];
        var spec = mFrom[2].replace(/[()]/g, '');
        spec.split(',').forEach(function(part){
          var pm = part.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?$/);
          if(!pm) return;
          var name = pm[1];
          var alias = pm[2] || name;
          var mm = resolveMemberOfModule(srcMod, name);
          if(mm){
            addImportSymbol(alias, mm);
          } else {
            addImportSymbol(alias, { kind: 'import', name: alias, sig: 'from ' + srcMod + ' import ' + name, doc: 'Imported from ' + srcMod });
          }
        });
        continue;
      }

      // import ...
      var mImp = trim.match(/^import\s+(.+)$/);
      if(mImp){
        mImp[1].split(',').forEach(function(part){
          var pm = part.trim().match(/^([A-Za-z_][A-Za-z0-9_.]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?$/);
          if(!pm) return;
          var full = pm[1];
          var asName = pm[2];
          var md = resolveModuleDef(full);
          if(asName){
            addImportSymbol(asName, {
              kind: 'module', name: asName, ref: full,
              sig: 'module ' + full,
              docKey: md ? md.def.docKey : undefined,
              docFallback: md ? md.def.docFallback : undefined,
              doc: md ? (md.def.doc || undefined) : ('Imported module ' + full)
            });
          } else {
            var top = full.split('.')[0];
            var topMd = resolveModuleDef(top);
            addImportSymbol(top, {
              kind: 'module', name: top, ref: top,
              sig: 'module ' + top,
              docKey: topMd ? topMd.def.docKey : undefined,
              docFallback: topMd ? topMd.def.docFallback : undefined,
              doc: topMd ? (topMd.def.doc || undefined) : ('Imported module ' + top)
            });
          }
        });
        continue;
      }

      // class Name:
      var mCls = trim.match(/^class\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*\(([^)]*)\))?\s*:/);
      if(mCls){
        var cname = mCls[1];
        currentClass = { name: cname, indent: indent, startLine: i + 1, endLine: lines.length + 1 };
        topDefs[cname] = { kind: 'class', name: cname, sig: 'class ' + cname + (mCls[2] ? '(' + mCls[2].trim() + ')' : ''), doc: 'Local class defined at line ' + (i + 1), line: i + 1 };
        continue;
      }

      // def name(params) -> ret:
      var mDef = trim.match(/^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)(?:\s*->\s*([^:]+))?\s*:/);
      if(mDef){
        var fnName = mDef[1];
        var rawParams = mDef[2].trim();
        var retType = mDef[3] ? mDef[3].trim() : '';
        var sig = fnName + '(' + rawParams + ')' + (retType ? ' -> ' + retType : '');
        var paramSyms = Object.create(null);
        var pList = rawParams ? rawParams.split(',') : [];
        pList.forEach(function(p, pIdx){
          var pm = p.trim().match(/^(\*{0,2}[A-Za-z_][A-Za-z0-9_]*)(?:\s*:\s*([^=]+))?/);
          if(!pm) return;
          var pn = pm[1].replace(/^\*+/, '');
          var pType = normTypeName(pm[2] || '');
          // Hook parameter inference: def request(flow) / def response(flow) or addon method
          if(!pType && (fnName === 'request' || fnName === 'response')){
            var isMethod = !!currentClass;
            if((!isMethod && pIdx === 0) || (isMethod && pIdx === 1) || pn === 'flow'){
              pType = 'HTTPFlow';
            }
          }
          paramSyms[pn] = { kind: 'param', name: pn, type: pType, sig: pn + (pm[2] ? ': ' + pm[2].trim() : (pType ? ': ' + pType : '')), doc: 'Function parameter' };
        });
        currentFunc = { name: fnName, indent: indent, startLine: i + 1, endLine: lines.length + 1, params: paramSyms, locals: Object.create(null) };
        funcScopes.push(currentFunc);
        if(!currentClass){
          topDefs[fnName] = { kind: 'func', name: fnName, sig: sig, returns: normTypeName(retType), doc: 'Local function defined at line ' + (i + 1), line: i + 1 };
        }
        continue;
      }

      // Annotated assignment: x: Type = expr or x: Type
      var mAnn = trim.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([A-Za-z_][A-Za-z0-9_.\[\], ]*)(?:\s*=\s*(.+))?$/);
      if(mAnn){
        var aName = mAnn[1];
        var aType = normTypeName(mAnn[2]);
        var targetAnn = currentFunc ? currentFunc.locals : topVars;
        var baseMapAnn = buildSymMap(imports, topDefs, topVars, currentFunc);
        if(!aType && mAnn[3]) aType = inferExprType(mAnn[3], baseMapAnn, 0);
        targetAnn[aName] = { kind: 'var', name: aName, type: aType, sig: aName + ': ' + (aType || mAnn[2].trim()), doc: 'Local variable' };
        continue;
      }

      // Simple assignment: x = expr (avoid ==, !=, <=, >=)
      var mAsn = trim.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?!=)(.+)$/);
      if(mAsn){
        var vName = mAsn[1];
        var rhs = mAsn[2].trim();
        var target = currentFunc ? currentFunc.locals : topVars;
        var baseMap = buildSymMap(imports, topDefs, topVars, currentFunc);
        var vType = inferExprType(rhs, baseMap, 0);
        if(!vType && target[vName] && target[vName].type) vType = target[vName].type;
        target[vName] = { kind: 'var', name: vName, type: vType, sig: vName + (vType ? ': ' + vType : ''), doc: 'Local variable' };
        continue;
      }
    }

    _lastDocText = text;
    _lastAnalysis = { imports: imports, topDefs: topDefs, topVars: topVars, funcScopes: funcScopes };
    return _lastAnalysis;
  }

  function buildSymMap(imports, topDefs, topVars, scope){
    var m = Object.create(null);
    Object.keys(imports).forEach(function(k){ m[k] = imports[k]; });
    Object.keys(topDefs).forEach(function(k){ m[k] = topDefs[k]; });
    Object.keys(topVars).forEach(function(k){ m[k] = topVars[k]; });
    if(scope){
      Object.keys(scope.params).forEach(function(k){ m[k] = scope.params[k]; });
      Object.keys(scope.locals).forEach(function(k){ m[k] = scope.locals[k]; });
    }
    return m;
  }

  function scopeAtLine(analysis, lineNum){
    var best = null;
    for(var i = 0; i < analysis.funcScopes.length; i++){
      var s = analysis.funcScopes[i];
      if(lineNum >= s.startLine && lineNum <= s.endLine){
        if(!best || s.startLine >= best.startLine) best = s;
      }
    }
    return best;
  }

  function symMapAtPos(state, pos){
    var text = state.doc.toString();
    var analysis = analyzeDoc(text);
    var lineNum = state.doc.lineAt(Math.max(0, Math.min(pos, state.doc.length))).number;
    var scope = scopeAtLine(analysis, lineNum);
    return {
      analysis: analysis,
      scope: scope,
      map: buildSymMap(analysis.imports, analysis.topDefs, analysis.topVars, scope)
    };
  }

  /* ----------------------------------------------------------------------
     Syntax helpers
     ---------------------------------------------------------------------- */
  function isInCommentOrString(Q, state, pos){
    try{
      if(Q && typeof Q.syntaxTree === 'function'){
        var tree = Q.syntaxTree(state);
        if(tree){
          var node = tree.resolveInner(pos, -1);
          while(node){
            var nm = node.name || '';
            if(nm === 'Comment' || nm === 'String' || nm === 'FormatString' || nm === 'RawString' || nm === 'Bytes'){
              // Allow completion when right at the very start before quote
              if(pos > node.from) return true;
            }
            node = node.parent;
          }
          return false;
        }
      }
    }catch(e){}
    // Fallback regex check on current line before cursor
    try{
      var ln = state.doc.lineAt(pos);
      var before = ln.text.slice(0, pos - ln.from);
      var inS = false, inD = false;
      for(var i = 0; i < before.length; i++){
        var c = before[i];
        if(c === '\\'){ i++; continue; }
        if(c === '#' && !inS && !inD) return true;
        if(c === "'" && !inD) inS = !inS;
        else if(c === '"' && !inS) inD = !inD;
      }
      return inS || inD;
    }catch(e){ return false; }
  }

  function extractChainBefore(text){
    var m = text.match(/([A-Za-z_][A-Za-z0-9_]*(?:\s*\.\s*[A-Za-z_][A-Za-z0-9_]*)*)\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)?$/);
    if(!m) return null;
    return {
      chain: m[1].replace(/\s+/g, ''),
      prefix: m[2] || ''
    };
  }

  function extractDottedWordAt(doc, pos){
    var ln = doc.lineAt(Math.max(0, Math.min(pos, doc.length)));
    var line = ln.text;
    var off = pos - ln.from;
    var start = off, end = off;
    while(start > 0 && /[A-Za-z0-9_.]/.test(line[start - 1])) start--;
    while(end < line.length && /[A-Za-z0-9_]/.test(line[end])) end++;
    var raw = line.slice(start, end).replace(/^\.+|\.+$/g, '');
    if(!raw || !/[A-Za-z_]/.test(raw[0])) return null;
    return { text: raw, from: ln.from + start, to: ln.from + end };
  }

  /* ----------------------------------------------------------------------
     CompletionSource
     ---------------------------------------------------------------------- */
  function createCompletionSource(Q){
    return function pyCompletionSource(context){
      var state = context.state;
      var pos = context.pos;
      if(!context.explicit && isInCommentOrString(Q, state, pos)) return null;

      var ln = state.doc.lineAt(pos);
      var before = ln.text.slice(0, pos - ln.from);
      var info = symMapAtPos(state, pos);

      // 1) from <mod> import <member>
      var mFromImp = before.match(/^\s*from\s+([A-Za-z_][A-Za-z0-9_.]*)\s+import\s+(?:[^,]*,\s*)*([A-Za-z_][A-Za-z0-9_]*)?$/);
      if(mFromImp){
        var srcMod = mFromImp[1];
        var partial = mFromImp[2] || '';
        var modOpts = listMembersOfModule(srcMod);
        if(modOpts.length){
          return { from: pos - partial.length, options: modOpts, validFor: /^[A-Za-z0-9_]*$/ };
        }
      }

      // 2) from <mod>
      var mFrom = before.match(/^\s*from\s+([A-Za-z_][A-Za-z0-9_.]*)?$/);
      if(mFrom && (context.explicit || (mFrom[1] && mFrom[1].length >= 1))){
        var partMod = mFrom[1] || '';
        var allMods = ['mitmproxy', 'mitmproxy.http', 'mitmproxy.ctx'].concat(Object.keys(STDLIB));
        var seenM = Object.create(null);
        var optsM = [];
        allMods.forEach(function(mn){
          if(seenM[mn]) return;
          seenM[mn] = 1;
          var md = resolveModuleDef(mn);
          optsM.push({
            label: mn,
            type: 'namespace',
            detail: md && md.isShim ? 'mitmproxy shim' : 'stdlib',
            info: md ? docOf(md.def) : '',
            boost: md && md.isShim ? 20 : 10
          });
        });
        return { from: pos - partMod.length, options: optsM, validFor: /^[A-Za-z0-9_.]*$/ };
      }

      // 3) import <mod>
      var mImp = before.match(/^\s*import\s+(?:[^,]*,\s*)*([A-Za-z_][A-Za-z0-9_.]*)?$/);
      if(mImp && (context.explicit || (mImp[1] && mImp[1].length >= 1))){
        var partImp = mImp[1] || '';
        var impMods = ['mitmproxy', 'mitmproxy.http', 'mitmproxy.ctx'].concat(Object.keys(STDLIB));
        var seenI = Object.create(null);
        var optsI = [];
        impMods.forEach(function(mn){
          if(seenI[mn]) return;
          seenI[mn] = 1;
          var md = resolveModuleDef(mn);
          optsI.push({
            label: mn,
            type: 'namespace',
            detail: md && md.isShim ? 'mitmproxy shim' : 'stdlib',
            info: md ? docOf(md.def) : '',
            boost: md && md.isShim ? 20 : 10
          });
        });
        return { from: pos - partImp.length, options: optsI, validFor: /^[A-Za-z0-9_.]*$/ };
      }

      // 4) Dot-chain member completion
      var chainInfo = extractChainBefore(before);
      if(chainInfo){
        var base = resolveChain(chainInfo.chain, info.map);
        var members = [];
        if(base){
          if(base.kind === 'module' && base.ref) members = listMembersOfModule(base.ref);
          else if(base.kind === 'class' && base.ref) members = listMembersOfType(base.ref);
          else if(base.type) members = listMembersOfType(base.type);
        }
        if(members.length){
          return {
            from: pos - chainInfo.prefix.length,
            options: members,
            validFor: /^[A-Za-z0-9_]*$/
          };
        }
        return null;
      }

      // 5) Identifier, snippet, builtin, stdlib, keyword completion
      var word = context.matchBefore(/[A-Za-z_][A-Za-z0-9_]*/);
      if(!word && !context.explicit) return null;
      var fromPos = word ? word.from : pos;
      var options = [];
      var seen = Object.create(null);

      function pushOpt(o){
        if(!o || !o.label || seen[o.label]) return;
        seen[o.label] = 1;
        options.push(o);
      }

      // Local & imported symbols (highest priority)
      Object.keys(info.map).forEach(function(k){
        var s = info.map[k];
        var cmType = s.kind === 'class' ? 'class'
          : s.kind === 'module' ? 'namespace'
          : s.kind === 'func' ? 'function'
          : (s.kind === 'var' || s.kind === 'param') ? 'variable' : 'property';
        pushOpt({
          label: k,
          type: cmType,
          detail: s.sig || s.type || s.ref || '',
          info: docOf(s),
          boost: (s.kind === 'param' || s.kind === 'var') ? 25 : 22
        });
      });

      // Snippets
      SNIPPETS.forEach(function(sn){
        var detail = tr(sn.detailKey, sn.detailFallback);
        if(Q && typeof Q.snippetCompletion === 'function'){
          var sc = Q.snippetCompletion(sn.template, { label: sn.label, type: 'text', detail: detail, boost: 18 });
          pushOpt(sc);
        } else {
          pushOpt({ label: sn.label, type: 'text', detail: detail, apply: sn.template.replace(/\$\{\d+:?([^}]*)\}/g, '$1'), boost: 18 });
        }
      });

      // Builtins
      Object.keys(BUILTINS).forEach(function(k){
        var b = BUILTINS[k];
        pushOpt({
          label: k,
          type: /^[A-Z]/.test(k) ? 'class' : 'function',
          detail: b.sig,
          info: b.doc,
          boost: 8
        });
      });

      // Stdlib module names
      Object.keys(STDLIB).forEach(function(k){
        if(k.indexOf('.') >= 0) return;
        pushOpt({ label: k, type: 'namespace', detail: 'stdlib', info: STDLIB[k].doc, boost: 6 });
      });

      // Keywords
      KEYWORDS.forEach(function(kw){
        pushOpt({ label: kw, type: 'keyword', boost: 2 });
      });

      return { from: fromPos, options: options, validFor: /^[A-Za-z0-9_]*$/ };
    };
  }

  /* ----------------------------------------------------------------------
     Hover tooltip
     ---------------------------------------------------------------------- */
  function createHoverExt(Q){
    if(!Q || typeof Q.hoverTooltip !== 'function') return [];
    return Q.hoverTooltip(function(view, pos){
      if(isInCommentOrString(Q, view.state, pos)) return null;
      var dw = extractDottedWordAt(view.state.doc, pos);
      if(!dw) return null;
      var info = symMapAtPos(view.state, pos);
      var ent = resolveChain(dw.text, info.map);
      if(!ent && dw.text.indexOf('.') < 0 && STDLIB[dw.text]){
        ent = { kind: 'module', sig: 'module ' + dw.text, doc: STDLIB[dw.text].doc };
      }
      if(!ent && dw.text.indexOf('.') < 0 && SCHEMA.modules[dw.text]){
        ent = { kind: 'module', sig: 'module ' + dw.text, docKey: SCHEMA.modules[dw.text].docKey, docFallback: SCHEMA.modules[dw.text].docFallback };
      }
      if(!ent) return null;

      var sig = ent.sig || (ent.type ? (dw.text + ': ' + ent.type) : dw.text);
      var doc = docOf(ent);
      if(!sig && !doc) return null;

      return {
        pos: dw.from,
        end: dw.to,
        above: true,
        create: function(){
          var dom = document.createElement('div');
          dom.className = 'qpy-hover';
          var hd = document.createElement('div');
          hd.className = 'qpy-hover-hd';
          var code = document.createElement('code');
          code.className = 'qpy-hover-sig';
          code.textContent = sig;
          hd.appendChild(code);
          if(ent.kind){
            var badge = document.createElement('span');
            badge.className = 'qpy-hover-kind';
            badge.textContent = ent.kind;
            hd.appendChild(badge);
          }
          dom.appendChild(hd);
          if(doc){
            var p = document.createElement('div');
            p.className = 'qpy-hover-doc';
            p.textContent = doc;
            dom.appendChild(p);
          }
          return { dom: dom };
        }
      };
    });
  }

  /* ----------------------------------------------------------------------
     Signature help tooltip
     ---------------------------------------------------------------------- */
  function findActiveCall(doc, pos){
    var text = doc.sliceString(Math.max(0, pos - 600), pos);
    var offset = pos - text.length;
    var depth = 0, commas = 0;
    var inStr = null;
    // Scan backwards tracking nesting, skipping strings conservatively
    for(var i = text.length - 1; i >= 0; i--){
      var c = text[i];
      if(inStr){
        if(c === inStr && text[i - 1] !== '\\') inStr = null;
        continue;
      }
      if(c === '"' || c === "'"){
        inStr = c;
        continue;
      }
      if(c === ')' || c === ']' || c === '}'){
        depth++;
        continue;
      }
      if(c === '[' || c === '{'){
        if(depth > 0) depth--;
        continue;
      }
      if(c === '('){
        if(depth === 0){
          var beforeParen = text.slice(0, i).replace(/\s+$/, '');
          var m = beforeParen.match(/([A-Za-z_][A-Za-z0-9_.]*)$/);
          if(!m) return null;
          // Exclude control keywords like if (, for (, while (, def (, class (
          if(/^(if|elif|while|for|return|assert|with|def|class|lambda|and|or|not|in)$/.test(m[1])) return null;
          return { callee: m[1], openPos: offset + i, argIndex: commas };
        }
        depth--;
        continue;
      }
      if(c === ',' && depth === 0){
        commas++;
      }
    }
    return null;
  }

  function splitSignatureParams(sig){
    var s = String(sig || '');
    var l = s.indexOf('(');
    var r = s.lastIndexOf(')');
    if(l < 0 || r <= l) return { head: s, params: [], tail: '' };
    var inner = s.slice(l + 1, r);
    var params = [];
    var cur = '', d = 0;
    for(var i = 0; i < inner.length; i++){
      var c = inner[i];
      if(c === '[' || c === '(' || c === '{') d++;
      else if(c === ']' || c === ')' || c === '}') d = Math.max(0, d - 1);
      if(c === ',' && d === 0){
        params.push(cur.trim());
        cur = '';
      } else {
        cur += c;
      }
    }
    if(cur.trim()) params.push(cur.trim());
    return {
      head: s.slice(0, l + 1),
      params: params,
      tail: s.slice(r)
    };
  }

  function createSignatureHelpExt(Q){
    if(!Q || !Q.showTooltip || !Q.StateField || typeof Q.showTooltip.computeN !== 'function') return [];

    function buildTooltip(state){
      var sel = state.selection.main;
      if(!sel.empty) return [];
      var pos = sel.head;
      if(isInCommentOrString(Q, state, pos)) return [];
      var call = findActiveCall(state.doc, pos);
      if(!call) return [];
      var info = symMapAtPos(state, call.openPos);
      var ent = resolveChain(call.callee, info.map);
      if(!ent || !ent.sig || ent.sig.indexOf('(') < 0) return [];
      var parsed = splitSignatureParams(ent.sig);
      var doc = docOf(ent);
      return [{
        pos: call.openPos,
        above: true,
        strictSide: true,
        create: function(){
          var dom = document.createElement('div');
          dom.className = 'qpy-sighelp';
          var sigEl = document.createElement('div');
          sigEl.className = 'qpy-sighelp-sig';
          sigEl.appendChild(document.createTextNode(parsed.head));
          parsed.params.forEach(function(p, idx){
            if(idx > 0) sigEl.appendChild(document.createTextNode(', '));
            if(idx === call.argIndex){
              var sp = document.createElement('span');
              sp.className = 'qpy-sig-active';
              sp.textContent = p;
              sigEl.appendChild(sp);
            } else {
              sigEl.appendChild(document.createTextNode(p));
            }
          });
          sigEl.appendChild(document.createTextNode(parsed.tail));
          dom.appendChild(sigEl);
          if(doc){
            var dEl = document.createElement('div');
            dEl.className = 'qpy-sighelp-doc';
            dEl.textContent = doc;
            dom.appendChild(dEl);
          }
          return { dom: dom };
        }
      }];
    }

    var field = Q.StateField.define({
      create: buildTooltip,
      update: function(val, tr){
        if(!tr.docChanged && !tr.selection) return val;
        return buildTooltip(tr.state);
      },
      provide: function(f){
        return Q.showTooltip.computeN([f], function(state){
          return state.field(f);
        });
      }
    });
    return [field];
  }

  /* ----------------------------------------------------------------------
     Linter: POST /api/script/check with Lezer syntaxTree fallback
     ---------------------------------------------------------------------- */
  function clampPos(doc, line1, col1){
    var totalLines = Math.max(1, doc.lines);
    var lnNum = Math.max(1, Math.min(totalLines, Number(line1) || 1));
    var ln = doc.line(lnNum);
    var c = Math.max(1, Number(col1) || 1);
    return Math.max(ln.from, Math.min(ln.to, ln.from + c - 1));
  }

  function formatBackendDiagMessage(d){
    var code = String(d.code || 'error');
    var params = (d.params && typeof d.params === 'object') ? Object.assign({}, d.params) : {};
    var fallback = String(d.message || '');
    if(code === 'syntax_error'){
      if(!params.msg && fallback) params.msg = fallback;
      return tr('sc.intel_diag_syntax_error', fallback || 'Syntax error: {msg}', params);
    }
    if(code === 'no_hook'){
      return tr('sc.intel_diag_no_hook', fallback || 'No request(flow) or response(flow) hook found.', params);
    }
    if(code === 'phase_mismatch'){
      return tr('sc.intel_diag_phase_mismatch', fallback || "Phase expects '{expected}' hook, found '{found}'.", params);
    }
    if(code === 'bad_hook_arity'){
      return tr('sc.intel_diag_bad_hook_arity', fallback || "Hook '{name}' should accept {expected} argument(s), got {found}.", params);
    }
    if(code === 'unsupported_mitmproxy'){
      return tr('sc.intel_diag_unsupported_mitmproxy', fallback || "Unsupported mitmproxy symbol: '{name}'.", params);
    }
    return tr('sc.intel_diag_' + code, fallback || code, params);
  }

  function lezerFallbackDiagnostics(Q, state){
    var diags = [];
    if(!Q || typeof Q.syntaxTree !== 'function') return diags;
    try{
      var tree = Q.syntaxTree(state);
      if(!tree) return diags;
      var seenLines = Object.create(null);
      tree.cursor().iterate(function(node){
        if(!node.type || !node.type.isError) return;
        var from = Math.max(0, Math.min(node.from, state.doc.length));
        var ln = state.doc.lineAt(from);
        if(seenLines[ln.number]) return;
        seenLines[ln.number] = 1;
        var to = Math.max(from, Math.min(node.to, state.doc.length));
        if(to === from && from < state.doc.length) to = from + 1;
        var tok = state.doc.sliceString(from, Math.min(state.doc.length, from + 16)).replace(/\n/g, ' ').trim();
        diags.push({
          from: from,
          to: to,
          severity: 'error',
          source: 'lezer',
          message: tok
            ? tr('sc.intel_diag_lezer_fallback', "Syntax error near '{token}'", { token: tok })
            : tr('sc.intel_diag_syntax_error', 'Syntax error: {msg}', { msg: 'unexpected end of input' })
        });
      });
    }catch(e){}
    return diags;
  }

  function notifyDiagnostics(opts, ctx, diags){
    var list = Array.isArray(diags) ? diags : [];
    var errors = 0, warnings = 0;
    for(var i = 0; i < list.length; i++){
      if(list[i].severity === 'error') errors++;
      else if(list[i].severity === 'warning') warnings++;
    }
    if(ctx) ctx.lastDiags = list;
    if(opts && typeof opts.onDiagnostics === 'function'){
      try{ opts.onDiagnostics({ errors: errors, warnings: warnings, total: list.length }, list); }catch(e){}
    }
  }

  function createLintExt(Q, opts, ctx){
    if(!Q || typeof Q.linter !== 'function') return [];
    var checkUrl = (opts && opts.checkUrl)
      ? opts.checkUrl
      : ((typeof window.CORE === 'string' ? window.CORE : '') + '/api/script/check');
    var recheckEff = ensureRecheckEffect(Q);

    var lintFn = function(view){
      var code = view.state.doc.toString();
      var phase = '';
      try{
        if(opts && typeof opts.getPhase === 'function') phase = String(opts.getPhase() || '');
      }catch(e){}

      if(ctx && ctx.abortCtrl){
        try{ ctx.abortCtrl.abort(); }catch(e){}
        ctx.abortCtrl = null;
      }
      var ctrl = (typeof AbortController === 'function') ? new AbortController() : null;
      if(ctx) ctx.abortCtrl = ctrl;

      var fetchOpts = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: code, phase: phase })
      };
      if(ctrl) fetchOpts.signal = ctrl.signal;

      return fetch(checkUrl, fetchOpts).then(function(r){
        if(!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      }).then(function(data){
        if(ctrl && ctrl.signal.aborted) return (ctx && ctx.lastDiags) ? ctx.lastDiags : [];
        if(!data || data.pythonAvailable === false || !Array.isArray(data.diagnostics)){
          var fb = lezerFallbackDiagnostics(Q, view.state);
          notifyDiagnostics(opts, ctx, fb);
          return fb;
        }
        var doc = view.state.doc;
        var mapped = data.diagnostics.map(function(d){
          var from = clampPos(doc, d.line, d.col);
          var to = (d.endLine || d.endCol) ? clampPos(doc, d.endLine || d.line, d.endCol || d.col) : from;
          if(to < from) to = from;
          if(to === from && from < doc.length){
            var ln = doc.lineAt(from);
            to = Math.min(ln.to, from + 1);
            if(to === from) to = Math.min(doc.length, from + 1);
          }
          var sev = (d.severity === 'error' || d.severity === 'warning' || d.severity === 'info')
            ? d.severity : 'warning';
          return {
            from: from,
            to: to,
            severity: sev,
            source: 'qing',
            message: formatBackendDiagMessage(d)
          };
        });
        notifyDiagnostics(opts, ctx, mapped);
        return mapped;
      }).catch(function(err){
        if(err && err.name === 'AbortError') return (ctx && ctx.lastDiags) ? ctx.lastDiags : [];
        var fb = lezerFallbackDiagnostics(Q, view.state);
        notifyDiagnostics(opts, ctx, fb);
        return fb;
      });
    };

    var cfg = {
      delay: 400,
      needsRefresh: function(update){
        if(!recheckEff) return false;
        for(var i = 0; i < update.transactions.length; i++){
          var effs = update.transactions[i].effects || [];
          for(var j = 0; j < effs.length; j++){
            if(effs[j].is(recheckEff)) return true;
          }
        }
        return false;
      }
    };

    var exts = [Q.linter(lintFn, cfg)];
    if(typeof Q.lintGutter === 'function') exts.push(Q.lintGutter());
    return exts;
  }

  /* ----------------------------------------------------------------------
     Public API
     ---------------------------------------------------------------------- */
  function buildAutocompleteExt(Q, opts){
    if(!Q || typeof Q.autocompletion !== 'function') return [];
    return [Q.autocompletion({
      override: [createCompletionSource(Q)],
      activateOnTyping: true,
      icons: true,
      maxRenderedOptions: 40,
      closeOnBlur: true
    })];
  }

  function extensions(opts){
    var Q = qcm();
    if(!Q) return [];
    opts = opts || {};
    var acComp = (typeof Q.Compartment === 'function') ? new Q.Compartment() : null;
    var ctx = { opts: opts, acComp: acComp, abortCtrl: null, lastDiags: [], readOnly: !!opts.readOnly };
    var list = [];

    if(acComp){
      list.push(acComp.of(ctx.readOnly ? [] : buildAutocompleteExt(Q, opts)));
    } else if(!ctx.readOnly){
      list = list.concat(buildAutocompleteExt(Q, opts));
    }

    list = list.concat(createHoverExt(Q));
    list = list.concat(createSignatureHelpExt(Q));
    list = list.concat(createLintExt(Q, opts, ctx));

    // Register ctx lazily when the first update runs (extensions() runs before EditorView exists)
    if(Q.EditorView && typeof Q.EditorView.updateListener === 'object'){
      list.push(Q.EditorView.updateListener.of(function(u){
        if(VIEW_CTX && u.view && !VIEW_CTX.has(u.view)){
          VIEW_CTX.set(u.view, ctx);
        }
      }));
    }

    // Also attach onto opts via internal slot so caller can bind immediately after new EditorView(...)
    if(opts && typeof opts._onCtx === 'function'){
      try{ opts._onCtx(ctx); }catch(e){}
    }
    return list;
  }

  function bindView(view, ctx){
    if(VIEW_CTX && view && ctx) VIEW_CTX.set(view, ctx);
  }

  function setReadOnly(view, ro){
    if(!view || !VIEW_CTX) return;
    var ctx = VIEW_CTX.get(view);
    if(!ctx || !ctx.acComp) return;
    var Q = qcm();
    if(!Q) return;
    ctx.readOnly = !!ro;
    try{
      view.dispatch({ effects: ctx.acComp.reconfigure(ctx.readOnly ? [] : buildAutocompleteExt(Q, ctx.opts)) });
    }catch(e){}
  }

  function nextDiagnostic(view){
    if(!view) return false;
    var Q = qcm();
    if(Q && typeof Q.nextDiagnostic === 'function'){
      try{
        var ok = Q.nextDiagnostic(view);
        view.focus();
        return ok;
      }catch(e){}
    }
    var ctx = VIEW_CTX ? VIEW_CTX.get(view) : null;
    var diags = (ctx && ctx.lastDiags) ? ctx.lastDiags : [];
    if(!diags.length) return false;
    var cur = view.state.selection.main.head;
    var target = diags[0];
    for(var i = 0; i < diags.length; i++){
      if(diags[i].from > cur){ target = diags[i]; break; }
    }
    try{
      view.dispatch({
        selection: { anchor: target.from, head: target.to },
        effects: Q && Q.EditorView && Q.EditorView.scrollIntoView
          ? Q.EditorView.scrollIntoView(target.from, { y: 'center' }) : undefined
      });
      view.focus();
      return true;
    }catch(e){ return false; }
  }

  function triggerLint(view){
    if(!view) return;
    var Q = qcm();
    var eff = ensureRecheckEffect(Q);
    if(!eff) return;
    try{
      view.dispatch({ effects: eff.of(Date.now()) });
    }catch(e){}
  }

  window.QPY_INTEL = {
    _schema: SCHEMA,
    extensions: extensions,
    bindView: bindView,
    setReadOnly: setReadOnly,
    nextDiagnostic: nextDiagnostic,
    triggerLint: triggerLint
  };
})();
