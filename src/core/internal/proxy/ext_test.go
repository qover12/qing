package proxy

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func extTestServer(t *testing.T) *Server {
	t.Helper()
	dir := t.TempDir()
	old, err := os.Getwd()
	if err != nil {
		t.Fatalf("取工作目录失败: %v", err)
	}
	if err := os.Chdir(dir); err != nil {
		t.Fatalf("切到临时目录失败: %v", err)
	}
	t.Cleanup(func() { _ = os.Chdir(old) })
	s := New("127.0.0.1:0", nil)
	t.Cleanup(s.CloseScriptWorkers)
	return s
}

func makeFlow(id, method, url string) *Flow {
	f := &Flow{ID: id, Method: method, URL: url}
	if i := strings.Index(url, "://"); i > 0 {
		rest := url[i+3:]
		f.Scheme = url[:i]
		if j := strings.IndexByte(rest, '/'); j >= 0 {
			f.Host, f.Path = rest[:j], rest[j:]
		} else {
			f.Host, f.Path = rest, "/"
		}
	}
	return f
}

// ---------------------------------------------------------------------------
// ① 总开关
// ---------------------------------------------------------------------------

func TestExtConfig_DefaultsOff(t *testing.T) {
	s := extTestServer(t)
	c := s.ExtConfig()
	if c.MirrorEnabled || c.ScriptEnabled {
		t.Fatalf("默认必须是两个都关，实际 mirror=%v script=%v", c.MirrorEnabled, c.ScriptEnabled)
	}
	if s.HasMirrorRule(makeFlow("f", "GET", "http://a.com/x"), phaseRequest) {
		t.Fatal("没有任何规则时不该判定为命中")
	}
}

func TestLoadExtConfig_MissingFileKeepsOff(t *testing.T) {
	s := extTestServer(t)
	c := s.LoadExtConfig()
	if c == nil || c.MirrorEnabled || c.ScriptEnabled {
		t.Fatalf("缺文件时应保持全关，实际 %+v", c)
	}
}

func TestRebuildExtCache_HonorsMasterSwitch(t *testing.T) {
	s := extTestServer(t)
	s.SetExtRules([]*ExtRule{{
		ID: "m1", Kind: ExtKindMirror, Enabled: true,
		Filter: "~u /api/", Target: "http://127.0.0.1:1/mirror",
	}})
	f := makeFlow("f", "GET", "http://a.com/api/x")

	if s.HasMirrorRule(f, phaseRequest) {
		t.Fatal("总开关关闭时不该命中")
	}
	s.SetExtConfig(&ExtConfig{MirrorEnabled: true})
	if !s.HasMirrorRule(f, phaseRequest) {
		t.Fatal("总开关打开后应命中")
	}
	s.SetExtConfig(&ExtConfig{MirrorEnabled: false})
	if s.HasMirrorRule(f, phaseRequest) {
		t.Fatal("再次关闭后不该命中")
	}
}

func TestRebuildExtCache_HonorsRuleEnabled(t *testing.T) {
	s := extTestServer(t)
	s.SetExtConfig(&ExtConfig{MirrorEnabled: true})
	s.SetExtRules([]*ExtRule{{
		ID: "m1", Kind: ExtKindMirror, Enabled: false,
		Filter: "~u /api/", Target: "http://127.0.0.1:1/m",
	}})
	f := makeFlow("f", "GET", "http://a.com/api/x")
	if s.HasMirrorRule(f, phaseRequest) {
		t.Fatal("规则自身停用时不该命中")
	}
}

// ---------------------------------------------------------------------------
// ② 匹配：过滤表达式 + 阶段
// ---------------------------------------------------------------------------

