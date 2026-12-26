package proxy

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"qing/core/internal/certmgr"
)

func newScriptCheckTestServer(t *testing.T) *Server {
	t.Helper()
	dir := t.TempDir()
	cm, err := certmgr.NewManager(dir)
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	s := New("127.0.0.1:0", cm)
	t.Cleanup(s.CloseScriptWorkers)
	return s
}

func requirePythonForCheck(t *testing.T) {
	t.Helper()
	if r, _, e := ResolvePython(""); r == "" || e != "" {
		t.Skip("no python available: " + e)
	}
}

func assertValidDiagCoords(t *testing.T, diags []ScriptDiagnostic) {
	t.Helper()
	for i, d := range diags {
		if d.Line < 1 || d.Col < 1 {
			t.Fatalf("diag[%d] %s has non-1-based start: line=%d col=%d", i, d.Code, d.Line, d.Col)
		}
		if d.EndLine < d.Line {
			t.Fatalf("diag[%d] %s has endLine < line: %d < %d", i, d.Code, d.EndLine, d.Line)
		}
		if d.EndLine == d.Line && d.EndCol < d.Col {
			t.Fatalf("diag[%d] %s has endCol < col: %d < %d", i, d.Code, d.EndCol, d.Col)
		}
		if d.Severity == "" || d.Code == "" {
			t.Fatalf("diag[%d] missing code or severity: %+v", i, d)
		}
	}
}

func hasDiagCode(diags []ScriptDiagnostic, code string) (ScriptDiagnostic, bool) {
	for _, d := range diags {
		if d.Code == code {
			return d, true
		}
	}
	return ScriptDiagnostic{}, false
}

func TestScriptCheck_ValidScripts(t *testing.T) {
	requirePythonForCheck(t)
	s := newScriptCheckTestServer(t)

	valid := []struct {
		name  string
		code  string
		phase string
	}{
		{
			name: "top-level request and response with supported shim",
			code: `import mitmproxy
import mitmproxy.http
import mitmproxy.ctx
from mitmproxy import http, ctx
from mitmproxy.http import HTTPFlow, Request, Response, Headers
from mitmproxy.ctx import log

def request(flow: HTTPFlow):
    log.info(flow.id)
    flow.metadata["seen"] = True
    flow.request.headers["X-Test"] = "1"
    if not flow.killed and flow.request.path == "/drop":
        flow.kill()

def response(flow: HTTPFlow):
    if flow.response is not None:
        flow.response.headers["X-Done"] = "1"
`,
			phase: "both",
		},
		{
			name:  "optional default arg ok",
			code:  "def request(flow, extra=1):\n    pass\n",
			phase: "request",
		},
		{
			name:  "varargs ok",
			code:  "def request(*args):\n    pass\n",
			phase: "request",
		},
		{
			name: "addon class instance method",
			code: `class MyAddon:
    def request(self, flow):
        flow.request.headers["X-Addon"] = "1"
    def response(self, flow):
        pass

addons = [MyAddon()]
`,
			phase: "both",
		},
		{
			name: "addon staticmethod and classmethod",
			code: `class DecoratedAddon:
    @staticmethod
    def request(flow):
        flow.metadata["a"] = 1

    @classmethod
    def response(cls, flow):
        flow.metadata["b"] = 2

inst = DecoratedAddon()
addons = [inst]
`,
			phase: "",
		},
		{
			name:  "nested shadowing does not false positive",
			code:  "def request(flow):\n    def helper(flow):\n        return flow.client_conn\n    return helper(object())\n",
			phase: "request",
		},
		{
			name:  "empty code skipped",
			code:  "",
			phase: "request",
		},
		{
			name:  "whitespace code skipped",
			code:  "   \n\t\n",
			phase: "both",
		},
	}

	for _, tc := range valid {
		t.Run(tc.name, func(t *testing.T) {
			res := s.CheckScript(ScriptCheckRequest{Code: tc.code, Phase: tc.phase})
			if !res.OK || !res.PythonAvailable {
				t.Fatalf("unexpected result: %+v", res)
			}
			if res.Diagnostics == nil {
				t.Fatalf("Diagnostics must be non-nil slice")
			}
			if len(res.Diagnostics) != 0 {
				t.Fatalf("expected 0 diagnostics, got %+v", res.Diagnostics)
			}
		})
	}
}

