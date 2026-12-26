package proxy

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"qing/core/internal/certmgr"
	"qing/core/internal/testutil"
)

func TestInterceptorsPersistence_EnvelopeAndLegacy(t *testing.T) {
	s := extTestServer(t)

	// 1. SetExtRules then SetExtConfig must preserve rules on disk.
	rules := []*ExtRule{{
		ID: "r1", Kind: ExtKindScript, Enabled: true, Name: "demo",
		URL: "http://example.com/*", Script: "demo.py", Phase: "both",
	}}
	s.SetExtRules(rules)
	s.SetExtConfig(&ExtConfig{
		ScriptEnabled: true,
		MirrorEnabled: false,
		ScriptFolders: []string{"API"},
		ScriptEnv:     ScriptEnv{Python: "", TimeoutSec: 15},
	})

	data, err := os.ReadFile(s.extFilePath())
	if err != nil {
		t.Fatalf("read interceptors.json: %v", err)
	}
	var env struct {
		Config ExtConfig `json:"config"`
		Rules  []ExtRule `json:"rules"`
	}
	if err := json.Unmarshal(data, &env); err != nil {
		t.Fatalf("unmarshal envelope: %v", err)
	}
	if !env.Config.ScriptEnabled || env.Config.ScriptEnv.TimeoutSec != 15 || len(env.Rules) != 1 || env.Rules[0].ID != "r1" {
		t.Fatalf("unexpected envelope after SetExtConfig: %+v", env)
	}

	// Reload on a fresh server instance in the same cwd.
	s2 := New("127.0.0.1:0", nil)
	t.Cleanup(s2.CloseScriptWorkers)
	gotRules := s2.LoadExtRules()
	gotCfg := s2.LoadExtConfig()
	if len(gotRules) != 1 || gotRules[0].ID != "r1" {
		t.Fatalf("reloaded rules mismatch: %+v", gotRules)
	}
	if !gotCfg.ScriptEnabled || gotCfg.ScriptEnv.TimeoutSec != 15 {
		t.Fatalf("reloaded cfg mismatch: %+v", gotCfg)
	}

	// 2. Updating rules must preserve config on disk.
	s2.SetExtRules([]*ExtRule{
		{ID: "r1", Kind: ExtKindScript, Enabled: true, URL: "http://a/*", Script: "a.py"},
		{ID: "r2", Kind: ExtKindMirror, Enabled: false, URL: "http://b/*", Target: "http://c"},
	})
	s3 := New("127.0.0.1:0", nil)
	t.Cleanup(s3.CloseScriptWorkers)
	if len(s3.LoadExtRules()) != 2 {
		t.Fatalf("expected 2 rules after SetExtRules")
	}
	if c := s3.LoadExtConfig(); !c.ScriptEnabled || c.ScriptEnv.TimeoutSec != 15 {
		t.Fatalf("SetExtRules wiped config: %+v", c)
	}

	// 3. Legacy flat ExtConfig object.
	flat := `{"mirrorEnabled":true,"scriptEnabled":false,"mirrorFolders":["M"],"scriptFolders":[]}`
	if err := os.WriteFile(s.extFilePath(), []byte(flat), 0o644); err != nil {
		t.Fatal(err)
	}
	s4 := New("127.0.0.1:0", nil)
	t.Cleanup(s4.CloseScriptWorkers)
	if c := s4.LoadExtConfig(); !c.MirrorEnabled || c.ScriptEnabled || len(c.MirrorFolders) != 1 {
		t.Fatalf("legacy flat ExtConfig failed: %+v", c)
	}
	if rs := s4.LoadExtRules(); len(rs) != 0 {
		t.Fatalf("legacy flat ExtConfig should yield empty rules, got %d", len(rs))
	}

	// 4. Legacy top-level array of ExtRule.
	arr := `[{"id":"legacy1","kind":"script","enabled":true,"url":"http://x/*","script":"x.py"}]`
	if err := os.WriteFile(s.extFilePath(), []byte(arr), 0o644); err != nil {
		t.Fatal(err)
	}
	s5 := New("127.0.0.1:0", nil)
	t.Cleanup(s5.CloseScriptWorkers)
	if rs := s5.LoadExtRules(); len(rs) != 1 || rs[0].ID != "legacy1" {
		t.Fatalf("legacy array rules failed: %+v", rs)
	}
	if c := s5.LoadExtConfig(); c.ScriptEnabled || c.MirrorEnabled {
		t.Fatalf("legacy array config should stay default off: %+v", c)
	}
}

func TestResolvePythonAndTimeout(t *testing.T) {
	resolved, ver, errText := ResolvePython("")
	if resolved == "" || errText != "" {
		t.Skip("no python available: " + errText)
	}
	if !strings.Contains(strings.ToLower(ver), "python") {
		t.Fatalf("unexpected python version string: %q", ver)
	}

	// Custom absolute path works.
	r2, v2, e2 := ResolvePython(resolved)
	if e2 != "" || r2 != resolved || v2 == "" {
		t.Fatalf("ResolvePython(%q) = (%q,%q,%q)", resolved, r2, v2, e2)
	}

	// Missing path returns error.
	if _, _, e := ResolvePython(filepath.Join(t.TempDir(), "no-such-python")); e == "" {
		t.Fatal("expected error for missing python path")
	}

	// Directory returns error.
	if _, _, e := ResolvePython(t.TempDir()); e == "" {
		t.Fatal("expected error for directory python path")
	}

	// Timeout precedence: s.scriptLimit > ScriptEnv.TimeoutSec (clamped 1..60) > 8s.
	s := extTestServer(t)
	if got := s.scriptTimeoutValue(); got != 8*time.Second {
		t.Fatalf("default timeout = %v, want 8s", got)
	}
	s.SetExtConfig(&ExtConfig{ScriptEnv: ScriptEnv{TimeoutSec: 25}})
	if got := s.scriptTimeoutValue(); got != 25*time.Second {
		t.Fatalf("env timeout = %v, want 25s", got)
	}
	s.SetExtConfig(&ExtConfig{ScriptEnv: ScriptEnv{TimeoutSec: 999}})
	if got := s.scriptTimeoutValue(); got != 60*time.Second {
		t.Fatalf("clamped max timeout = %v, want 60s", got)
	}
	s.scriptLimit = 250 * time.Millisecond
	if got := s.scriptTimeoutValue(); got != 250*time.Millisecond {
		t.Fatalf("scriptLimit override = %v, want 250ms", got)
	}
}

