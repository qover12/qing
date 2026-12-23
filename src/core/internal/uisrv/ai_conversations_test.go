package uisrv

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"qing/core/internal/ai"
)

func TestAIProjectsCRUDAndDeletePolicy(t *testing.T) {
	dir := t.TempDir()
	projDir := filepath.Join(t.TempDir(), "my-repo")
	if err := os.MkdirAll(projDir, 0o755); err != nil {
		t.Fatal(err)
	}
	s := newAIServerIn(t, dir)

	// 添加项目
	body, _ := json.Marshal(map[string]any{"path": projDir})
	req := httptest.NewRequest(http.MethodPost, "/api/ai/projects", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	s.handleAIProjects(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /api/ai/projects = %d: %s", rec.Code, rec.Body.String())
	}
	var addOut struct {
		Project aiProject `json:"project"`
		Existed bool      `json:"existed"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &addOut); err != nil {
		t.Fatal(err)
	}
	if addOut.Project.ID == "" || addOut.Project.Name != "my-repo" || addOut.Existed {
		t.Fatalf("意外的返回: %+v", addOut)
	}

	// 同路径去重
	reqDup := httptest.NewRequest(http.MethodPost, "/api/ai/projects", bytes.NewReader(body))
	reqDup.Header.Set("Content-Type", "application/json")
	recDup := httptest.NewRecorder()
	s.handleAIProjects(recDup, reqDup)
	var dupOut struct {
		Project aiProject `json:"project"`
		Existed bool      `json:"existed"`
	}
	_ = json.Unmarshal(recDup.Body.Bytes(), &dupOut)
	if !dupOut.Existed || dupOut.Project.ID != addOut.Project.ID {
		t.Fatalf("同路径应去重返回已有项目: %+v", dupOut)
	}

	// 重命名 + 折叠态
	patchBody := `{"name":"核心仓库","collapsed":true}`
	reqP := httptest.NewRequest(http.MethodPatch, "/api/ai/projects/"+addOut.Project.ID, strings.NewReader(patchBody))
	reqP.Header.Set("Content-Type", "application/json")
	recP := httptest.NewRecorder()
	s.handleAIProjects(recP, reqP)
	if recP.Code != http.StatusOK || !strings.Contains(recP.Body.String(), `"核心仓库"`) || !strings.Contains(recP.Body.String(), `"collapsed":true`) {
		t.Fatalf("PATCH 项目失败: %d %s", recP.Code, recP.Body.String())
	}

	// 绑定一条对话到该项目，然后移除项目（默认不删对话）
	s.getAIConvStore().recordTurn(aiRecordTurnInput{
		ConversationID: "conv-1",
		ProjectID:      addOut.Project.ID,
		Turn:           aiConvTurn{Question: "排查接口超时", Blocks: []aiTurnBlock{{Type: "text", Content: "已完成"}}},
		Persist:        true,
	})
	reqDel := httptest.NewRequest(http.MethodDelete, "/api/ai/projects/"+addOut.Project.ID, nil)
	reqDel.Header.Set("Content-Type", "application/json")
	recDel := httptest.NewRecorder()
	s.handleAIProjects(recDel, reqDel)
	if recDel.Code != http.StatusOK {
		t.Fatalf("DELETE 项目失败: %d %s", recDel.Code, recDel.Body.String())
	}

	// 磁盘目录必须完好无损，且对话迁回未分组
	if st, err := os.Stat(projDir); err != nil || !st.IsDir() {
		t.Fatalf("移除项目不得删除本地目录: %v", err)
	}
	meta, ok := s.getAIConvStore().getMeta("conv-1")
	if !ok || meta.ProjectID != "" {
		t.Fatalf("移除项目后对话应迁回未分组: ok=%v meta=%+v", ok, meta)
	}
}

func TestAIConversationsPersistHydrateAndWorkDirOverride(t *testing.T) {
	dir := t.TempDir()
	projDir := filepath.Join(t.TempDir(), "proj-a")
	if err := os.MkdirAll(projDir, 0o755); err != nil {
		t.Fatal(err)
	}
	globalDir := filepath.Join(t.TempDir(), "global-dir")
	if err := os.MkdirAll(globalDir, 0o755); err != nil {
		t.Fatal(err)
	}

	var seenPrompts string
	model := captureModel(t, &seenPrompts)
	defer model.Close()

	s := newAIServerIn(t, dir)
	cfgBody := `{"workDir":` + jsonStr(globalDir) + `,"profiles":[{"id":"p1","name":"t","baseUrl":` + jsonStr(model.URL) + `,"model":"m1","apiKey":"k"}],"activeProfile":"p1"}`
	recCfg := httptest.NewRecorder()
	s.handleAIConfig(recCfg, httptest.NewRequest(http.MethodPost, "/api/ai/config", strings.NewReader(cfgBody)))
	if recCfg.Code != http.StatusOK {
		t.Fatalf("配置失败: %d %s", recCfg.Code, recCfg.Body.String())
	}

	proj, _, err := s.getAIConvStore().addProject("zh-CN", "A项目", projDir)
	if err != nil {
		t.Fatal(err)
	}

	// 在项目下发第一轮消息
	chatReq := map[string]any{
		"conversationId": "conv-persist-1",
		"projectId":      proj.ID,
		"message":        "帮我分析第一条登录请求",
		"flowSnaps": []aiFlowSnap{
			{ID: "ghost-flow-1", Method: "POST", StatusCode: 200, URL: "https://api.example.com/login"},
		},
	}
	rawChat, _ := json.Marshal(chatReq)
	recChat := httptest.NewRecorder()
	s.handleAIChat(recChat, httptest.NewRequest(http.MethodPost, "/api/ai/chat", bytes.NewReader(rawChat)))
	if recChat.Code != http.StatusOK {
		t.Fatalf("chat 失败: %d %s", recChat.Code, recChat.Body.String())
	}

	// 验证全局 workDir 未被修改，但运行中的 runner 使用了项目目录
	if gotGlobal := s.aiStore.Snapshot().WorkDir; gotGlobal != globalDir {
		t.Fatalf("全局 workDir 被意外改写: got=%q want=%q", gotGlobal, globalDir)
	}
	conv := s.aiConvFor("conv-persist-1")
	if conv.runner == nil || conv.runner.WorkDir != projDir {
		t.Fatalf("对话 runner.WorkDir 应为项目目录 %q，实际 %+v", projDir, conv.runner)
	}

	// 模拟重启：用同一配置目录构造全新的 Server
	s2 := newAIServerIn(t, dir)
	recList := httptest.NewRecorder()
	s2.handleAIConversations(recList, httptest.NewRequest(http.MethodGet, "/api/ai/conversations", nil))
	if recList.Code != http.StatusOK {
		t.Fatalf("重启后列表失败: %d", recList.Code)
	}
	var listOut struct {
		Projects      []aiProject      `json:"projects"`
		Conversations []aiConvListItem `json:"conversations"`
	}
	if err := json.Unmarshal(recList.Body.Bytes(), &listOut); err != nil {
		t.Fatal(err)
	}
	if len(listOut.Projects) != 1 || len(listOut.Conversations) != 1 {
		t.Fatalf("重启后数量不对: projects=%d convs=%d", len(listOut.Projects), len(listOut.Conversations))
	}
	if listOut.Conversations[0].Title != "帮我分析第一条登录请求" || listOut.Conversations[0].ProjectID != proj.ID {
		t.Fatalf("元数据不对: %+v", listOut.Conversations[0])
	}

	// 读详情：校验失活抓包会话标记为 live=false
	recDet := httptest.NewRecorder()
	s2.handleAIConversations(recDet, httptest.NewRequest(http.MethodGet, "/api/ai/conversations/conv-persist-1", nil))
	if recDet.Code != http.StatusOK {
		t.Fatalf("读详情失败: %d %s", recDet.Code, recDet.Body.String())
	}
	var detOut struct {
		Conversation aiConvRecord `json:"conversation"`
	}
	if err := json.Unmarshal(recDet.Body.Bytes(), &detOut); err != nil {
		t.Fatal(err)
	}
	if len(detOut.Conversation.FlowSnaps) != 1 || detOut.Conversation.FlowSnaps[0].Live {
		t.Fatalf("失活实时会话应保留快照且 live=false: %+v", detOut.Conversation.FlowSnaps)
	}
	if len(detOut.Conversation.Turns) != 1 || len(detOut.Conversation.Turns[0].Blocks) == 0 {
		t.Fatalf("缺少回放块: %+v", detOut.Conversation.Turns)
	}

	// 重启后直接续聊：模型必须收到第一轮消息作为历史上下文
	seenPrompts = ""
	chatReq2 := map[string]any{
		"conversationId": "conv-persist-1",
		"message":        "继续看第二点",
	}
	rawChat2, _ := json.Marshal(chatReq2)
	recChat2 := httptest.NewRecorder()
	s2.handleAIChat(recChat2, httptest.NewRequest(http.MethodPost, "/api/ai/chat", bytes.NewReader(rawChat2)))
	if recChat2.Code != http.StatusOK {
		t.Fatalf("续聊失败: %d %s", recChat2.Code, recChat2.Body.String())
	}
	if !strings.Contains(seenPrompts, "帮我分析第一条登录请求") || !strings.Contains(seenPrompts, "继续看第二点") {
		t.Fatalf("重启后续聊未带入历史上下文:\n%s", seenPrompts)
	}
}

func TestAILegacyHistoryMigration(t *testing.T) {
	dir := t.TempDir()
	s := newAIServerIn(t, dir)
	day := time.Now().Format("2006-01-02")

	s.appendAIHistory(aiHistoryRecord{TS: day + "T10:00:00Z", ConversationID: "old-c1", Question: "旧问题1", Answer: "旧回答1", FlowIDs: []string{"f1"}})
	s.appendAIHistory(aiHistoryRecord{TS: day + "T10:01:00Z", ConversationID: "old-c1", Question: "旧问题2", Answer: "旧回答2"})
	s.appendAIHistory(aiHistoryRecord{TS: day + "T10:05:00Z", ConversationID: "task:t-daily", Question: "[定时任务 每日巡检｜定时] 检查错误", Answer: "一切正常"})

	// 重建 Server 触发首次幂等迁移
	s2 := newAIServerIn(t, dir)
	metas := s2.getAIConvStore().listMetas()
	if len(metas) != 2 {
		t.Fatalf("期望迁移 2 条对话，实际 %d: %+v", len(metas), metas)
	}
	rec1, ok := s2.getAIConvStore().getConv("old-c1")
	if !ok || len(rec1.Turns) != 2 || rec1.Meta.Kind != aiConvKindChat || rec1.Meta.ProjectID != "" {
		t.Fatalf("普通旧对话迁移异常: ok=%v rec=%+v", ok, rec1)
	}
	recTask, ok := s2.getAIConvStore().getConv("task:t-daily")
	if !ok || recTask.Meta.Kind != aiConvKindTask || recTask.Meta.Title != "每日巡检" {
		t.Fatalf("定时任务旧记录迁移异常: ok=%v rec=%+v", ok, recTask)
	}
	// 原 JSONL 文件必须保留
	if _, err := os.Stat(filepath.Join(dir, aiHistoryDirName, day+".jsonl")); err != nil {
		t.Fatalf("迁移不应删除原始 jsonl 文件: %v", err)
	}
}

func TestAIConversationsHistoryDisabledMemoryOnly(t *testing.T) {
	dir := t.TempDir()
	s := newAIServerIn(t, dir)
	model := fakeModel(t, "内存回复")
	defer model.Close()

	cfgBody := `{"historyEnabled":false,"profiles":[{"id":"p1","name":"t","baseUrl":` + jsonStr(model.URL) + `,"model":"m1","apiKey":"k"}],"activeProfile":"p1"}`
	recCfg := httptest.NewRecorder()
	s.handleAIConfig(recCfg, httptest.NewRequest(http.MethodPost, "/api/ai/config", strings.NewReader(cfgBody)))
	if recCfg.Code != http.StatusOK {
		t.Fatalf("配置失败: %d", recCfg.Code)
	}

	chat := `{"conversationId":"mem-c1","message":"无痕测试"}`
	recChat := httptest.NewRecorder()
	s.handleAIChat(recChat, httptest.NewRequest(http.MethodPost, "/api/ai/chat", strings.NewReader(chat)))
	if recChat.Code != http.StatusOK {
		t.Fatalf("chat 失败: %d", recChat.Code)
	}

	// 当次进程内存可读
	if _, ok := s.getAIConvStore().getConv("mem-c1"); !ok {
		t.Fatal("关闭落盘时当次进程内存仍应支持切回对话")
	}
	// 磁盘不落对话文件
	if _, err := os.Stat(filepath.Join(dir, aiConvDirName, aiConvSubDir, aiConvFileName("mem-c1"))); !os.IsNotExist(err) {
		t.Fatalf("historyEnabled=false 不应落盘对话文件: %v", err)
	}
}

func TestAITaskAggregatesIntoConversation(t *testing.T) {
	dir := t.TempDir()
	s := newAIServerIn(t, dir)
	model := fakeModel(t, "巡检结果：无 5xx")
	defer model.Close()

	cfgBody := `{"profiles":[{"id":"p1","name":"t","baseUrl":` + jsonStr(model.URL) + `,"model":"m1","apiKey":"k"}],"activeProfile":"p1","tasks":[{"id":"t1","name":"接口巡检","prompt":"查 5xx","everyMinutes":10,"enabled":true}]}`
	recCfg := httptest.NewRecorder()
	s.handleAIConfig(recCfg, httptest.NewRequest(http.MethodPost, "/api/ai/config", strings.NewReader(cfgBody)))
	if recCfg.Code != http.StatusOK {
		t.Fatalf("配置失败: %d %s", recCfg.Code, recCfg.Body.String())
	}

	for i := 0; i < 2; i++ {
		recRun := httptest.NewRecorder()
		s.handleAITaskRun(recRun, httptest.NewRequest(http.MethodPost, "/api/ai/tasks/run", strings.NewReader(`{"id":"t1"}`)))
		if recRun.Code != http.StatusOK || !strings.Contains(recRun.Body.String(), `"status":"ok"`) {
			t.Fatalf("第 %d 次运行任务失败: %d %s", i+1, recRun.Code, recRun.Body.String())
		}
	}

	conv, ok := s.getAIConvStore().getConv("task:t1")
	if !ok || conv.Meta.Kind != aiConvKindTask || conv.Meta.Title != "接口巡检" || len(conv.Turns) != 2 {
		t.Fatalf("同一任务两次执行应聚合为 1 条任务对话且含 2 轮: ok=%v conv=%+v", ok, conv)
	}
	var _ = ai.RoleAssistant
}

func TestAISidebarContracts(t *testing.T) {
	read := func(rel string) string {
		t.Helper()
		b, err := uiFS.ReadFile(rel)
		if err != nil {
			t.Fatalf("读取 %s 失败: %v", rel, err)
		}
		return string(b)
	}
	html := read("index.html")
	sidebarJS := read("web/js/ai_sidebar.js")
	dialogsCSS := read("web/css/dialogs_extra.css")

	for _, want := range []string{
		`src="/web/js/ai_sidebar.js"`,
		`id="aiSidebarToggle"`,
		`id="aiProjBadge"`,
		`id="aiSbNewBtn"`,
		`id="aiSbAddProjBtn"`,
		`id="aiConvSearch"`,
		`id="aiSidebarSplitter"`,
		`id="aiSbMenu"`,
		`id="aiSbSubMenu"`,
		`id="aiPromptDlg"`,
	} {
		if !strings.Contains(html, want) {
			t.Fatalf("index.html 缺少侧栏契约节点 %q", want)
		}
	}
	for _, want := range []string{
		"window.AISIDEBAR",
		"LAYER.reg(",
		"SUBHOVER.reg(",
		"aiSidebarSplitter",
		"bindSplitter",
		"/api/ai/conversations",
		"/api/ai/projects",
	} {
		if !strings.Contains(sidebarJS, want) {
			t.Fatalf("ai_sidebar.js 缺少关键实现 %q", want)
		}
	}
	for _, want := range []string{
		".ai-sb-splitter",
		".ai-conv-stage",
		".ai-sb-badge.is-running",
		".ai-sb-badge.is-approval",
		"#aiPromptDlg",
	} {
		if !strings.Contains(dialogsCSS, want) {
			t.Fatalf("dialogs_extra.css 缺少样式规则 %q", want)
		}
	}
}
