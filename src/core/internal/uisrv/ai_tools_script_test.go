package uisrv

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"qing/core/internal/ai"
	"qing/core/internal/proxy"
)

func TestAIRegistryHasScriptToolsAndNoMCPExposure(t *testing.T) {
	s := newAIServerIn(t, t.TempDir())
	reg := s.aiRegistry(t.TempDir(), ai.Profile{}, "", ai.PublicConfig{MaxSteps: 5, ToolOutputLimit: 1024}, nil)

	sf, ok := reg.Get("script_file")
	if !ok {
		t.Fatalf("missing script_file tool in registry: %v", reg.Names())
	}
	if sf.MutatingFromArgs == nil {
		t.Fatal("script_file must set MutatingFromArgs")
	}
	if sf.MutatingFromArgs(json.RawMessage(`{"action":"list"}`)) || sf.MutatingFromArgs(json.RawMessage(`{"action":"read"}`)) {
		t.Fatal("script_file list/read must not be mutating")
	}
	if !sf.MutatingFromArgs(json.RawMessage(`{"action":"write"}`)) || !sf.MutatingFromArgs(json.RawMessage(`{"action":"delete"}`)) {
		t.Fatal("script_file write/delete must be mutating")
	}

	dr, ok := reg.Get("script_dryrun")
	if !ok {
		t.Fatalf("missing script_dryrun tool in registry: %v", reg.Names())
	}
	if dr.Mutating {
		t.Fatal("script_dryrun must not be mutating")
	}

	crud, ok := reg.Get("script_rules_crud")
	if !ok {
		t.Fatalf("missing script_rules_crud tool")
	}
	for _, kw := range []string{"mitmproxy", "script_file", "script_dryrun", "flow.kill()"} {
		if !strings.Contains(crud.Description, kw) {
			t.Fatalf("script_rules_crud description missing %q: %s", kw, crud.Description)
		}
	}

	for _, name := range mcpExposedToolNames {
		if name == "script_file" || name == "script_dryrun" {
			t.Fatalf("%s must not be exposed in MCP", name)
		}
	}
}

func TestAIScriptRulesCRUD_RejectsNodeRuntime(t *testing.T) {
	s := newAIServerIn(t, t.TempDir())
	tool := s.aiToolExtRule(proxy.AIFeatureScript)
	ctx := context.Background()

	if _, err := tool.Run(ctx, json.RawMessage(`{"action":"add","item":{"name":"bad","url":"https://a.com/*","script":"scripts/a.py","runtime":"node"}}`)); err == nil {
		t.Fatal("runtime=node should be rejected")
	}
	if _, err := tool.Run(ctx, json.RawMessage(`{"action":"add","item":{"name":"ok","url":"https://a.com/*","script":"scripts/a.py","runtime":"python3"}}`)); err != nil {
		t.Fatalf("runtime=python3 should be accepted: %v", err)
	}
}