func TestScriptEngine_MitmproxyFeatures(t *testing.T) {
	script := writePy(t, `
import json
from mitmproxy import http, ctx

def request(flow: http.HTTPFlow):
    # Query mutation synced to path & url
    assert flow.request.query["a"] == "1"
    flow.request.query["b"] = "2"
    flow.request.query["sig"] = "xyz"

    # URL host mutation
    flow.request.host = "newhost.local"
    flow.request.port = 8443

    # Multi-value headers
    flow.request.headers.add("X-Multi", "v1")
    flow.request.headers.add("x-multi", "v2")
    assert flow.request.headers.get_all("X-Multi") == ["v1", "v2"]

    # Metadata passed to response phase
    flow.metadata["trace"] = "meta-ok"

    # Logging via print and ctx.log
    print("hello from print")
    ctx.log.info("req mutated for %s", flow.request.host)

    # Clear body to empty bytes
    flow.request.content = b""

def response(flow: http.HTTPFlow):
    # Full request + metadata visible in response phase
    assert flow.metadata.get("trace") == "meta-ok"
    assert flow.request.host == "newhost.local"
    data = flow.response.json()
    data["echo_trace"] = flow.metadata["trace"]
    flow.response.set_text(json.dumps(data))
    flow.response.headers["X-Resp-Done"] = "1"
    ctx.log.warn("resp mutated")
`)

	s := extTestServer(t)
	s.SetExtConfig(&ExtConfig{ScriptEnabled: true})
	s.SetExtRules([]*ExtRule{{
		ID: "feat", Kind: ExtKindScript, Enabled: true, Name: "feat-rule",
		URL: "http://*.local*", Script: script, Phase: "both",
	}})

	logCh, unsub := s.SubscribeScriptLogs()
	defer unsub()

	f := makeFlow("f-1", "POST", "http://old.local/api/items?a=1")
	req, _ := http.NewRequest("POST", f.URL, nil)
	req.Host = "old.local"
	reqRes := s.ApplyScriptRequest(f, req, []byte("initial-body"), true)
	if reqRes.Killed || reqRes.MockResp != nil {
		t.Fatalf("unexpected kill/mock: %+v", reqRes)
	}
	if len(reqRes.Body) != 0 || req.ContentLength != 0 {
		t.Fatalf("expected body cleared to empty, got %q len=%d", reqRes.Body, req.ContentLength)
	}
	if req.Host != "newhost.local:8443" {
		t.Fatalf("expected req.Host updated to newhost.local:8443, got %q", req.Host)
	}
	if req.URL.Query().Get("b") != "2" || req.URL.Query().Get("sig") != "xyz" {
		t.Fatalf("query mutations missing in url: %s", req.URL.String())
	}
	if vals := req.Header.Values("X-Multi"); len(vals) != 2 || vals[0] != "v1" || vals[1] != "v2" {
		t.Fatalf("multi-header lost: %v", vals)
	}

	resp := &http.Response{StatusCode: 200, Status: "200 OK", Header: http.Header{"Content-Type": {"application/json"}}}
	respRes := s.ApplyScriptResponse(f, resp, []byte(`{"ok":true}`), true)
	if respRes.Killed {
		t.Fatal("unexpected kill in response")
	}
	var got map[string]any
	if err := json.Unmarshal(respRes.Body, &got); err != nil {
		t.Fatalf("unmarshal response body: %v (%q)", err, string(respRes.Body))
	}
	if got["echo_trace"] != "meta-ok" {
		t.Fatalf("metadata not passed through: %+v", got)
	}
	if resp.Header.Get("X-Resp-Done") != "1" {
		t.Fatalf("missing response header")
	}

	// Verify log hub + subscriber captured both entries with stdout + ctx.log.
	logs := s.ScriptLogs("feat", 10)
	if len(logs) != 2 {
		t.Fatalf("expected 2 script logs, got %d: %+v", len(logs), logs)
	}
	joined0 := strings.Join(logs[0].Logs, "\n")
	if !strings.Contains(joined0, "hello from print") || !strings.Contains(joined0, "[INFO] req mutated") {
		t.Fatalf("missing captured logs: %v", logs[0].Logs)
	}
	joined1 := strings.Join(logs[1].Logs, "\n")
	if !strings.Contains(joined1, "[WARN] resp mutated") {
		t.Fatalf("missing captured response logs: %v", logs[1].Logs)
	}

	select {
	case ev := <-logCh:
		if ev.RuleID != "feat" || ev.Phase != "request" {
			t.Fatalf("unexpected subscriber event: %+v", ev)
		}
	case <-time.After(testutil.RelaxUpper(time.Second)):
		t.Fatal("timed out waiting for subscriber log event")
	}

	s.ClearScriptLogs("feat")
	if got := s.ScriptLogs("feat", 10); len(got) != 0 {
		t.Fatalf("expected logs cleared, got %d", len(got))
	}
}

