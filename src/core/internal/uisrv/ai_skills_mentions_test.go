package uisrv

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"unicode/utf8"

	"qing/core/internal/ai"
	"qing/core/internal/history"
	"qing/core/internal/proxy"
)

func TestAISkillsAndMentionsAPI(t *testing.T) {
	cfgDir := t.TempDir()
	workDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workDir, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workDir, ".git", "config"), []byte("ignore"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workDir, "main.go"), []byte("package main"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workDir, "img.png"), []byte{0x89, 0x50, 0x4e, 0x47, 0x00}, 0o644); err != nil {
		t.Fatal(err)
	}

	s := newAIServerIn(t, cfgDir)
	_, _ = s.aiStore.Update(ai.UpdateInput{WorkDir: &workDir})

	rec := httptest.NewRecorder()
	s.handleAISkills(rec, httptest.NewRequest(http.MethodGet, "/api/ai/skills", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "api-diagnose") || !strings.Contains(rec.Body.String(), "/plan") {
		t.Fatalf("GET /api/ai/skills 异常: %d %s", rec.Code, rec.Body.String())
	}

	recFile := httptest.NewRecorder()
	s.handleAIMentions(recFile, httptest.NewRequest(http.MethodGet, "/api/ai/mentions?kind=file", nil))
	if recFile.Code != http.StatusOK {
		t.Fatalf("GET /api/ai/mentions?kind=file 失败: %d", recFile.Code)
	}
	body := recFile.Body.String()
	if !strings.Contains(body, "main.go") || strings.Contains(body, ".git") || strings.Contains(body, "img.png") {
		t.Fatalf("文件检索过滤不符合预期: %s", body)
	}

	recTool := httptest.NewRecorder()
	s.handleAIMentions(recTool, httptest.NewRequest(http.MethodGet, "/api/ai/mentions?kind=tool&q=ask_user", nil))
	if recTool.Code != http.StatusOK || !strings.Contains(recTool.Body.String(), "ask_user") {
		t.Fatalf("工具检索未命中 ask_user: %d %s", recTool.Code, recTool.Body.String())
	}
}

func TestAIMentionFilesTruncatesAt64KB(t *testing.T) {
	workDir := t.TempDir()
	// 超过 4KB 的合法中文 UTF-8 文件不能被 4096 字节探针误判为二进制，且 64KB 截断后必须保持合法 UTF-8。
	bigCN := strings.Repeat("中文内容测试", (aiMentionFileMaxBytes/len("中文内容测试"))+50)
	if err := os.WriteFile(filepath.Join(workDir, "big_cn.txt"), []byte(bigCN), 0o644); err != nil {
		t.Fatal(err)
	}
	out := aiBuildMentionFilesBlock(workDir, []string{"big_cn.txt"})
	if strings.Contains(out, "已跳过二进制文件") {
		t.Fatalf("合法中文 UTF-8 文件被误判为二进制: %q", out[:min(len(out), 200)])
	}
	if !strings.Contains(out, "已截断：单文件注入上限 64KB") {
		t.Fatalf("超大文件未触发 64KB 截断提示: len=%d", len(out))
	}
	if !utf8.ValidString(out) {
		t.Fatal("截断后的注入文本不是合法 UTF-8")
	}
}

