package uisrv

// 脚本功能辅助接口的测试。
//
// 覆盖：
// 1) 保存校验：有 URL 时允许 filter 为空；URL 与 filter 都空时只放行停用的脚本草稿；
//    Python-only runtime 校验（允许 auto/python/python3/py，拒绝 node/nodejs）；
// 2) 文件名白名单：仅允许单层 .py / .txt，拒绝 .js/.mjs/.cjs 与路径穿越；
// 3) GET/PUT /api/script/env（Python 解析、timeoutSec 默认 8、合法范围 0..60 与非法 400）；
// 4) GET/PUT/DELETE /api/script/file、GET ?ruleId=（受管 + 规则绑定外部 .py 只读 + 拒未绑定/越界）、POST /api/script/file/copy；
// 5) GET/DELETE /api/script/logs 与 GET /api/script/logs/stream SSE 实时推送与取消；
// 6) POST /api/script/dryrun（合成样本 + 真实 flowId + [][2]string 头 + mitmproxy 改写/mock + 拒任意路径）；
// 7) GET /api/script/recent 与 data_transfer reloadProxyRules() 同时重载 ExtRules 与 ExtConfig。

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"qing/core/internal/certmgr"
	"qing/core/internal/proxy"
	"qing/core/internal/testutil"
)

func newScriptTestServer(t *testing.T) (*Server, string) {
	t.Helper()
	dir := t.TempDir()
	srv := newTestServerWithProxy(t)
	srv.configPath = filepath.Join(dir, "config.json")
	return srv, dir
}

func TestValidateExtRules_URLAllowsEmptyFilter(t *testing.T) {
	rules := []*proxy.ExtRule{
		{ID: "s1", Kind: proxy.ExtKindScript, Method: "POST", URL: "http://api.example.com/*", Script: "scripts/a.py"},
	}
	if err := validateExtRules(rules); err != nil {
		t.Fatalf("有 URL 时不该要求 filter：%v", err)
	}
	for _, rt := range []string{"", "auto", "python", "python3", "py"} {
		r := []*proxy.ExtRule{{ID: "s-" + rt, Kind: proxy.ExtKindScript, URL: "http://a.com/*", Script: "scripts/a.py", Runtime: rt}}
		if err := validateExtRules(r); err != nil {
			t.Fatalf("runtime=%q should be accepted: %v", rt, err)
		}
	}
	for _, rt := range []string{"node", "nodejs", "deno", "ruby"} {
		r := []*proxy.ExtRule{{ID: "s-" + rt, Kind: proxy.ExtKindScript, URL: "http://a.com/*", Script: "scripts/a.py", Runtime: rt}}
		if err := validateExtRules(r); err == nil {
			t.Fatalf("runtime=%q should be rejected", rt)
		}
	}
}

func TestValidateExtRules_BothEmptyOnlyForDisabledScriptDraft(t *testing.T) {
	draft := []*proxy.ExtRule{
		{ID: "s1", Kind: proxy.ExtKindScript, Enabled: false, Script: "scripts/a.py"},
	}
	if err := validateExtRules(draft); err != nil {
		t.Fatalf("停用的空匹配脚本草稿应放行：%v", err)
	}
	enabled := []*proxy.ExtRule{
		{ID: "s2", Kind: proxy.ExtKindScript, Enabled: true, Script: "scripts/a.py"},
	}
	if err := validateExtRules(enabled); err == nil {
		t.Fatal("启用的空匹配脚本必须拒绝")
	}
	mirror := []*proxy.ExtRule{
		{ID: "m1", Kind: proxy.ExtKindMirror, Enabled: false, Target: "http://a.com"},
	}
	if err := validateExtRules(mirror); err == nil {
		t.Fatal("镜像空匹配必须拒绝")
	}
}

func TestValidateExtRules_RejectsBadMethodAndControlChars(t *testing.T) {
	bad := []*proxy.ExtRule{
		{ID: "s1", Kind: proxy.ExtKindScript, Method: "FETCH", URL: "http://a.com/*", Script: "a.py"},
		{ID: "s2", Kind: proxy.ExtKindScript, URL: "http://a.com/\r\nx", Script: "a.py"},
	}
	for _, r := range bad {
		if err := validateExtRules([]*proxy.ExtRule{r}); err == nil {
			t.Fatalf("应拒绝：method=%q url=%q", r.Method, r.URL)
		}
	}
}