func TestScriptEngine_AddonStateRetentionAndHookCache(t *testing.T) {
	script := writePy(t, `
class Counter:
    def __init__(self):
        self.count = 0
    def request(self, flow):
        self.count += 1
        flow.request.headers["X-Count"] = str(self.count)

addons = [Counter()]
`)
	s := extTestServer(t)
	s.SetExtConfig(&ExtConfig{ScriptEnabled: true})
	s.SetExtRules([]*ExtRule{{
		ID: "cnt", Kind: ExtKindScript, Enabled: true,
		URL: "http://a.com/*", Script: script, Phase: "both",
	}})

	for i := 1; i <= 3; i++ {
		f := makeFlow(fmt.Sprintf("f-%d", i), "GET", "http://a.com/x")
		req, _ := http.NewRequest("GET", f.URL, nil)
		s.ApplyScriptRequest(f, req, nil, true)
		if got := req.Header.Get("X-Count"); got != fmt.Sprintf("%d", i) {
			t.Fatalf("call %d: X-Count = %q, want %d", i, got, i)
		}
	}

	// Hook cache must now know script has NO response() hook!
	f := makeFlow("f-check", "GET", "http://a.com/x")
	if !s.HasScriptRule(f, phaseRequest) {
		t.Fatal("expected HasScriptRule(request) == true")
	}
	if s.HasScriptRule(f, phaseResponse) {
		t.Fatal("expected HasScriptRule(response) == false when script only defines request()")
	}

	// Hot reload: edit file to add response() hook and bump mtime so hook cache invalidates.
	time.Sleep(20 * time.Millisecond)
	newSrc := `
def request(flow):
    flow.request.headers["X-V"] = "2"

def response(flow):
    flow.response.headers["X-Resp-V"] = "2"
`
	if err := os.WriteFile(script, []byte(newSrc), 0o644); err != nil {
		t.Fatal(err)
	}
	future := time.Now().Add(2 * time.Second)
	_ = os.Chtimes(script, future, future)

	if !s.HasScriptRule(f, phaseResponse) {
		t.Fatal("expected HasScriptRule(response) == true after hot reload")
	}
	req2, _ := http.NewRequest("GET", f.URL, nil)
	s.ApplyScriptRequest(f, req2, nil, true)
	if req2.Header.Get("X-V") != "2" {
		t.Fatalf("hot reload did not apply request v2: %v", req2.Header)
	}
	resp2 := &http.Response{StatusCode: 200, Status: "200 OK", Header: http.Header{}}
	s.ApplyScriptResponse(f, resp2, []byte("ok"), true)
	if resp2.Header.Get("X-Resp-V") != "2" {
		t.Fatalf("hot reload did not apply response v2: %v", resp2.Header)
	}
}

func TestScriptEngine_MockKillAndTimeoutRecovery(t *testing.T) {
	mockScript := writePy(t, `
from mitmproxy import http
def request(flow):
    flow.response = http.Response.make(201, b'{"mocked":true}', {"Content-Type": "application/json"})
`)
	nextScript := writePy(t, `
def request(flow):
    flow.request.headers["X-Should-Not-Run"] = "1"
`)
	s := extTestServer(t)
	s.SetExtConfig(&ExtConfig{ScriptEnabled: true})
	s.SetExtRules([]*ExtRule{
		{ID: "mock1", Kind: ExtKindScript, Enabled: true, URL: "http://mock.test/*", Script: mockScript, Phase: "request"},
		{ID: "after", Kind: ExtKindScript, Enabled: true, URL: "http://mock.test/*", Script: nextScript, Phase: "request"},
	})

	// End-to-end HTTP proxy check: upstream must NOT be contacted on mock!
	var upstreamHits atomic.Int32
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		w.WriteHeader(200)
		_, _ = w.Write([]byte("upstream"))
	}))
	defer up.Close()

	// Point rule to upstream URL directly and route through Proxy server handler.
	s.SetExtRules([]*ExtRule{
		{ID: "mock1", Kind: ExtKindScript, Enabled: true, URL: up.URL + "/*", Script: mockScript, Phase: "request"},
		{ID: "after", Kind: ExtKindScript, Enabled: true, URL: up.URL + "/*", Script: nextScript, Phase: "request"},
	})

	proxySrv := httptest.NewServer(http.HandlerFunc(s.handle))
	defer proxySrv.Close()
	proxyURL, _ := url.Parse(proxySrv.URL)
	client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(proxyURL)}}

	resp, err := client.Get(up.URL + "/hello")
	if err != nil {
		t.Fatalf("proxy mock request failed: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != 201 || string(body) != `{"mocked":true}` {
		t.Fatalf("mock response mismatch: code=%d body=%q", resp.StatusCode, string(body))
	}
	if upstreamHits.Load() != 0 {
		t.Fatalf("upstream should NOT be hit on mock, got %d hits", upstreamHits.Load())
	}

	// Kill in request phase aborts connection without contacting upstream.
	killScript := writePy(t, `
def request(flow):
    flow.kill()
`)
	s.SetExtRules([]*ExtRule{
		{ID: "kill1", Kind: ExtKindScript, Enabled: true, URL: up.URL + "/kill*", Script: killScript, Phase: "request"},
	})
	if r, err := client.Get(up.URL + "/killme"); err == nil {
		_ = r.Body.Close()
		t.Fatalf("expected killed request to fail, got status %d", r.StatusCode)
	}
	if upstreamHits.Load() != 0 {
		t.Fatalf("upstream should NOT be hit on killed request, got %d hits", upstreamHits.Load())
	}

	// Timeout hard-kill + worker recovery: slow script fails, immediate next call succeeds!
	slowScript := writePy(t, `
import time
def request(flow):
    if "slow" in flow.request.path:
        time.sleep(5)
    flow.request.headers["X-Recovered"] = "yes"
`)
	s.scriptLimit = 250 * time.Millisecond
	s.SetExtRules([]*ExtRule{
		{ID: "slow", Kind: ExtKindScript, Enabled: true, URL: "http://rec.test/*", Script: slowScript, Phase: "request"},
	})
	fSlow := makeFlow("fs", "GET", "http://rec.test/slow")
	reqSlow, _ := http.NewRequest("GET", fSlow.URL, nil)
	start := time.Now()
	s.ApplyScriptRequest(fSlow, reqSlow, nil, true)
	if elapsed := time.Since(start); elapsed > testutil.RelaxSlack(250*time.Millisecond, 1500*time.Millisecond) {
		t.Fatalf("timeout took too long to kill worker: %v", elapsed)
	}
	s.scriptLimit = 5 * time.Second
	fFast := makeFlow("ff", "GET", "http://rec.test/fast")
	reqFast, _ := http.NewRequest("GET", fFast.URL, nil)
	s.ApplyScriptRequest(fFast, reqFast, nil, true)
	if reqFast.Header.Get("X-Recovered") != "yes" {
		t.Fatalf("worker pool did not recover after timeout kill: notes=%v", fFast.Notes)
	}
}