func TestExtRule_PhaseSemantics(t *testing.T) {
	s := extTestServer(t)
	s.SetExtConfig(&ExtConfig{MirrorEnabled: true, ScriptEnabled: true})
	s.SetExtRules([]*ExtRule{
		{ID: "m", Kind: ExtKindMirror, Enabled: true, Filter: "~u /api/", Target: "http://127.0.0.1:1/m", Phase: "response"},
		{ID: "s1", Kind: ExtKindScript, Enabled: true, Filter: "~u /api/", Script: "a.py", Phase: "request"},
		{ID: "s2", Kind: ExtKindScript, Enabled: true, Filter: "~u /api/", Script: "b.py", Phase: "response"},
		{ID: "s3", Kind: ExtKindScript, Enabled: true, Filter: "~u /api/", Script: "c.py", Phase: "both"},
	})
	f := makeFlow("f", "GET", "http://a.com/api/x")

	if !s.HasMirrorRule(f, phaseRequest) {
		t.Error("镜像应在请求阶段命中")
	}
	if s.HasMirrorRule(f, phaseResponse) {
		t.Error("镜像不应在响应阶段命中")
	}
	if !s.HasScriptRule(f, phaseRequest) {
		t.Error("脚本 s1(request)/s3(both) 应在请求阶段命中")
	}
	if !s.HasScriptRule(f, phaseResponse) {
		t.Error("脚本 s2(response)/s3(both) 应在响应阶段命中")
	}

	s.SetExtRules([]*ExtRule{{ID: "s2", Kind: ExtKindScript, Enabled: true, Filter: "~u /api/", Script: "b.py", Phase: "response"}})
	if s.HasScriptRule(f, phaseRequest) {
		t.Error("仅 response 的脚本不该在请求阶段命中")
	}
	if !s.HasScriptRule(f, phaseResponse) {
		t.Error("仅 response 的脚本应在响应阶段命中")
	}
}

func TestExtRule_FilterRespected(t *testing.T) {
	s := extTestServer(t)
	s.SetExtConfig(&ExtConfig{MirrorEnabled: true})
	s.SetExtRules([]*ExtRule{{
		ID: "m", Kind: ExtKindMirror, Enabled: true,
		Filter: "~m POST && ~d a.com", Target: "http://127.0.0.1:1/m",
	}})
	if !s.HasMirrorRule(makeFlow("f1", "POST", "http://a.com/x"), phaseRequest) {
		t.Error("POST + a.com 应命中")
	}
	if s.HasMirrorRule(makeFlow("f2", "GET", "http://a.com/x"), phaseRequest) {
		t.Error("GET 不该命中")
	}
	if s.HasMirrorRule(makeFlow("f3", "POST", "http://b.com/x"), phaseRequest) {
		t.Error("b.com 不该命中")
	}
}

func TestExtRule_InvalidFilterFailsClosed(t *testing.T) {
	s := extTestServer(t)
	s.SetExtConfig(&ExtConfig{MirrorEnabled: true})
	s.SetExtRules([]*ExtRule{{
		ID: "m", Kind: ExtKindMirror, Enabled: true,
		Filter: "~zzz 坏表达式", Target: "http://127.0.0.1:1/m",
	}})
	if s.HasMirrorRule(makeFlow("f", "GET", "http://a.com/x"), phaseRequest) {
		t.Fatal("非法表达式应一律不命中")
	}
}

// ---------------------------------------------------------------------------
// ③ 脚本（纯 mitmproxy Python 语法）
// ---------------------------------------------------------------------------

func writePy(t *testing.T, body string) string {
	t.Helper()
	resolved, _, errText := ResolvePython("")
	if resolved == "" || errText != "" {
		t.Skip("环境里没有可用 python，跳过脚本执行类用例: " + errText)
	}
	p := filepath.Join(t.TempDir(), "hook.py")
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		t.Fatalf("写脚本失败: %v", err)
	}
	return p
}

func TestApplyScriptRequest_AppliesPatch(t *testing.T) {
	script := writePy(t, `
from mitmproxy import http

def request(flow: http.HTTPFlow):
    assert flow.request.content == b"orig"
    flow.request.method = "PUT"
    flow.request.headers.set_all("X-Injected", ["yes"])
    if "X-Orig" in flow.request.headers:
        del flow.request.headers["X-Orig"]
    flow.request.headers["Content-Type"] = "text/plain"
    flow.request.content = b"patched"
`)
	s := extTestServer(t)
	s.SetExtConfig(&ExtConfig{ScriptEnabled: true})
	s.SetExtRules([]*ExtRule{{
		ID: "s", Kind: ExtKindScript, Enabled: true,
		Filter: "~u /api/", Script: script, Phase: "request",
	}})

	f := makeFlow("f", "GET", "http://a.com/api/x")
	req, _ := http.NewRequest("GET", "http://a.com/api/x", nil)
	req.Header.Set("X-Orig", "1")

	res := s.ApplyScriptRequest(f, req, []byte("orig"), true)

	if req.Method != "PUT" {
		t.Errorf("方法 = %q，期望 PUT", req.Method)
	}
	if req.Header.Get("X-Injected") != "yes" {
		t.Errorf("注入头缺失，实际 %v", req.Header)
	}
	if req.Header.Get("X-Orig") != "" {
		t.Error("del 后原头应已被删除")
	}
	if string(res.Body) != "patched" {
		t.Errorf("正文 = %q，期望 patched", string(res.Body))
	}
	if !hasStr(f.Interceptors, ExtKindScript) {
		t.Errorf("应打上 script 标记，实际 %v", f.Interceptors)
	}
}