func TestAIPlanFiveStatesAndAskUserPersist(t *testing.T) {
	cfgDir := t.TempDir()
	s := newAIServerIn(t, cfgDir)
	store := s.getAIConvStore()

	var events []ai.Event
	askTool := s.aiToolAskUser(func(e ai.Event) { events = append(events, e) })
	_, err := askTool.Run(context.Background(), json.RawMessage(`{"title":"确认方案","questions":[{"title":"选哪个","type":"single","options":[{"label":"A","recommended":true}]}]}`))
	if !errors.Is(err, ai.ErrSuspendTurn) {
		t.Fatalf("ask_user 应返回 ErrSuspendTurn，实际: %v", err)
	}
	if len(events) != 1 || events[0].Type != ai.EvQuestion || events[0].Question == nil {
		t.Fatalf("ask_user 未发射 EvQuestion: %+v", events)
	}

	store.recordTurn(aiRecordTurnInput{
		ConversationID:  "conv-plan-ask",
		Plan:            &aiPlanState{Steps: []string{"S1", "S2"}, PlanStatus: []string{"doing", "pending"}},
		PendingQuestion: events[0].Question,
		Turn:            aiConvTurn{Question: "开始", Blocks: []aiTurnBlock{{Type: "question", Question: events[0].Question}}},
		Persist:         true,
	})

	// 模拟用户手动切状态 -> 置 dirty
	recP := httptest.NewRecorder()
	s.handleAIConversations(recP, httptest.NewRequest(http.MethodPatch, "/api/ai/conversations/conv-plan-ask/plan", strings.NewReader(`{"index":0,"status":"done"}`)))
	if recP.Code != http.StatusOK || !strings.Contains(recP.Body.String(), `"dirty":true`) {
		t.Fatalf("PATCH plan 失败: %d %s", recP.Code, recP.Body.String())
	}

	// 重建 Server 验证持久化与 PendingQuestion 状态
	s2 := newAIServerIn(t, cfgDir)
	rec, ok := s2.getAIConvStore().getConv("conv-plan-ask")
	if !ok || rec == nil || rec.Plan == nil || !rec.Plan.Dirty || rec.Plan.PlanStatus[0] != "done" {
		t.Fatalf("重启后清单状态不对: ok=%v rec=%+v", ok, rec)
	}
	if !rec.Meta.PendingQuestion || rec.PendingQuestion == nil {
		t.Fatalf("重启后挂起提问丢失: %+v", rec.Meta)
	}
	if _, ok := s2.getAIConvStore().resolvePendingQuestion("conv-plan-ask", rec.PendingQuestion.ID, "answered", map[string]any{"q1": "A"}); !ok {
		t.Fatal("resolvePendingQuestion 应成功解除挂起")
	}
	recAfter, _ := s2.getAIConvStore().getConv("conv-plan-ask")
	if recAfter.Meta.PendingQuestion || recAfter.PendingQuestion != nil {
		t.Fatalf("解除挂起后应清空 PendingQuestion: %+v", recAfter.Meta)
	}
}