func TestScriptEngine_BinaryGzipAndStreamingResponse(t *testing.T) {
	binPayload := []byte{0x00, 0x01, 0x02, 0xff, 0xfe, 0x80, 0x7f, 0x10}
	var gzBuf bytes.Buffer
	gw := gzip.NewWriter(&gzBuf)
	_, _ = gw.Write(binPayload)
	_ = gw.Close()
	gzBytes := gzBuf.Bytes()

	script := writePy(t, `
def response(flow):
    assert flow.response.content == bytes([0x00, 0x01, 0x02, 0xff, 0xfe, 0x80, 0x7f, 0x10]), repr(flow.response.content)
    flow.response.content = b"\xde\xad\xbe\xef"
    flow.response.headers["X-Bin"] = "ok"
`)
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Encoding", "gzip")
		w.Header().Set("Content-Length", fmt.Sprintf("%d", len(gzBytes)))
		w.WriteHeader(200)
		_, _ = w.Write(gzBytes)
	}))
	defer up.Close()

	s := extTestServer(t)
	s.SetExtConfig(&ExtConfig{ScriptEnabled: true})
	s.SetExtRules([]*ExtRule{{
		ID: "bin", Kind: ExtKindScript, Enabled: true,
		URL: up.URL + "/*", Script: script, Phase: "response",
	}})
	proxySrv := httptest.NewServer(http.HandlerFunc(s.handle))
	defer proxySrv.Close()
	proxyURL, _ := url.Parse(proxySrv.URL)
	client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(proxyURL), DisableCompression: true}}

	resp, err := client.Get(up.URL + "/bin")
	if err != nil {
		t.Fatalf("proxy binary request failed: %v", err)
	}
	got, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if !bytes.Equal(got, []byte{0xde, 0xad, 0xbe, 0xef}) {
		t.Fatalf("binary body mismatch: %x", got)
	}
	if resp.Header.Get("X-Bin") != "ok" {
		t.Fatalf("missing X-Bin header: %v", resp.Header)
	}

	// Streaming response (bodyComplete=false): header/status mutate + body mutation note.
	streamScript := writePy(t, `
def response(flow):
    flow.response.status_code = 202
    flow.response.headers["X-Stream"] = "edited"
    flow.response.content = b"ignored"
`)
	s.SetExtRules([]*ExtRule{{
		ID: "st", Kind: ExtKindScript, Enabled: true,
		URL: "http://stream.test/*", Script: streamScript, Phase: "response",
	}})
	f := makeFlow("fs", "GET", "http://stream.test/sse")
	sresp := &http.Response{StatusCode: 200, Status: "200 OK", Header: http.Header{}}
	res := s.ApplyScriptResponse(f, sresp, nil, false)
	if res.Killed || sresp.StatusCode != 202 || sresp.Header.Get("X-Stream") != "edited" {
		t.Fatalf("streaming header/status mutation failed: code=%d hdr=%v killed=%v", sresp.StatusCode, sresp.Header, res.Killed)
	}
	foundNote := false
	for _, n := range f.Notes {
		if strings.Contains(n, "流式") {
			foundNote = true
		}
	}
	if !foundNote {
		t.Fatalf("expected streaming body skip note, got %v", f.Notes)
	}
}

func TestDryRunScript(t *testing.T) {
	s := extTestServer(t)
	if r, _, e := ResolvePython(""); r == "" || e != "" {
		t.Skip("no python available: " + e)
	}

	res := s.DryRunScript(ScriptDryRunRequest{
		RuleID:   "dry1",
		RuleName: "dry-demo",
		Phase:    "both",
		Code: `
from mitmproxy import ctx
def request(flow):
    flow.request.headers["X-Dry"] = "yes"
    flow.metadata["from_req"] = 42
    print("dry req log")
def response(flow):
    flow.response.status_code = 201
    flow.response.set_text(flow.response.text + "!" + str(flow.metadata["from_req"]))
    ctx.log.info("dry resp log")
`,
		Sample: ScriptDryRunSample{
			Method:     "GET",
			URL:        "https://example.com/hello",
			StatusCode: 200,
			RespBody:   "world",
		},
	})
	if res.Action != "modified" || res.Error != "" {
		t.Fatalf("unexpected dryrun result: %+v", res)
	}
	if res.RespAfter == nil || res.RespAfter.StatusCode != 201 || res.RespAfter.Body != "world!42" {
		t.Fatalf("unexpected RespAfter: %+v", res.RespAfter)
	}
	if res.Metadata["from_req"] != float64(42) {
		t.Fatalf("unexpected metadata: %+v", res.Metadata)
	}
	logs := s.ScriptLogs("dry1", 10)
	if len(logs) != 1 || !logs[0].DryRun || logs[0].Phase != "dryrun" {
		t.Fatalf("expected 1 dryrun log entry, got %+v", logs)
	}

	// Error case surfaces traceback cleanly.
	errRes := s.DryRunScript(ScriptDryRunRequest{
		Code:   "def request(flow):\n    raise RuntimeError('boom')\n",
		Phase:  "request",
		Sample: ScriptDryRunSample{Method: "GET", URL: "https://example.com/err"},
	})
	if errRes.Action != "error" || !strings.Contains(errRes.Error, "boom") {
		t.Fatalf("expected error traceback with 'boom', got %+v", errRes)
	}
}