func TestScriptCheck_SyntaxAndIndentationErrors(t *testing.T) {
	requirePythonForCheck(t)
	s := newScriptCheckTestServer(t)

	// Syntax error on line 4
	syntaxCode := "a = 1\nb = 2\nc = 3\ndef request(flow)\n    pass\n"
	res := s.CheckScript(ScriptCheckRequest{Code: syntaxCode, Phase: "request"})
	if !res.OK || !res.PythonAvailable {
		t.Fatalf("unexpected result: %+v", res)
	}
	assertValidDiagCoords(t, res.Diagnostics)
	d, ok := hasDiagCode(res.Diagnostics, "syntax_error")
	if !ok {
		t.Fatalf("expected syntax_error, got %+v", res.Diagnostics)
	}
	if d.Severity != "error" || d.Line != 4 {
		t.Fatalf("unexpected syntax_error diag: %+v", d)
	}

	// Indentation error on line 2
	indentCode := "def request(flow):\npass\n"
	res = s.CheckScript(ScriptCheckRequest{Code: indentCode, Phase: "request"})
	assertValidDiagCoords(t, res.Diagnostics)
	d, ok = hasDiagCode(res.Diagnostics, "syntax_error")
	if !ok {
		t.Fatalf("expected syntax_error for indentation error, got %+v", res.Diagnostics)
	}
	if d.Severity != "error" || d.Line != 2 {
		t.Fatalf("unexpected indentation error diag: %+v", d)
	}
}

func TestScriptCheck_NoHook(t *testing.T) {
	requirePythonForCheck(t)
	s := newScriptCheckTestServer(t)

	// Code without any hook
	res := s.CheckScript(ScriptCheckRequest{Code: "x = 42\nprint(x)\n", Phase: ""})
	assertValidDiagCoords(t, res.Diagnostics)
	d, ok := hasDiagCode(res.Diagnostics, "no_hook")
	if !ok {
		t.Fatalf("expected no_hook, got %+v", res.Diagnostics)
	}
	if d.Severity != "warning" || d.Line != 1 || d.Col != 1 {
		t.Fatalf("unexpected no_hook diag: %+v", d)
	}

	// Class defining request NOT registered in addons -> no_hook
	res = s.CheckScript(ScriptCheckRequest{
		Code:  "class Unregistered:\n    def request(self, flow):\n        pass\n",
		Phase: "request",
	})
	assertValidDiagCoords(t, res.Diagnostics)
	if _, ok := hasDiagCode(res.Diagnostics, "no_hook"); !ok {
		t.Fatalf("expected no_hook for unregistered class, got %+v", res.Diagnostics)
	}
}

func TestScriptCheck_PhaseMismatch(t *testing.T) {
	requirePythonForCheck(t)
	s := newScriptCheckTestServer(t)

	respOnly := "def response(flow):\n    pass\n"
	reqOnly := "def request(flow):\n    pass\n"
	addonRespOnly := "class A:\n    def response(self, flow):\n        pass\naddons = [A()]\n"

	// phase=request with only response -> phase_mismatch
	res := s.CheckScript(ScriptCheckRequest{Code: respOnly, Phase: "request"})
	assertValidDiagCoords(t, res.Diagnostics)
	d, ok := hasDiagCode(res.Diagnostics, "phase_mismatch")
	if !ok || d.Severity != "warning" || d.Params["expected"] != "request" || d.Params["found"] != "response" {
		t.Fatalf("unexpected phase_mismatch for request: %+v", res.Diagnostics)
	}

	// phase=response with only request -> phase_mismatch
	res = s.CheckScript(ScriptCheckRequest{Code: reqOnly, Phase: "response"})
	assertValidDiagCoords(t, res.Diagnostics)
	d, ok = hasDiagCode(res.Diagnostics, "phase_mismatch")
	if !ok || d.Severity != "warning" || d.Params["expected"] != "response" || d.Params["found"] != "request" {
		t.Fatalf("unexpected phase_mismatch for response: %+v", res.Diagnostics)
	}

	// addon class phase mismatch
	res = s.CheckScript(ScriptCheckRequest{Code: addonRespOnly, Phase: "request"})
	assertValidDiagCoords(t, res.Diagnostics)
	d, ok = hasDiagCode(res.Diagnostics, "phase_mismatch")
	if !ok || d.Params["expected"] != "request" || d.Params["found"] != "response" {
		t.Fatalf("unexpected addon phase_mismatch: %+v", res.Diagnostics)
	}

	// NOT emitted for phase="" or phase="both"
	for _, ph := range []string{"", "both"} {
		for _, code := range []string{reqOnly, respOnly, addonRespOnly} {
			res = s.CheckScript(ScriptCheckRequest{Code: code, Phase: ph})
			if _, ok := hasDiagCode(res.Diagnostics, "phase_mismatch"); ok {
				t.Fatalf("phase_mismatch must NOT be emitted for phase=%q code=%q: %+v", ph, code, res.Diagnostics)
			}
		}
	}
}