func TestScriptFileName(t *testing.T) {
	ok := []string{"a.py", "demo_1.PY", "note.txt"}
	for _, n := range ok {
		if scriptFileName(n) != n {
			t.Fatalf("%q 应被接受", n)
		}
	}
	bad := []string{
		"", "..", "../config.json", "a/b.py", `a\b.py`, "C:evil.py", "a.exe",
		"s1.js", "x.mjs", "y.cjs", "a.py.js?x",
	}
	for _, n := range bad {
		if scriptFileName(n) != "" {
			t.Fatalf("%q 应被拒绝", n)
		}
	}
}

func TestScriptEnv_GetPutAndValidation(t *testing.T) {
	srv, _ := newScriptTestServer(t)

	rec := jsonReqCT(t, srv, http.MethodGet, "/api/script/env", "", "")
	if rec.Code != 200 {
		t.Fatalf("GET /api/script/env = %d: %s", rec.Code, rec.Body.String())
	}
	var got map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode env: %v", err)
	}
	if _, hasNode := got["node"]; hasNode {
		t.Fatalf("env response must not contain node field: %v", got)
	}
	if int(got["timeoutSec"].(float64)) != 8 {
		t.Fatalf("default timeoutSec = %v, want 8", got["timeoutSec"])
	}

	// Save custom python + timeoutSec
	rec = jsonReqCT(t, srv, http.MethodPut, "/api/script/env", `{"python":"/custom/python3","timeoutSec":15}`, "application/json")
	if rec.Code != 200 {
		t.Fatalf("PUT /api/script/env = %d: %s", rec.Code, rec.Body.String())
	}
	cfg := srv.srv.ExtConfig()
	if cfg.ScriptEnv.Python != "/custom/python3" || cfg.ScriptEnv.TimeoutSec != 15 {
		t.Fatalf("saved ScriptEnv = %+v", cfg.ScriptEnv)
	}

	// Reset timeoutSec=0 means default 8 on GET
	rec = jsonReqCT(t, srv, http.MethodPut, "/api/script/env", `{"python":"","timeoutSec":0}`, "application/json")
	if rec.Code != 200 {
		t.Fatalf("PUT timeoutSec=0 = %d: %s", rec.Code, rec.Body.String())
	}
	rec = jsonReqCT(t, srv, http.MethodGet, "/api/script/env", "", "")
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode env: %v", err)
	}
	if int(got["timeoutSec"].(float64)) != 8 {
		t.Fatalf("timeoutSec after 0 = %v, want 8", got["timeoutSec"])
	}

	// Invalid inputs rejected with 400
	for _, body := range []string{
		`{"python":"python3\n--bad","timeoutSec":8}`,
		`{"python":"","timeoutSec":-1}`,
		`{"python":"","timeoutSec":61}`,
	} {
		rec = jsonReqCT(t, srv, http.MethodPut, "/api/script/env", body, "application/json")
		if rec.Code != 400 {
			t.Fatalf("PUT %s = %d, want 400 (body=%s)", body, rec.Code, rec.Body.String())
		}
	}
}