func TestScriptLogHub_RingBufferCap(t *testing.T) {
	s := extTestServer(t)
	for i := 0; i < 600; i++ {
		s.recordScriptLog(ScriptLogEntry{RuleID: "r", Phase: "request", Action: "noop"})
	}
	all := s.ScriptLogs("", 500)
	if len(all) != 500 {
		t.Fatalf("expected ring buffer cap 500, got %d", len(all))
	}
	if all[0].ID != 101 || all[len(all)-1].ID != 600 {
		t.Fatalf("unexpected ID range: %d..%d", all[0].ID, all[len(all)-1].ID)
	}
}

func TestScriptEngine_GetTextStrictAndNonStrict(t *testing.T) {
	s := extTestServer(t)
	if r, _, e := ResolvePython(""); r == "" || e != "" {
		t.Skip("no python available: " + e)
	}
	res := s.DryRunScript(ScriptDryRunRequest{
		Phase: "both",
		Code: `
def request(flow):
    assert flow.request.get_text(strict=True) == "hello"
    flow.request.content = b"\xff\xfe"
    assert "\ufffd" in flow.request.get_text(strict=False)
    try:
        flow.request.get_text(strict=True)
        raise AssertionError("expected UnicodeDecodeError")
    except UnicodeDecodeError:
        pass
    flow.request.headers["X-GetText"] = "ok"

def response(flow):
    assert flow.response.get_text(strict=False, default="empty") == "empty"
    flow.response.set_text("filled")
`,
		Sample: ScriptDryRunSample{
			Method:     "POST",
			URL:        "https://example.com/gt",
			Body:       "hello",
			StatusCode: 200,
			RespBody:   "",
		},
	})
	if res.Action != "modified" || res.Error != "" {
		t.Fatalf("get_text test failed: %+v", res)
	}
	if res.RespAfter == nil || res.RespAfter.Body != "filled" {
		t.Fatalf("expected response body 'filled', got %+v", res.RespAfter)
	}
}

func TestScriptEngine_ConcurrentPoolRaceFree(t *testing.T) {
	script := writePy(t, `
def request(flow):
    flow.request.headers["X-Race"] = "ok"
`)
	s := extTestServer(t)
	s.SetExtConfig(&ExtConfig{ScriptEnabled: true})
	s.SetExtRules([]*ExtRule{{
		ID: "race", Kind: ExtKindScript, Enabled: true,
		URL: "http://race.test/*", Script: script, Phase: "both",
	}})
	done := make(chan struct{}, 8)
	for i := 0; i < 8; i++ {
		go func(idx int) {
			defer func() { done <- struct{}{} }()
			f := makeFlow(fmt.Sprintf("r-%d", idx), "GET", "http://race.test/x")
			_ = s.HasScriptRule(f, phaseResponse)
			req, _ := http.NewRequest("GET", f.URL, nil)
			_ = s.ApplyScriptRequest(f, req, nil, true)
			resp := &http.Response{StatusCode: 200, Status: "200 OK", Header: http.Header{}}
			_ = s.ApplyScriptResponse(f, resp, []byte{}, true)
		}(i)
	}
	for i := 0; i < 8; i++ {
		<-done
	}
}

func TestScriptBaseDir_Resolution(t *testing.T) {
	baseDir := t.TempDir()
	certDir := filepath.Join(baseDir, "certs")
	cm, err := certmgr.NewManager(certDir)
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	s := New("127.0.0.1:0", cm)

	// Unset scriptBaseDir falls back to filepath.Dir(extFilePath()).
	wantUnset := filepath.Join(certDir, "scripts", "a.py")
	if got := s.resolveScriptPath("scripts/a.py"); got != wantUnset {
		t.Fatalf("unset base: got %q, want %q", got, wantUnset)
	}

	// Empty and absolute paths pass through.
	if got := s.resolveScriptPath("   "); got != "" {
		t.Fatalf("empty: got %q, want empty", got)
	}
	absTarget := filepath.Join(baseDir, "abs.py")
	if got := s.resolveScriptPath(absTarget); got != absTarget {
		t.Fatalf("abs: got %q, want %q", got, absTarget)
	}

	// With scriptBaseDir set, missing files resolve to canonical <baseDir>/...
	s.SetScriptBaseDir("  " + baseDir + "  ")
	wantCanonical := filepath.Join(baseDir, "scripts", "only_base.py")
	if got := s.resolveScriptPath("scripts/only_base.py"); got != wantCanonical {
		t.Fatalf("missing canonical: got %q, want %q", got, wantCanonical)
	}

	// Legacy file only under certs dir falls back to certs dir.
	legacyFile := filepath.Join(certDir, "scripts", "legacy.py")
	if err := os.MkdirAll(filepath.Dir(legacyFile), 0o755); err != nil {
		t.Fatalf("mkdir legacy: %v", err)
	}
	if err := os.WriteFile(legacyFile, []byte("pass\n"), 0o644); err != nil {
		t.Fatalf("write legacy: %v", err)
	}
	if got := s.resolveScriptPath("scripts/legacy.py"); got != legacyFile {
		t.Fatalf("legacy fallback: got %q, want %q", got, legacyFile)
	}

	// Canonical file takes precedence over legacy certs copy.
	canonFile := filepath.Join(baseDir, "scripts", "both.py")
	legacyBoth := filepath.Join(certDir, "scripts", "both.py")
	if err := os.MkdirAll(filepath.Dir(canonFile), 0o755); err != nil {
		t.Fatalf("mkdir canon: %v", err)
	}
	if err := os.WriteFile(canonFile, []byte("pass\n"), 0o644); err != nil {
		t.Fatalf("write canon: %v", err)
	}
	if err := os.WriteFile(legacyBoth, []byte("pass\n"), 0o644); err != nil {
		t.Fatalf("write legacyBoth: %v", err)
	}
	if got := s.resolveScriptPath("scripts/both.py"); got != canonFile {
		t.Fatalf("canonical precedence: got %q, want %q", got, canonFile)
	}
}