func TestApplyScriptRequest_NoOutputNoChange(t *testing.T) {
	script := writePy(t, `
def request(flow):
    _ = flow.request.url
`)
	s := extTestServer(t)
	s.SetExtConfig(&ExtConfig{ScriptEnabled: true})
	s.SetExtRules([]*ExtRule{{
		ID: "s", Kind: ExtKindScript, Enabled: true,
		Filter: "~u /api/", Script: script, Phase: "request",
	}})
	f := makeFlow("f", "GET", "http://a.com/api/x")
	req, _ := http.NewRequest("GET", "http://a.com/api/x", nil)
	res := s.ApplyScriptRequest(f, req, []byte("orig"), true)
	if req.Method != "GET" || string(res.Body) != "orig" {
		t.Fatalf("无修改不该改动任何东西：method=%q body=%q", req.Method, res.Body)
	}
	if hasStr(f.Interceptors, ExtKindScript) {
		t.Error("没有实际改动时不该打 script 标记")
	}
	if len(f.Notes) != 0 {
		t.Errorf("无修改是正常情况，不该产生提示：%v", f.Notes)
	}
}

func TestApplyScriptRequest_StreamBodyChangeReported(t *testing.T) {
	script := writePy(t, `
def request(flow):
    flow.request.content = b"nope"
`)
	s := extTestServer(t)
	s.SetExtConfig(&ExtConfig{ScriptEnabled: true})
	s.SetExtRules([]*ExtRule{{
		ID: "s", Kind: ExtKindScript, Enabled: true,
		Filter: "~u /api/", Script: script, Phase: "request",
	}})
	f := makeFlow("f", "POST", "http://a.com/api/x")
	req, _ := http.NewRequest("POST", "http://a.com/api/x", nil)
	res := s.ApplyScriptRequest(f, req, nil, false)
	if len(res.Body) != 0 {
		t.Fatalf("流式正文不该被替换，实际 %q", string(res.Body))
	}
	found := false
	for _, n := range f.Notes {
		if strings.Contains(n, "流式") {
			found = true
		}
	}
	if !found {
		t.Fatalf("应提示「正文修改未生效」，实际 %v", f.Notes)
	}
}

func TestApplyScriptRequest_TimeoutReported(t *testing.T) {
	script := writePy(t, `
import time
def request(flow):
    time.sleep(3)
`)
	s := extTestServer(t)
	s.scriptLimit = 300 * time.Millisecond
	s.SetExtConfig(&ExtConfig{ScriptEnabled: true})
	s.SetExtRules([]*ExtRule{{
		ID: "s", Kind: ExtKindScript, Enabled: true,
		Filter: "~u /api/", Script: script, Phase: "request",
	}})
	f := makeFlow("f", "GET", "http://a.com/api/x")
	req, _ := http.NewRequest("GET", "http://a.com/api/x", nil)
	res := s.ApplyScriptRequest(f, req, []byte("orig"), true)
	if string(res.Body) != "orig" {
		t.Fatalf("超时后正文应保持原样，实际 %q", string(res.Body))
	}
	hit := false
	for _, n := range f.Notes {
		if strings.HasPrefix(n, "请求脚本 ") && strings.Contains(n, "执行失败") {
			hit = true
		}
	}
	if !hit {
		t.Fatalf("超时应记入带「请求脚本 」前缀的 Notes，实际 %v", f.Notes)
	}
}

func TestApplyScriptResponse_TimeoutReported(t *testing.T) {
	script := writePy(t, `
import time
def response(flow):
    time.sleep(3)
`)
	s := extTestServer(t)
	s.scriptLimit = 300 * time.Millisecond
	s.SetExtConfig(&ExtConfig{ScriptEnabled: true})
	s.SetExtRules([]*ExtRule{{
		ID: "s", Kind: ExtKindScript, Enabled: true,
		Filter: "~u /api/", Script: script, Phase: "response",
	}})
	f := makeFlow("f", "GET", "http://a.com/api/x")
	resp := &http.Response{StatusCode: 200, Status: "200 OK", Header: http.Header{}}
	res := s.ApplyScriptResponse(f, resp, []byte("orig"), true)
	if string(res.Body) != "orig" {
		t.Fatalf("超时后正文应保持原样，实际 %q", string(res.Body))
	}
	hit := false
	for _, n := range f.Notes {
		if strings.HasPrefix(n, "响应脚本 ") && strings.Contains(n, "执行失败") {
			hit = true
		}
	}
	if !hit {
		t.Fatalf("超时应记入带「响应脚本 」前缀的 Notes，实际 %v", f.Notes)
	}
}