func TestScriptFileRoundTripCopyDeleteAndRuleLookup(t *testing.T) {
	srv, dir := newScriptTestServer(t)

	// PUT managed .py
	rec := jsonReqCT(t, srv, http.MethodPut, "/api/script/file", `{"name":"demo.py","content":"print(1)\n"}`, "application/json")
	if rec.Code != 200 {
		t.Fatalf("PUT demo.py = %d: %s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(filepath.Join(srv.scriptDir(), "demo.py")); err != nil {
		t.Fatalf("demo.py missing: %v", err)
	}

	// Reject .js and traversal
	for _, body := range []string{
		`{"name":"../evil.py","content":"x"}`,
		`{"name":"evil.js","content":"x"}`,
	} {
		rec = jsonReqCT(t, srv, http.MethodPut, "/api/script/file", body, "application/json")
		if rec.Code != 400 {
			t.Fatalf("PUT %s = %d, want 400", body, rec.Code)
		}
	}

	// GET managed
	rec = jsonReqCT(t, srv, http.MethodGet, "/api/script/file?name=demo.py", "", "")
	if rec.Code != 200 {
		t.Fatalf("GET demo.py = %d: %s", rec.Code, rec.Body.String())
	}
	var out struct {
		Name     string `json:"name"`
		Path     string `json:"path"`
		External bool   `json:"external"`
		Content  string `json:"content"`
		Exists   bool   `json:"exists"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if !out.Exists || out.External || out.Content != "print(1)\n" {
		t.Fatalf("unexpected GET demo.py: %+v", out)
	}

	// POST /api/script/file/copy
	rec = jsonReqCT(t, srv, http.MethodPost, "/api/script/file/copy", `{"from":"demo.py","to":"copy.py"}`, "application/json")
	if rec.Code != 200 {
		t.Fatalf("copy = %d: %s", rec.Code, rec.Body.String())
	}
	rec = jsonReqCT(t, srv, http.MethodGet, "/api/script/file?name=copy.py", "", "")
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil || !out.Exists || out.Content != "print(1)\n" {
		t.Fatalf("copied file mismatch: err=%v out=%+v", err, out)
	}
	// Copy rejects traversal
	rec = jsonReqCT(t, srv, http.MethodPost, "/api/script/file/copy", `{"from":"demo.py","to":"../bad.py"}`, "application/json")
	if rec.Code != 400 {
		t.Fatalf("copy traversal = %d, want 400", rec.Code)
	}
	// Copy missing source returns 404
	rec = jsonReqCT(t, srv, http.MethodPost, "/api/script/file/copy", `{"from":"nope.py","to":"dst.py"}`, "application/json")
	if rec.Code != 404 {
		t.Fatalf("copy missing = %d, want 404", rec.Code)
	}

	// Bind external .py rule + managed rules (both scripts/demo.py and bare copy.py)
	extPath := filepath.Join(dir, "external_addon.py")
	if err := os.WriteFile(extPath, []byte("def request(flow):\n    pass\n"), 0o644); err != nil {
		t.Fatalf("write external: %v", err)
	}
	badExtPath := filepath.Join(dir, "not_py.txt")
	if err := os.WriteFile(badExtPath, []byte("secret"), 0o644); err != nil {
		t.Fatalf("write bad ext: %v", err)
	}
	srv.srv.SetExtRules([]*proxy.ExtRule{
		{ID: "r-managed", Kind: proxy.ExtKindScript, URL: "http://a.com/*", Script: "scripts/demo.py"},
		{ID: "r-bare", Kind: proxy.ExtKindScript, URL: "http://a.com/*", Script: "copy.py"},
		{ID: "r-ext", Kind: proxy.ExtKindScript, URL: "http://a.com/*", Script: extPath},
		{ID: "r-badext", Kind: proxy.ExtKindScript, URL: "http://a.com/*", Script: badExtPath},
	})

	// GET ?ruleId= managed
	rec = jsonReqCT(t, srv, http.MethodGet, "/api/script/file?ruleId=r-managed", "", "")
	if rec.Code != 200 {
		t.Fatalf("GET ruleId=r-managed = %d: %s", rec.Code, rec.Body.String())
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil || out.External || !out.Exists || out.Name != "demo.py" {
		t.Fatalf("ruleId=r-managed mismatch: err=%v out=%+v", err, out)
	}

	// GET ?ruleId= external .py read-only
	rec = jsonReqCT(t, srv, http.MethodGet, "/api/script/file?ruleId=r-ext", "", "")
	if rec.Code != 200 {
		t.Fatalf("GET ruleId=r-ext = %d: %s", rec.Code, rec.Body.String())
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil || !out.External || !out.Exists || out.Path != extPath || !strings.Contains(out.Content, "def request") {
		t.Fatalf("ruleId=r-ext mismatch: err=%v out=%+v", err, out)
	}

	// GET ?ruleId= unknown rule -> 404
	rec = jsonReqCT(t, srv, http.MethodGet, "/api/script/file?ruleId=unknown", "", "")
	if rec.Code != 404 {
		t.Fatalf("unknown ruleId = %d, want 404", rec.Code)
	}

	// GET ?ruleId= external non-.py rejected -> 400 (r-badext uses bare filename so wait: make it absolute!)
	srv.srv.SetExtRules([]*proxy.ExtRule{
		{ID: "r-managed", Kind: proxy.ExtKindScript, URL: "http://a.com/*", Script: "scripts/demo.py"},
		{ID: "r-bare", Kind: proxy.ExtKindScript, URL: "http://a.com/*", Script: "copy.py"},
		{ID: "r-badext-abs", Kind: proxy.ExtKindScript, URL: "http://a.com/*", Script: filepath.Join(dir, "sub", "secret.txt")},
	})
	rec = jsonReqCT(t, srv, http.MethodGet, "/api/script/file?ruleId=r-badext-abs", "", "")
	if rec.Code != 400 {
		t.Fatalf("non-.py external path = %d, want 400", rec.Code)
	}

	// DELETE referenced files (scripts/demo.py and bare copy.py) must skip deletion
	for _, nm := range []string{"demo.py", "copy.py"} {
		rec = jsonReqCT(t, srv, http.MethodDelete, "/api/script/file?name="+nm, "", "application/json")
		if rec.Code != 200 {
			t.Fatalf("DELETE %s = %d: %s", nm, rec.Code, rec.Body.String())
		}
		var del struct {
			OK      bool `json:"ok"`
			Deleted bool `json:"deleted"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &del); err != nil || !del.OK || del.Deleted {
			t.Fatalf("referenced %s must not be deleted: err=%v del=%+v", nm, err, del)
		}
	}

	// Clear rules, then DELETE succeeds
	srv.srv.SetExtRules(nil)
	rec = jsonReqCT(t, srv, http.MethodDelete, "/api/script/file?name=copy.py", "", "application/json")
	if rec.Code != 200 {
		t.Fatalf("DELETE unreferenced copy.py = %d: %s", rec.Code, rec.Body.String())
	}
	var del struct {
		OK      bool `json:"ok"`
		Deleted bool `json:"deleted"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &del); err != nil || !del.OK || !del.Deleted {
		t.Fatalf("unreferenced copy.py should be deleted: err=%v del=%+v", err, del)
	}
	if _, err := os.Stat(filepath.Join(srv.scriptDir(), "copy.py")); !os.IsNotExist(err) {
		t.Fatalf("copy.py should be removed from disk")
	}
}

func TestScriptLogsAndSSEStream(t *testing.T) {
	srv, _ := newScriptTestServer(t)

	// Record two entries via DryRunScript with different rule IDs
	_ = srv.srv.DryRunScript(proxy.ScriptDryRunRequest{
		RuleID: "r1",
		Code:   "from mitmproxy import ctx\ndef request(flow):\n    ctx.log.info('hello-r1')\n",
		Phase:  "request",
		Sample: proxy.ScriptDryRunSample{Method: "GET", URL: "https://example.com/1"},
	})
	_ = srv.srv.DryRunScript(proxy.ScriptDryRunRequest{
		RuleID: "r2",
		Code:   "from mitmproxy import ctx\ndef request(flow):\n    ctx.log.info('hello-r2')\n",
		Phase:  "request",
		Sample: proxy.ScriptDryRunSample{Method: "GET", URL: "https://example.com/2"},
	})

	// GET /api/script/logs?ruleId=r1
	rec := jsonReqCT(t, srv, http.MethodGet, "/api/script/logs?ruleId=r1&limit=50", "", "")
	if rec.Code != 200 {
		t.Fatalf("GET logs = %d: %s", rec.Code, rec.Body.String())
	}
	var logResp struct {
		Items []proxy.ScriptLogEntry `json:"items"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &logResp); err != nil {
		t.Fatalf("decode logs: %v", err)
	}
	if len(logResp.Items) != 1 || logResp.Items[0].RuleID != "r1" {
		t.Fatalf("filtered logs = %+v, want 1 entry for r1", logResp.Items)
	}

	// DELETE /api/script/logs?ruleId=r1
	rec = jsonReqCT(t, srv, http.MethodDelete, "/api/script/logs?ruleId=r1", "", "application/json")
	if rec.Code != 200 {
		t.Fatalf("DELETE logs = %d: %s", rec.Code, rec.Body.String())
	}
	if got := srv.srv.ScriptLogs("r1", 50); len(got) != 0 {
		t.Fatalf("r1 logs should be cleared, got %d", len(got))
	}
	if got := srv.srv.ScriptLogs("r2", 50); len(got) != 1 {
		t.Fatalf("r2 logs should remain, got %d", len(got))
	}

	// SSE stream delivers matching entry and exits cleanly on cancel
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	ctx, cancel := context.WithTimeout(context.Background(), testutil.RelaxUpper(5*time.Second))
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+"/api/script/logs/stream?ruleId=r-sse", nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("open SSE: %v", err)
	}
	defer resp.Body.Close()
	if ct := resp.Header.Get("Content-Type"); !strings.Contains(ct, "text/event-stream") {
		t.Fatalf("SSE Content-Type = %q", ct)
	}

	rd := bufio.NewReader(resp.Body)
	firstLine, err := rd.ReadString('\n')
	if err != nil || !strings.HasPrefix(firstLine, ": connected") {
		t.Fatalf("SSE initial frame = %q err=%v", firstLine, err)
	}

	// Trigger non-matching then matching entry
	go func() {
		_ = srv.srv.DryRunScript(proxy.ScriptDryRunRequest{
			RuleID: "r-other",
			Code:   "def request(flow):\n    pass\n",
			Phase:  "request",
			Sample: proxy.ScriptDryRunSample{Method: "GET", URL: "https://example.com/o"},
		})
		_ = srv.srv.DryRunScript(proxy.ScriptDryRunRequest{
			RuleID: "r-sse",
			Code:   "from mitmproxy import ctx\ndef request(flow):\n    ctx.log.info('sse-hit')\n",
			Phase:  "request",
			Sample: proxy.ScriptDryRunSample{Method: "GET", URL: "https://example.com/s"},
		})
	}()

	var gotData string
	for {
		line, rerr := rd.ReadString('\n')
		if rerr != nil {
			t.Fatalf("read SSE: %v", rerr)
		}
		if strings.HasPrefix(line, "data: ") {
			gotData = strings.TrimSpace(strings.TrimPrefix(line, "data: "))
			break
		}
	}
	var entry proxy.ScriptLogEntry
	if err := json.Unmarshal([]byte(gotData), &entry); err != nil {
		t.Fatalf("decode SSE JSON %q: %v", gotData, err)
	}
	if entry.RuleID != "r-sse" {
		t.Fatalf("SSE entry RuleID = %q, want r-sse", entry.RuleID)
	}
	cancel()
	_, _ = io.Copy(io.Discard, resp.Body)
}