func TestScriptEngine_FlowScriptLogs(t *testing.T) {
	noopPrintScript := writePy(t, `
from mitmproxy import ctx

def request(flow):
    print("req stdout hello")
    ctx.log.info("req ctx info %s", flow.request.path)

def response(flow):
    print("resp stdout line")
    ctx.log.warn("resp warn msg")
`)
	silentScript := writePy(t, `
def request(flow):
    flow.request.headers["X-Silent"] = "1"

def response(flow):
    pass
`)
	failScript := writePy(t, `
import sys
from mitmproxy import ctx

def request(flow):
    print("before crash")
    ctx.log.error("about to fail")
    raise RuntimeError("boom-traceback-marker")

def response(flow):
    print("resp before crash")
    raise ValueError("resp-boom-marker")
`)

	s := extTestServer(t)
	s.SetExtConfig(&ExtConfig{ScriptEnabled: true})

	// (a) noop script with print / ctx.log attaches Flow.ScriptLogs and does NOT pollute InterceptorHits.
	s.SetExtRules([]*ExtRule{{
		ID: "noop-log", Kind: ExtKindScript, Enabled: true, Name: "noop-logger",
		URL: "http://log.test/*", Script: noopPrintScript, Phase: "both",
	}})
	fNoop := makeFlow("fl-noop", "GET", "http://log.test/ping")
	reqNoop, _ := http.NewRequest("GET", fNoop.URL, nil)
	s.ApplyScriptRequest(fNoop, reqNoop, nil, true)
	respNoop := &http.Response{StatusCode: 200, Status: "200 OK", Header: http.Header{}}
	s.ApplyScriptResponse(fNoop, respNoop, []byte("ok"), true)

	if len(fNoop.InterceptorHits) != 0 || len(fNoop.Interceptors) != 0 {
		t.Fatalf("noop script must not pollute InterceptorHits/Interceptors: hits=%+v itc=%+v", fNoop.InterceptorHits, fNoop.Interceptors)
	}
	if len(fNoop.ScriptLogs) != 2 {
		t.Fatalf("expected 2 Flow.ScriptLogs entries (request+response), got %d: %+v", len(fNoop.ScriptLogs), fNoop.ScriptLogs)
	}
	if fNoop.ScriptLogs[0].RuleID != "noop-log" || fNoop.ScriptLogs[0].RuleName != "noop-logger" ||
		fNoop.ScriptLogs[0].Phase != phaseRequest || fNoop.ScriptLogs[0].Action != "noop" || fNoop.ScriptLogs[0].TimeMs == 0 {
		t.Fatalf("unexpected request ScriptLog entry: %+v", fNoop.ScriptLogs[0])
	}
	reqJoined := strings.Join(fNoop.ScriptLogs[0].Logs, "\n")
	if !strings.Contains(reqJoined, "req stdout hello") || !strings.Contains(reqJoined, "[INFO] req ctx info /ping") {
		t.Fatalf("missing request logs: %+v", fNoop.ScriptLogs[0].Logs)
	}
	if fNoop.ScriptLogs[1].Phase != phaseResponse || fNoop.ScriptLogs[1].Action != "noop" {
		t.Fatalf("unexpected response ScriptLog entry: %+v", fNoop.ScriptLogs[1])
	}
	respJoined := strings.Join(fNoop.ScriptLogs[1].Logs, "\n")
	if !strings.Contains(respJoined, "resp stdout line") || !strings.Contains(respJoined, "[WARN] resp warn msg") {
		t.Fatalf("missing response logs: %+v", fNoop.ScriptLogs[1].Logs)
	}

	// Summary() strips ScriptLogs; FlowByID() deep-copies and preserves ScriptLogs.
	s.publish(fNoop)
	if sum := fNoop.Summary(); len(sum.ScriptLogs) != 0 {
		t.Fatalf("Summary() must strip ScriptLogs, got %+v", sum.ScriptLogs)
	}
	gotByID := s.FlowByID(fNoop.ID)
	if gotByID == nil || len(gotByID.ScriptLogs) != 2 {
		t.Fatalf("FlowByID must preserve ScriptLogs: %+v", gotByID)
	}
	gotByID.ScriptLogs[0].Logs[0] = "mutated"
	if fNoop.ScriptLogs[0].Logs[0] == "mutated" {
		t.Fatal("cloneFlow did not deep-copy Flow.ScriptLogs[i].Logs")
	}

	// (b) silent script (0 logs, no error) does NOT attach Flow.ScriptLogs.
	s.SetExtRules([]*ExtRule{{
		ID: "silent", Kind: ExtKindScript, Enabled: true, Name: "silent-rule",
		URL: "http://silent.test/*", Script: silentScript, Phase: "both",
	}})
	fSilent := makeFlow("fl-silent", "GET", "http://silent.test/ok")
	reqSilent, _ := http.NewRequest("GET", fSilent.URL, nil)
	s.ApplyScriptRequest(fSilent, reqSilent, nil, true)
	respSilent := &http.Response{StatusCode: 200, Status: "200 OK", Header: http.Header{}}
	s.ApplyScriptResponse(fSilent, respSilent, []byte("ok"), true)

	if len(fSilent.ScriptLogs) != 0 {
		t.Fatalf("silent script must not attach Flow.ScriptLogs, got %+v", fSilent.ScriptLogs)
	}
	if reqSilent.Header.Get("X-Silent") != "1" {
		t.Fatalf("silent script did not run")
	}

	// (c) failing script attaches full Logs + Error to Flow.ScriptLogs and keeps Flow.Notes.
	s.SetExtRules([]*ExtRule{{
		ID: "fail", Kind: ExtKindScript, Enabled: true, Name: "crash-rule",
		URL: "http://fail.test/*", Script: failScript, Phase: "both",
	}})
	fFail := makeFlow("fl-fail", "GET", "http://fail.test/boom")
	reqFail, _ := http.NewRequest("GET", fFail.URL, nil)
	s.ApplyScriptRequest(fFail, reqFail, nil, true)
	respFail := &http.Response{StatusCode: 200, Status: "200 OK", Header: http.Header{}}
	s.ApplyScriptResponse(fFail, respFail, []byte("ok"), true)

	if len(fFail.ScriptLogs) != 2 {
		t.Fatalf("expected 2 failing Flow.ScriptLogs entries, got %d: %+v", len(fFail.ScriptLogs), fFail.ScriptLogs)
	}
	if fFail.ScriptLogs[0].Action != "error" || fFail.ScriptLogs[0].Phase != phaseRequest ||
		!strings.Contains(fFail.ScriptLogs[0].Error, "boom-traceback-marker") {
		t.Fatalf("unexpected failing request ScriptLog: %+v", fFail.ScriptLogs[0])
	}
	if !strings.Contains(strings.Join(fFail.ScriptLogs[0].Logs, "\n"), "before crash") {
		t.Fatalf("failing request ScriptLog missing logs: %+v", fFail.ScriptLogs[0].Logs)
	}
	if fFail.ScriptLogs[1].Action != "error" || fFail.ScriptLogs[1].Phase != phaseResponse ||
		!strings.Contains(fFail.ScriptLogs[1].Error, "resp-boom-marker") {
		t.Fatalf("unexpected failing response ScriptLog: %+v", fFail.ScriptLogs[1])
	}
	if !strings.Contains(strings.Join(fFail.ScriptLogs[1].Logs, "\n"), "resp before crash") {
		t.Fatalf("failing response ScriptLog missing logs: %+v", fFail.ScriptLogs[1].Logs)
	}
	if len(fFail.Notes) < 2 {
		t.Fatalf("expected Flow.Notes preserved for failing scripts, got %+v", fFail.Notes)
	}

	// (d) addScriptLog respects per-flow entry cap and clones Logs.
	fCap := makeFlow("fl-cap", "GET", "http://cap.test/")
	srcLogs := []string{"line-1"}
	fCap.addScriptLog(FlowScriptLog{Phase: phaseRequest, Action: "noop", Logs: srcLogs})
	srcLogs[0] = "changed"
	if fCap.ScriptLogs[0].Logs[0] != "line-1" {
		t.Fatal("addScriptLog did not clone entry.Logs")
	}
	for i := 0; i < maxFlowScriptLogs+10; i++ {
		fCap.addScriptLog(FlowScriptLog{Phase: phaseRequest, Action: "noop", Logs: []string{"x"}})
	}
	if len(fCap.ScriptLogs) != maxFlowScriptLogs {
		t.Fatalf("expected ScriptLogs capped at %d, got %d", maxFlowScriptLogs, len(fCap.ScriptLogs))
	}
}