func TestAIAskUserSuspendsRunnerAndResumes(t *testing.T) {
	cfgDir := t.TempDir()
	var reqCount atomic.Int32
	var lastReqBody string
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		lastReqBody = string(b)
		n := reqCount.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		if n == 1 {
			// 第 1 次请求同时返回 ask_user 与另一个工具：ask_user 必须立刻挂起，跳过第 2 个工具，不再发起第 2 次模型请求。
			askArgs := `{"title":"需要确认","questions":[{"id":"q1","title":"目标环境","type":"single","options":[{"label":"测试环境","recommended":true}]}]}`
			frame, _ := json.Marshal(map[string]any{
				"choices": []any{map[string]any{
					"delta": map[string]any{
						"tool_calls": []any{
							map[string]any{"index": 0, "id": "tc_ask", "type": "function", "function": map[string]any{"name": "ask_user", "arguments": askArgs}},
							map[string]any{"index": 1, "id": "tc_skip", "type": "function", "function": map[string]any{"name": "list_flows", "arguments": "{}"}},
						},
					},
				}},
			})
			_, _ = io.WriteString(w, "data: "+string(frame)+"\n\ndata: [DONE]\n\n")
			return
		}
		frame, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{"delta": map[string]any{"content": "收到，按测试环境继续。"}}}})
		_, _ = io.WriteString(w, "data: "+string(frame)+"\n\ndata: [DONE]\n\n")
	}))
	defer model.Close()

	s := newAIServerIn(t, cfgDir)
	cfgBody := `{"profiles":[{"id":"p1","name":"t","baseUrl":` + jsonStr(model.URL) + `,"model":"m1","apiKey":"k"}],"activeProfile":"p1"}`
	recCfg := httptest.NewRecorder()
	s.handleAIConfig(recCfg, httptest.NewRequest(http.MethodPost, "/api/ai/config", strings.NewReader(cfgBody)))
	if recCfg.Code != http.StatusOK {
		t.Fatalf("配置失败: %d %s", recCfg.Code, recCfg.Body.String())
	}

	// 第 1 轮：触发 ask_user 挂起
	rec1 := httptest.NewRecorder()
	s.handleAIChat(rec1, httptest.NewRequest(http.MethodPost, "/api/ai/chat", strings.NewReader(`{"conversationId":"conv-suspend","message":"帮我排查"}`)))
	if rec1.Code != http.StatusOK {
		t.Fatalf("chat1 失败: %d %s", rec1.Code, rec1.Body.String())
	}
	if got := reqCount.Load(); got != 1 {
		t.Fatalf("ask_user 挂起后不应再请求模型，实际请求次数=%d", got)
	}
	if strings.Contains(rec1.Body.String(), `"tool":"list_flows"`) {
		t.Fatalf("ask_user 挂起后同轮后续工具 list_flows 应被跳过: %s", rec1.Body.String())
	}

	// 模拟重启并校验持久化状态与 tool_call_id 完整性
	s2 := newAIServerIn(t, cfgDir)
	rec, ok := s2.getAIConvStore().getConv("conv-suspend")
	if !ok || rec == nil || rec.PendingQuestion == nil || !rec.Meta.PendingQuestion {
		t.Fatalf("重启后应保留 PendingQuestion: ok=%v rec=%+v", ok, rec)
	}
	var toolIDs []string
	for _, m := range rec.Messages {
		if m.Role == ai.RoleTool {
			toolIDs = append(toolIDs, m.ToolCallID)
		}
	}
	if strings.Join(toolIDs, ",") != "tc_ask,tc_skip" {
		t.Fatalf("原生协议 tool_call_id 未对齐: %v", toolIDs)
	}

	// 同时写入一条脏计划，验证第 2 轮提交答复后静默同步且清除 dirty
	rec.Plan = &aiPlanState{Steps: []string{"查日志"}, PlanStatus: []string{"pending"}}
	s2.getAIConvStore().recordTurn(aiRecordTurnInput{
		ConversationID: "conv-suspend",
		Plan:           rec.Plan,
		Turn:           aiConvTurn{Question: "seed"},
		Persist:        true,
	})
	recP := httptest.NewRecorder()
	s2.handleAIConversations(recP, httptest.NewRequest(http.MethodPatch, "/api/ai/conversations/conv-suspend/plan", strings.NewReader(`{"index":0,"status":"done"}`)))
	if recP.Code != http.StatusOK {
		t.Fatalf("PATCH plan 失败: %d", recP.Code)
	}

	// 第 2 轮：提交 questionResponse 续跑
	qResp := `{"conversationId":"conv-suspend","questionResponse":{"questionId":` + jsonStr(rec.PendingQuestion.ID) + `,"answers":{"q1":"测试环境"}}}`
	rec2 := httptest.NewRecorder()
	s2.handleAIChat(rec2, httptest.NewRequest(http.MethodPost, "/api/ai/chat", strings.NewReader(qResp)))
	if rec2.Code != http.StatusOK {
		t.Fatalf("chat2 失败: %d %s", rec2.Code, rec2.Body.String())
	}
	if !strings.Contains(lastReqBody, "测试环境") || !strings.Contains(lastReqBody, "用户已手动更新工作清单状态") {
		t.Fatalf("续跑请求未带入答复或脏清单同步:\n%s", lastReqBody)
	}
	recAfter, _ := s2.getAIConvStore().getConv("conv-suspend")
	if recAfter.Meta.PendingQuestion || recAfter.PendingQuestion != nil {
		t.Fatalf("续跑后应清除挂起提问: %+v", recAfter.Meta)
	}
	if recAfter.Plan == nil || recAfter.Plan.Dirty {
		t.Fatalf("脏清单同步后应清除 dirty 标志: %+v", recAfter.Plan)
	}
}

func TestAIMentionsFlowsIncludesHistory(t *testing.T) {
	s := newTestServerWithProxy(t)
	s.hist = history.New(t.TempDir())

	_, _, err := s.hist.Save(history.SaveInput{
		AppRunID:  "run-1",
		StartedAt: 1700000000000,
		Reason:    "manual",
		Flows: []history.FlowInput{
			{
				Flow: &proxy.Flow{
					ID:         "hist-f1",
					Method:     "POST",
					URL:        "https://api.example.com/v1/orders",
					Host:       "api.example.com",
					StatusCode: 201,
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("Save history: %v", err)
	}

	rec := httptest.NewRecorder()
	s.handleAIMentions(rec, httptest.NewRequest(http.MethodGet, "/api/ai/mentions?kind=flow&q=orders", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/ai/mentions?kind=flow = %d: %s", rec.Code, rec.Body.String())
	}
	var resp struct {
		Items []aiMentionItem `json:"items"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("Unmarshal: %v", err)
	}
	if len(resp.Items) != 1 {
		t.Fatalf("期望命中 1 条历史抓包，实得 %+v", resp.Items)
	}
	if resp.Items[0].ID != "hist-f1" || resp.Items[0].Batch == "" || resp.Items[0].BatchLabel == "" {
		t.Fatalf("历史抓包 mention 字段不完整: %+v", resp.Items[0])
	}
}