func TestScriptCheck_BadHookArity(t *testing.T) {
	requirePythonForCheck(t)
	s := newScriptCheckTestServer(t)

	badCases := []struct {
		name string
		code string
	}{
		{"top-level 0 args", "def request():\n    pass\n"},
		{"top-level 2 required args", "def request(a, b):\n    pass\n"},
		{"top-level required kwonly", "def request(flow, *, must):\n    pass\n"},
		{"addon method missing flow", "class A:\n    def request(self):\n        pass\naddons = [A()]\n"},
		{"addon method extra required arg", "class A:\n    def response(self, flow, extra):\n        pass\naddons = [A()]\n"},
	}

	for _, tc := range badCases {
		t.Run(tc.name, func(t *testing.T) {
			res := s.CheckScript(ScriptCheckRequest{Code: tc.code, Phase: ""})
			assertValidDiagCoords(t, res.Diagnostics)
			d, ok := hasDiagCode(res.Diagnostics, "bad_hook_arity")
			if !ok {
				t.Fatalf("expected bad_hook_arity, got %+v", res.Diagnostics)
			}
			if d.Severity != "warning" {
				t.Fatalf("expected warning severity, got %+v", d)
			}
		})
	}
}

func TestScriptCheck_UnsupportedMitmproxy(t *testing.T) {
	requirePythonForCheck(t)
	s := newScriptCheckTestServer(t)

	code := `from mitmproxy import options
import mitmproxy.addons
from mitmproxy.net import tcp
from mitmproxy.http import decode_content
from mitmproxy.ctx import master

def websocket_message(flow):
    pass

def request(flow):
    _ = flow.client_conn
    _ = flow.server_conn
    _ = flow.websocket
    _ = flow.comment

class Extra:
    def http_connect(self, flow):
        pass
    def response(self, f):
        return f.timestamp_created

addons = [Extra()]
`
	res := s.CheckScript(ScriptCheckRequest{Code: code, Phase: "both"})
	if !res.OK || !res.PythonAvailable {
		t.Fatalf("unexpected result: %+v", res)
	}
	assertValidDiagCoords(t, res.Diagnostics)

	wantNames := map[string]bool{
		"mitmproxy.options":           false,
		"mitmproxy.addons":            false,
		"mitmproxy.net":               false,
		"mitmproxy.http.decode_content": false,
		"mitmproxy.ctx.master":        false,
		"websocket_message":           false,
		"http_connect":                false,
		"flow.client_conn":            false,
		"flow.server_conn":            false,
		"flow.websocket":              false,
		"flow.comment":                false,
		"flow.timestamp_created":      false,
	}
	for _, d := range res.Diagnostics {
		if d.Code != "unsupported_mitmproxy" {
			t.Fatalf("unexpected diagnostic code %q: %+v", d.Code, d)
		}
		if d.Severity != "warning" {
			t.Fatalf("expected warning severity: %+v", d)
		}
		if nm := d.Params["name"]; nm != "" {
			if _, tracked := wantNames[nm]; tracked {
				wantNames[nm] = true
			}
		}
	}
	for name, seen := range wantNames {
		if !seen {
			t.Fatalf("missing unsupported_mitmproxy diagnostic for %q; got %+v", name, res.Diagnostics)
		}
	}
}

func TestScriptCheck_MissingPythonFallback(t *testing.T) {
	s := newScriptCheckTestServer(t)
	s.SetExtConfig(&ExtConfig{
		ScriptEnv: ScriptEnv{
			Python: filepath.Join(t.TempDir(), "does-not-exist-python3"),
		},
	})
	res := s.CheckScript(ScriptCheckRequest{Code: "def request(flow):\n    pass\n", Phase: "request"})
	if !res.OK {
		t.Fatalf("expected OK=true on missing Python, got %+v", res)
	}
	if res.PythonAvailable {
		t.Fatalf("expected PythonAvailable=false on missing Python, got %+v", res)
	}
	if res.Diagnostics == nil || len(res.Diagnostics) != 0 {
		t.Fatalf("expected empty non-nil Diagnostics, got %#v", res.Diagnostics)
	}
}

func TestScriptCheck_NeverExecutesUserCode(t *testing.T) {
	requirePythonForCheck(t)
	s := newScriptCheckTestServer(t)

	marker := filepath.Join(t.TempDir(), "should_not_exist.txt")
	evil := fmt.Sprintf(`import os
with open(%q, "w") as f:
    f.write("pwned")
raise SystemExit(1)
`, marker)

	res := s.CheckScript(ScriptCheckRequest{Code: evil, Phase: ""})
	if !res.OK || !res.PythonAvailable {
		t.Fatalf("CheckScript failed on SystemExit/file-write code: %+v", res)
	}
	assertValidDiagCoords(t, res.Diagnostics)
	if _, ok := hasDiagCode(res.Diagnostics, "no_hook"); !ok {
		t.Fatalf("expected no_hook, got %+v", res.Diagnostics)
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("SAFETY VIOLATION: marker file %s was created by CheckScript (err=%v)", marker, err)
	}
}