func TestScriptEngine_LogCaptureFormattingAndChronologicalOrder(t *testing.T) {
	s := extTestServer(t)
	if r, _, e := ResolvePython(""); r == "" || e != "" {
		t.Skip("no python available: " + e)
	}

	t.Run("multiline ctx.log preserves single entry without repeating level", func(t *testing.T) {
		res := s.DryRunScript(ScriptDryRunRequest{
			Phase: "request",
			Code: `
import json
from mitmproxy import ctx

def request(flow):
    obj = {"id": 1, "nested": {"ok": True, "items": [1, 2]}}
    ctx.log.info("patched\n" + json.dumps(obj, indent=2))
`,
			Sample: ScriptDryRunSample{Method: "GET", URL: "https://example.com/ml"},
		})
		if res.Error != "" {
			t.Fatalf("unexpected error: %s", res.Error)
		}
		if len(res.Logs) != 1 {
			t.Fatalf("expected 1 log entry, got %d: %#v", len(res.Logs), res.Logs)
		}
		entry := res.Logs[0]
		if !strings.HasPrefix(entry, "[INFO] patched\n") {
			t.Fatalf("expected entry starting with '[INFO] patched\\n', got %q", entry)
		}
		if count := strings.Count(entry, "[INFO]"); count != 1 {
			t.Fatalf("expected '[INFO]' once, got %d in %q", count, entry)
		}
		jsonPart := strings.TrimPrefix(entry, "[INFO] patched\n")
		var parsed map[string]any
		if err := json.Unmarshal([]byte(jsonPart), &parsed); err != nil {
			t.Fatalf("multiline JSON payload should parse cleanly: %v (%q)", err, jsonPart)
		}
		if parsed["id"] != float64(1) {
			t.Fatalf("unexpected parsed JSON: %+v", parsed)
		}
	})

	t.Run("ctx.log dict/list JSON serialization and non-serializable fallback", func(t *testing.T) {
		res := s.DryRunScript(ScriptDryRunRequest{
			Phase: "request",
			Code: `
from mitmproxy import ctx

class CustomObj:
    def __repr__(self):
        return "<CustomObj>"

def request(flow):
    ctx.log.info({"a": 1, "b": [True, None]})
    ctx.log.info([1, "中文", False])
    ctx.log.info("prefix", {"k": "v"})
    ctx.log.info("formatted %s=%d", "x", 9)
    ctx.log.info({"bad_set": {1, 2}, "obj": CustomObj()})
    ctx.log.info({1, 2})
    circ = {}
    circ["self"] = circ
    ctx.log.info(circ)
    ctx.log.info("bad_arg", [CustomObj()])
`,
			Sample: ScriptDryRunSample{Method: "GET", URL: "https://example.com/json"},
		})
		if res.Error != "" {
			t.Fatalf("unexpected error: %s", res.Error)
		}
		if len(res.Logs) != 8 {
			t.Fatalf("expected 8 log entries, got %d: %#v", len(res.Logs), res.Logs)
		}

		// 0: dict serialized as valid JSON
		var m0 map[string]any
		if !strings.HasPrefix(res.Logs[0], "[INFO] ") {
			t.Fatalf("unexpected log[0]: %q", res.Logs[0])
		}
		if err := json.Unmarshal([]byte(strings.TrimPrefix(res.Logs[0], "[INFO] ")), &m0); err != nil {
			t.Fatalf("log[0] not valid JSON: %v (%q)", err, res.Logs[0])
		}
		if m0["a"] != float64(1) {
			t.Fatalf("unexpected log[0] JSON: %+v", m0)
		}
		arrB, ok := m0["b"].([]any)
		if !ok || len(arrB) != 2 || arrB[0] != true || arrB[1] != nil {
			t.Fatalf("unexpected log[0].b: %+v", m0["b"])
		}

		// 1: list serialized as valid JSON preserving non-ASCII
		if res.Logs[1] != `[INFO] [1, "中文", false]` {
			t.Fatalf("unexpected log[1]: %q", res.Logs[1])
		}

		// 2: "prefix", {"k": "v"} joined with space and JSON-serialized dict
		if res.Logs[2] != `[INFO] prefix {"k": "v"}` {
			t.Fatalf("unexpected log[2]: %q", res.Logs[2])
		}

		// 3: %-formatting still works
		if res.Logs[3] != "[INFO] formatted x=9" {
			t.Fatalf("unexpected log[3]: %q", res.Logs[3])
		}

		// 4..7: non-serializable fallbacks succeed cleanly
		if !strings.Contains(res.Logs[4], "<CustomObj>") {
			t.Fatalf("unexpected log[4] fallback: %q", res.Logs[4])
		}
		if !strings.HasPrefix(res.Logs[5], "[INFO] {") {
			t.Fatalf("unexpected log[5] set fallback: %q", res.Logs[5])
		}
		if !strings.Contains(res.Logs[6], "...") {
			t.Fatalf("unexpected log[6] circular ref fallback: %q", res.Logs[6])
		}
		if res.Logs[7] != "[INFO] bad_arg [<CustomObj>]" {
			t.Fatalf("unexpected log[7] arg fallback: %q", res.Logs[7])
		}
	})

	t.Run("chronological stdout ctx.log stderr and partial finalize", func(t *testing.T) {
		res := s.DryRunScript(ScriptDryRunRequest{
			Phase: "request",
			Code: `
import sys
from mitmproxy import ctx

def request(flow):
    assert sys.stdout.isatty() is False
    assert sys.stderr.isatty() is False
    assert sys.stdout.encoding == "utf-8"
    assert sys.stderr.encoding == "utf-8"
    print("step1")
    ctx.log.info("step2")
    print("step3")
    sys.stderr.write("step4\n")
    sys.stdout.flush()
    print("step5-partial", end="")
`,
			Sample: ScriptDryRunSample{Method: "GET", URL: "https://example.com/order"},
		})
		if res.Error != "" {
			t.Fatalf("unexpected error: %s", res.Error)
		}
		want := []string{"step1", "[INFO] step2", "step3", "[STDERR] step4", "step5-partial"}
		if len(res.Logs) != len(want) {
			t.Fatalf("log count mismatch: got %d (%#v), want %d (%#v)", len(res.Logs), res.Logs, len(want), want)
		}
		for i := range want {
			if res.Logs[i] != want[i] {
				t.Fatalf("log[%d] = %q, want %q (all=%#v)", i, res.Logs[i], want[i], res.Logs)
			}
		}
	})

	t.Run("multiline print json stays single intact entry", func(t *testing.T) {
		res := s.DryRunScript(ScriptDryRunRequest{
			Phase: "request",
			Code: `
import json

def request(flow):
    obj = {"title": "hello", "count": 3, "tags": ["a", "b"]}
    print(json.dumps(obj, indent=2))
`,
			Sample: ScriptDryRunSample{Method: "GET", URL: "https://example.com/printjson"},
		})
		if res.Error != "" {
			t.Fatalf("unexpected error: %s", res.Error)
		}
		if len(res.Logs) != 1 {
			t.Fatalf("expected 1 intact JSON log entry, got %d: %#v", len(res.Logs), res.Logs)
		}
		if !strings.Contains(res.Logs[0], "\n") {
			t.Fatalf("expected pretty-printed multiline JSON, got %q", res.Logs[0])
		}
		var parsed map[string]any
		if err := json.Unmarshal([]byte(res.Logs[0]), &parsed); err != nil {
			t.Fatalf("printed JSON failed to unmarshal: %v (%q)", err, res.Logs[0])
		}
		if parsed["title"] != "hello" || parsed["count"] != float64(3) {
			t.Fatalf("unexpected parsed JSON: %+v", parsed)
		}
	})

	t.Run("single large multiline entry respects max log bytes", func(t *testing.T) {
		res := s.DryRunScript(ScriptDryRunRequest{
			Phase: "request",
			Code: `
from mitmproxy import ctx

def request(flow):
    big = "\n".join(["line-" + ("x" * 1000) for _ in range(100)])
    ctx.log.info(big)
    ctx.log.info("should-be-dropped-after-cap")
`,
			Sample: ScriptDryRunSample{Method: "GET", URL: "https://example.com/cap"},
		})
		if res.Error != "" {
			t.Fatalf("unexpected error: %s", res.Error)
		}
		if len(res.Logs) != 1 {
			t.Fatalf("expected 1 truncated entry after hitting byte cap, got %d", len(res.Logs))
		}
		if !strings.HasSuffix(res.Logs[0], "…") {
			t.Fatalf("expected truncated entry to end with ellipsis, got len=%d", len(res.Logs[0]))
		}
	})
}