func TestAIScriptFileTool_CRUDRefCheckAndTraversal(t *testing.T) {
	s := newAIServerIn(t, t.TempDir())
	tool := s.aiToolScriptFile()
	ctx := context.Background()

	// Reject traversal & non-.py
	for _, args := range []string{
		`{"action":"write","name":"../evil.py","content":"x"}`,
		`{"action":"write","name":"sub/a.py","content":"x"}`,
		`{"action":"write","name":"a.js","content":"x"}`,
		`{"action":"write","name":"a.txt","content":"x"}`,
		`{"action":"read","name":"../config.json"}`,
		`{"action":"delete","name":"../evil.py"}`,
	} {
		if _, err := tool.Run(ctx, json.RawMessage(args)); err == nil {
			t.Fatalf("expected error for %s", args)
		}
	}

	// Write -> list -> read
	code := "def request(flow):\n    flow.request.headers['X-AI'] = '1'\n"
	writeArgs, _ := json.Marshal(map[string]any{"action": "write", "name": "ai_demo.py", "content": code})
	if _, err := tool.Run(ctx, writeArgs); err != nil {
		t.Fatalf("write: %v", err)
	}
	listRaw, err := tool.Run(ctx, json.RawMessage(`{"action":"list"}`))
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if !strings.Contains(listRaw, "ai_demo.py") {
		t.Fatalf("list missing ai_demo.py: %s", listRaw)
	}
	readRaw, err := tool.Run(ctx, json.RawMessage(`{"action":"read","name":"ai_demo.py"}`))
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	var readOut struct {
		Exists  bool   `json:"exists"`
		Content string `json:"content"`
	}
	if err := json.Unmarshal([]byte(readRaw), &readOut); err != nil || !readOut.Exists || readOut.Content != code {
		t.Fatalf("read mismatch: err=%v out=%+v", err, readOut)
	}

	// Referenced file must not be deleted
	s.srv.SetExtRules([]*proxy.ExtRule{
		{ID: "r1", Kind: proxy.ExtKindScript, URL: "https://a.com/*", Script: "scripts/ai_demo.py"},
	})
	delRaw, err := tool.Run(ctx, json.RawMessage(`{"action":"delete","name":"ai_demo.py"}`))
	if err != nil {
		t.Fatalf("delete referenced: %v", err)
	}
	var delOut struct {
		Deleted bool   `json:"deleted"`
		Reason  string `json:"reason"`
	}
	if err := json.Unmarshal([]byte(delRaw), &delOut); err != nil || delOut.Deleted || delOut.Reason != "referenced" {
		t.Fatalf("referenced delete mismatch: err=%v out=%+v", err, delOut)
	}
	if _, err := os.Stat(filepath.Join(s.scriptDir(), "ai_demo.py")); err != nil {
		t.Fatalf("referenced file should still exist: %v", err)
	}

	// Unreference -> delete succeeds
	s.srv.SetExtRules(nil)
	delRaw, err = tool.Run(ctx, json.RawMessage(`{"action":"delete","name":"ai_demo.py"}`))
	if err != nil {
		t.Fatalf("delete unreferenced: %v", err)
	}
	delOut.Deleted = false
	if err := json.Unmarshal([]byte(delRaw), &delOut); err != nil || !delOut.Deleted {
		t.Fatalf("unreferenced delete mismatch: err=%v out=%+v", err, delOut)
	}
}

func TestAIScriptDryRunTool(t *testing.T) {
	s := newAIServerIn(t, t.TempDir())
	fileTool := s.aiToolScriptFile()
	drTool := s.aiToolScriptDryRun()
	ctx := context.Background()

	// Write managed script and dry-run by name
	writeArgs, _ := json.Marshal(map[string]any{
		"action":  "write",
		"name":    "dr_test.py",
		"content": "def request(flow):\n    flow.request.headers['X-From-File'] = 'ok'\n",
	})
	if _, err := fileTool.Run(ctx, writeArgs); err != nil {
		t.Fatalf("write: %v", err)
	}
	out, err := drTool.Run(ctx, json.RawMessage(`{"name":"dr_test.py","phase":"request","sample":{"method":"GET","url":"https://example.com/a"}}`))
	if err != nil {
		t.Fatalf("dryrun by name: %v", err)
	}
	var res proxy.ScriptDryRunResult
	if err := json.Unmarshal([]byte(out), &res); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if res.Action != "modified" {
		t.Fatalf("dryrun by name action = %q (err=%q)", res.Action, res.Error)
	}

	// Reject traversal name
	if _, err := drTool.Run(ctx, json.RawMessage(`{"name":"../evil.py","phase":"request"}`)); err == nil {
		t.Fatal("expected traversal rejection")
	}

	// Dry-run with real flowId
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("pong"))
	}))
	defer upstream.Close()
	flow, err := s.srv.Replay(proxy.ReplaySpec{Method: "GET", URL: upstream.URL + "/ping"})
	if err != nil {
		t.Fatalf("replay: %v", err)
	}
	args, _ := json.Marshal(map[string]any{
		"code":   "def response(flow):\n    flow.response.headers['X-Ping'] = flow.response.get_text()\n",
		"phase":  "response",
		"flowId": flow.ID,
	})
	out, err = drTool.Run(ctx, args)
	if err != nil {
		t.Fatalf("dryrun flowId: %v", err)
	}
	res = proxy.ScriptDryRunResult{}
	if err := json.Unmarshal([]byte(out), &res); err != nil || res.Action != "modified" {
		t.Fatalf("dryrun flowId failed: err=%v res=%+v", err, res)
	}
}