func TestApplyScriptResponse_AppliesPatch(t *testing.T) {
	script := writePy(t, `
def response(flow):
    flow.response.status_code = 418
    if "X-Orig" in flow.response.headers:
        del flow.response.headers["X-Orig"]
    flow.response.headers["Content-Type"] = "application/json"
    flow.response.text = '{"ok":false}'
`)
	s := extTestServer(t)
	s.SetExtConfig(&ExtConfig{ScriptEnabled: true})
	s.SetExtRules([]*ExtRule{{
		ID: "s", Kind: ExtKindScript, Enabled: true,
		Filter: "~u /api/", Script: script, Phase: "response",
	}})
	f := makeFlow("f", "GET", "http://a.com/api/x")
	resp := &http.Response{StatusCode: 200, Status: "200 OK", Header: http.Header{}}
	resp.Header.Set("X-Orig", "1")
	res := s.ApplyScriptResponse(f, resp, []byte("orig"), true)
	if resp.StatusCode != 418 {
		t.Errorf("状态码 = %d，期望 418", resp.StatusCode)
	}
	if f.StatusCode != 418 {
		t.Errorf("Flow.StatusCode 应同步为 418，实际 %d", f.StatusCode)
	}
	if string(res.Body) != `{"ok":false}` {
		t.Errorf("正文 = %q", string(res.Body))
	}
	if f.RespBody != `{"ok":false}` {
		t.Errorf("Flow.RespBody 应同步为改后正文，实际 %q", f.RespBody)
	}
	if resp.Header.Get("X-Orig") != "" {
		t.Error("原头应被删除")
	}
}

// ---------------------------------------------------------------------------
// 纯函数
// ---------------------------------------------------------------------------

func TestScriptCommand_PythonOnly(t *testing.T) {
	resolved, _, errText := ResolvePython("")
	if resolved == "" || errText != "" {
		t.Skip("环境里没有可用 python，跳过 scriptCommand 校验")
	}
	for _, rt := range []string{"", "auto", "python", "python3", "py"} {
		got, _, err := scriptCommand(rt, "a.py", ScriptEnv{})
		if err != nil {
			t.Errorf("scriptCommand(%q) 报错: %v", rt, err)
			continue
		}
		if got == "" {
			t.Errorf("scriptCommand(%q) 返回空路径", rt)
		}
	}
	for _, bad := range []string{"node", "nodejs", "ruby", "bash"} {
		if _, _, err := scriptCommand(bad, "a.js", ScriptEnv{}); err == nil {
			t.Errorf("不支持的解释器 %q 应当报错", bad)
		}
	}
}

func TestCloneHeaderPairs_StableOrder(t *testing.T) {
	h := http.Header{}
	h.Add("B", "2")
	h.Add("A", "1")
	h.Add("C", "3")
	h.Add("A", "0")
	a := cloneHeaderPairs(h)
	b := cloneHeaderPairs(h)
	ja, _ := json.Marshal(a)
	jb, _ := json.Marshal(b)
	if string(ja) != string(jb) {
		t.Fatalf("两次摊平结果不一致：%s vs %s", ja, jb)
	}
	want := [][2]string{{"A", "0"}, {"A", "1"}, {"B", "2"}, {"C", "3"}}
	if fmt.Sprint(a) != fmt.Sprint(want) {
		t.Fatalf("排序结果 = %v，期望 %v", a, want)
	}
}

func TestSetHeaderPairs_ReplacesAll(t *testing.T) {
	h := http.Header{}
	h.Set("Keep", "old")
	h.Set("Drop", "x")
	setHeaderPairs(h, [][2]string{{"Keep", "new"}, {"Added", "y"}})
	if h.Get("Keep") != "new" || h.Get("Added") != "y" {
		t.Fatalf("替换结果不对：%v", h)
	}
	if h.Get("Drop") != "" {
		t.Error("旧头应被整体清掉")
	}
}