func TestScriptDryRunAndRecentFlows(t *testing.T) {
	srv, dir := newScriptTestServer(t)

	// 1) Synthetic sample with [][2]string headers + mitmproxy mutation
	payload := `{
		"ruleId": "dr1",
		"phase": "request",
		"code": "def request(flow):\n    flow.request.headers['X-Added'] = 'yes'\n",
		"sample": {
			"method": "POST",
			"url": "https://example.com/api/item",
			"headers": [["Content-Type", "application/json"]],
			"body": "{\"k\":\"v\"}"
		}
	}`
	rec := jsonReqCT(t, srv, http.MethodPost, "/api/script/dryrun", payload, "application/json")
	if rec.Code != 200 {
		t.Fatalf("dryrun sample = %d: %s", rec.Code, rec.Body.String())
	}
	var res proxy.ScriptDryRunResult
	if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil {
		t.Fatalf("decode dryrun: %v", err)
	}
	if res.Action != "modified" {
		t.Fatalf("dryrun action = %q (err=%q), want modified", res.Action, res.Error)
	}
	foundAdded := false
	if res.ReqAfter != nil {
		for _, kv := range res.ReqAfter.Headers {
			if strings.EqualFold(kv[0], "X-Added") && kv[1] == "yes" {
				foundAdded = true
			}
		}
	}
	if !foundAdded {
		t.Fatalf("expected X-Added: yes in ReqAfter headers: %+v", res.ReqAfter)
	}

	// 2) Mock response
	mockPayload := `{
		"phase": "request",
		"code": "from mitmproxy import http\ndef request(flow):\n    flow.response = http.Response.make(201, b'mocked', {'X-Mock': '1'})\n",
		"sample": {"method": "GET", "url": "https://example.com/mock"}
	}`
	rec = jsonReqCT(t, srv, http.MethodPost, "/api/script/dryrun", mockPayload, "application/json")
	if rec.Code != 200 {
		t.Fatalf("dryrun mock = %d: %s", rec.Code, rec.Body.String())
	}
	res = proxy.ScriptDryRunResult{}
	if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil {
		t.Fatalf("decode mock: %v", err)
	}
	if res.Action != "mock" || res.RespAfter == nil || res.RespAfter.StatusCode != 201 || res.RespAfter.Body != "mocked" {
		t.Fatalf("mock result unexpected: %+v", res)
	}

	// 3) Arbitrary unbound scriptPath rejected with 400
	evilPath := filepath.Join(dir, "arbitrary.py")
	_ = os.WriteFile(evilPath, []byte("def request(flow): pass\n"), 0o644)
	body, _ := json.Marshal(map[string]any{"scriptPath": evilPath, "phase": "request"})
	rec = jsonReqCT(t, srv, http.MethodPost, "/api/script/dryrun", string(body), "application/json")
	if rec.Code != 400 {
		t.Fatalf("unbound scriptPath dryrun = %d, want 400", rec.Code)
	}

	// 4) Real flow via Replay + /api/script/recent + dryrun with flowId
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer upstream.Close()
	flow, err := srv.srv.Replay(proxy.ReplaySpec{
		Method:  "POST",
		URL:     upstream.URL + "/echo",
		Headers: [][2]string{{"X-Orig", "42"}, {"Content-Type", "application/json"}},
		Body:    `{"hello":"world"}`,
	})
	if err != nil || flow == nil {
		t.Fatalf("Replay failed: flow=%v err=%v", flow, err)
	}

	rec = jsonReqCT(t, srv, http.MethodGet, "/api/script/recent", "", "")
	if rec.Code != 200 {
		t.Fatalf("GET /api/script/recent = %d: %s", rec.Code, rec.Body.String())
	}
	var recent struct {
		Items []scriptRecentFlowItem `json:"items"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &recent); err != nil {
		t.Fatalf("decode recent: %v", err)
	}
	if len(recent.Items) == 0 || recent.Items[0].ID != flow.ID || recent.Items[0].StatusCode != 200 {
		t.Fatalf("recent items unexpected: %+v", recent.Items)
	}

	body, _ = json.Marshal(map[string]any{
		"flowId": flow.ID,
		"phase":  "response",
		"code":   "def response(flow):\n    flow.response.headers['X-Seen-Orig'] = flow.request.headers.get('X-Orig', '')\n",
	})
	rec = jsonReqCT(t, srv, http.MethodPost, "/api/script/dryrun", string(body), "application/json")
	if rec.Code != 200 {
		t.Fatalf("dryrun flowId = %d: %s", rec.Code, rec.Body.String())
	}
	res = proxy.ScriptDryRunResult{}
	if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil {
		t.Fatalf("decode flowId dryrun: %v", err)
	}
	if res.Action != "modified" || res.RespAfter == nil {
		t.Fatalf("flowId dryrun unexpected: %+v", res)
	}
	seenOrig := false
	for _, kv := range res.RespAfter.Headers {
		if strings.EqualFold(kv[0], "X-Seen-Orig") && kv[1] == "42" {
			seenOrig = true
		}
	}
	if !seenOrig {
		t.Fatalf("expected X-Seen-Orig: 42 in RespAfter: %+v", res.RespAfter.Headers)
	}
}

func TestReloadProxyRules_ReloadsExtRulesAndConfig(t *testing.T) {
	dir := t.TempDir()
	cm, err := certmgr.NewManager(dir)
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	p := proxy.New("127.0.0.1:0", cm)
	srv := &Server{srv: p, configPath: filepath.Join(dir, "config.json")}

	// Write a fresh interceptors.json envelope directly to disk, bypassing SetExt*.
	raw := `{
		"config": {"mirrorEnabled": true, "scriptEnabled": true, "scriptEnv": {"timeoutSec": 12}},
		"rules": [{"id": "imp-1", "kind": "script", "enabled": true, "url": "https://api.example.com/*", "script": "scripts/imp.py", "runtime": "python", "phase": "both"}]
	}`
	extDir := filepath.Dir(cm.CAPEMPath())
	if err := os.WriteFile(filepath.Join(extDir, "interceptors.json"), []byte(raw), 0o644); err != nil {
		t.Fatalf("write interceptors.json: %v", err)
	}

	srv.reloadProxyRules()

	cfg := p.ExtConfig()
	if !cfg.ScriptEnabled || cfg.ScriptEnv.TimeoutSec != 12 {
		t.Fatalf("ExtConfig not reloaded: %+v", cfg)
	}
	rules := p.ExtRules()
	if len(rules) != 1 || rules[0].ID != "imp-1" {
		t.Fatalf("ExtRules not reloaded: %+v", rules)
	}
}

func TestScriptBaseDir_ProductionLayout(t *testing.T) {
	if r, _, e := proxy.ResolvePython(""); r == "" || e != "" {
		t.Skip("no python available: " + e)
	}

	// Mirror real production layout: configPath=<tmp>/config.json, certs=<tmp>/certs/.
	cfgDir := t.TempDir()
	certDir := filepath.Join(cfgDir, "certs")
	t.Setenv("QING_CONFIG_DIR", cfgDir)

	cm, err := certmgr.NewManager(certDir)
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	p := proxy.New("127.0.0.1:0", cm)
	t.Cleanup(p.CloseScriptWorkers)
	srv := New(p, cm, Config{
		ProxyType: "http",
		ListenIP:  "127.0.0.1",
		Port:      9000,
		AutoDebug: false,
	})

	wantConfig := filepath.Join(cfgDir, "config.json")
	if srv.configPath != wantConfig {
		t.Fatalf("configPath = %q, want %q", srv.configPath, wantConfig)
	}

	// Write a managed script via PUT /api/script/file -> lands in <cfgDir>/scripts/live_test.py.
	pyCode := "def request(flow):\n    flow.request.headers['X-Managed-Script'] = 'hit'\n"
	putBody, _ := json.Marshal(map[string]string{
		"name":    "live_test.py",
		"content": pyCode,
	})
	rec := jsonReqCT(t, srv, http.MethodPut, "/api/script/file", string(putBody), "application/json")
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT /api/script/file = %d: %s", rec.Code, rec.Body.String())
	}

	canonicalPath := filepath.Join(cfgDir, "scripts", "live_test.py")
	legacyCertsPath := filepath.Join(certDir, "scripts", "live_test.py")
	if _, err := os.Stat(canonicalPath); err != nil {
		t.Fatalf("expected managed script at %s: %v", canonicalPath, err)
	}
	if _, err := os.Stat(legacyCertsPath); !os.IsNotExist(err) {
		t.Fatalf("unexpected script under certs dir: %s", legacyCertsPath)
	}

	// Enable scripts and register a rule referencing relative "scripts/live_test.py" via PUT /api/interceptors.
	interPayload := `{
		"config": {"scriptEnabled": true},
		"rules": [{
			"id": "live-1",
			"kind": "script",
			"enabled": true,
			"name": "live-test",
			"url": "https://example.com/*",
			"script": "scripts/live_test.py",
			"runtime": "python",
			"phase": "request"
		}]
	}`
	rec = jsonReqCT(t, srv, http.MethodPut, "/api/interceptors", interPayload, "application/json")
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT /api/interceptors = %d: %s", rec.Code, rec.Body.String())
	}

	// 1) Direct proxy.Server.DryRunScript with relative ScriptPath resolves against scriptBaseDir.
	dryRes := p.DryRunScript(proxy.ScriptDryRunRequest{
		ScriptPath: "scripts/live_test.py",
		Phase:      "request",
		Sample:     proxy.ScriptDryRunSample{Method: http.MethodGet, URL: "https://example.com/dry"},
	})
	if dryRes.Action != "modified" || dryRes.Error != "" {
		t.Fatalf("DryRunScript relative path failed: %+v", dryRes)
	}
	foundDryHeader := false
	if dryRes.ReqAfter != nil {
		for _, kv := range dryRes.ReqAfter.Headers {
			if strings.EqualFold(kv[0], "X-Managed-Script") && kv[1] == "hit" {
				foundDryHeader = true
			}
		}
	}
	if !foundDryHeader {
		t.Fatalf("DryRunScript did not apply X-Managed-Script header: %+v", dryRes.ReqAfter)
	}

	// 2) Live proxy.Server.ApplyScriptRequest resolves and executes <cfgDir>/scripts/live_test.py.
	flow := &proxy.Flow{
		ID:     "live-flow-1",
		Method: http.MethodGet,
		URL:    "https://example.com/live",
	}
	req, _ := http.NewRequest(http.MethodGet, flow.URL, nil)
	res := p.ApplyScriptRequest(flow, req, nil, true)
	if res.Killed {
		t.Fatalf("unexpected kill on live ApplyScriptRequest")
	}
	if got := req.Header.Get("X-Managed-Script"); got != "hit" {
		t.Fatalf("ApplyScriptRequest X-Managed-Script = %q, want %q (notes=%v)", got, "hit", flow.Notes)
	}
}

func TestScriptCheckAPI(t *testing.T) {
	srv, _ := newScriptTestServer(t)

	// 1) Non-POST -> 405
	for _, method := range []string{http.MethodGet, http.MethodPut, http.MethodDelete} {
		rec := jsonReqCT(t, srv, method, "/api/script/check", "", "application/json")
		if rec.Code != http.StatusMethodNotAllowed {
			t.Fatalf("%s /api/script/check = %d, want 405", method, rec.Code)
		}
	}

	// 2) Invalid JSON -> 400
	rec := jsonReqCT(t, srv, http.MethodPost, "/api/script/check", "{not valid json", "application/json")
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid json = %d, want 400", rec.Code)
	}

	// 3) Oversized body (> scriptFileMaxBytes + 64<<10) -> 400
	oversized := `{"code":"` + strings.Repeat("a", scriptFileMaxBytes+(64<<10)+16) + `","phase":""}`
	rec = jsonReqCT(t, srv, http.MethodPost, "/api/script/check", oversized, "application/json")
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("oversized body = %d, want 400", rec.Code)
	}

	// 4) Missing Python -> HTTP 200 with ok=true, pythonAvailable=false, diagnostics=[]
	srv.srv.SetExtConfig(&proxy.ExtConfig{
		ScriptEnv: proxy.ScriptEnv{
			Python: filepath.Join(t.TempDir(), "nonexistent-python3"),
		},
	})
	rec = jsonReqCT(t, srv, http.MethodPost, "/api/script/check", `{"code":"def request(flow):\n    pass\n","phase":"request"}`, "application/json")
	if rec.Code != http.StatusOK {
		t.Fatalf("missing python = %d, want 200: %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), `"diagnostics":[]`) {
		t.Fatalf("expected non-null empty diagnostics array, got: %s", rec.Body.String())
	}
	var out proxy.ScriptCheckResult
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode check response: %v", err)
	}
	if !out.OK || out.PythonAvailable || len(out.Diagnostics) != 0 {
		t.Fatalf("unexpected missing python response: %+v", out)
	}

	// Reset to PATH Python for live diagnostic checks.
	if r, _, e := proxy.ResolvePython(""); r == "" || e != "" {
		t.Skip("no python available: " + e)
	}
	srv.srv.SetExtConfig(&proxy.ExtConfig{})

	// 5) Valid script -> 200, ok=true, pythonAvailable=true, diagnostics=[]
	rec = jsonReqCT(t, srv, http.MethodPost, "/api/script/check", `{"code":"def request(flow):\n    flow.request.headers['X-OK'] = '1'\n","phase":"request"}`, "application/json")
	if rec.Code != http.StatusOK {
		t.Fatalf("valid check = %d: %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), `"diagnostics":[]`) {
		t.Fatalf("expected empty diagnostics array, got: %s", rec.Body.String())
	}
	out = proxy.ScriptCheckResult{}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode valid check: %v", err)
	}
	if !out.OK || !out.PythonAvailable || len(out.Diagnostics) != 0 {
		t.Fatalf("unexpected valid check response: %+v", out)
	}

	// 6) Syntax error -> 200 with syntax_error diagnostic
	rec = jsonReqCT(t, srv, http.MethodPost, "/api/script/check", `{"code":"def request(flow)\n    pass\n","phase":"request"}`, "application/json")
	if rec.Code != http.StatusOK {
		t.Fatalf("syntax error check = %d: %s", rec.Code, rec.Body.String())
	}
	out = proxy.ScriptCheckResult{}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode syntax error check: %v", err)
	}
	if !out.OK || !out.PythonAvailable || len(out.Diagnostics) != 1 || out.Diagnostics[0].Code != "syntax_error" || out.Diagnostics[0].Line != 1 {
		t.Fatalf("unexpected syntax error response: %+v", out)
	}
}
