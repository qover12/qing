package uisrv

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"qing/core/internal/ai"
	"qing/core/internal/i18n"
	"strings"
	"sync"
	"time"
)

// aiContextBodyLimit 是喂给模型的单条正文上限（SPEC §4.1：默认 64KB）。
const aiContextBodyLimit = 64 * 1024

// aiConv 是一条对话的服务端状态。
// runMu 串行化同一对话的执行轮次，防止插队（先 stop 再立刻发起新 chat）时并发读写 messages。
type aiConv struct {
	mu               sync.Mutex
	runMu            sync.Mutex
	running          bool
	turnSeq          int64
	messages         []ai.Message
	runner           *ai.Runner
	cancel           context.CancelFunc
	flowIDs          []string
	lastCtxKey       string
	projectID        string
	pendingApprovals map[string]bool
	activeRecorder   *aiTurnRecorder
}

// aiFlowRef 是前端选中的一条会话及其来源批次。
// Batch 为空 = 实时列表；file:... = 文件标签；fav:/fav = 我的收藏；其它 = 历史批次。
type aiFlowRef struct {
	ID    string `json:"id"`
	Batch string `json:"batch,omitempty"`
}

// initAI 在 New 里调用：把 AI 配置/客户端/对话表挂到 Server 上。
func (a *Server) initAI() {
	if a.configPath != "" {
		a.aiStore = ai.NewStoreInDir(filepath.Dir(a.configPath))
		a.aiConvStore = newAIConvStore(filepath.Dir(a.configPath))
	} else {
		a.aiConvStore = newAIConvStore("")
	}
	a.aiClient = ai.NewClient()
	a.aiConvs = map[string]*aiConv{}
	a.aiWorkDirDefault = defaultAIWorkDir()
	if a.configPath != "" {
		a.aiOutputs = ai.NewOutputStore(filepath.Join(filepath.Dir(a.configPath), "ai-output"))
	}
}

// defaultAIWorkDir 是「用户没设工作目录」时的回退根目录（**不落盘**，只在运行时生效）。
//
// 取值顺序（存在即用）：exe 旁的 `..\qing` → `..\..\qing` → 当前目录下的 `qing` → exe 目录。
// 前两条服务于「本仓库里跑本体/内核」这一主用途（便于 AI 读写本项目源码）；
// 交付到别处时自然落到「exe 所在目录」，也是合理的默认。
func defaultAIWorkDir() string {
	tryDirs := make([]string, 0, 6)
	if exe, err := os.Executable(); err == nil && exe != "" {
		d := filepath.Dir(exe)
		tryDirs = append(tryDirs,
			filepath.Join(d, "..", "qing"),
			filepath.Join(d, "..", "..", "qing"),
		)
	}
	if wd, err := os.Getwd(); err == nil && wd != "" {
		tryDirs = append(tryDirs, filepath.Join(wd, "qing"))
	}
	for _, c := range tryDirs {
		if st, err := os.Stat(c); err == nil && st.IsDir() {
			return filepath.Clean(c)
		}
	}
	if wd, err := os.Getwd(); err == nil && wd != "" {
		return wd
	}
	if exe, err := os.Executable(); err == nil && exe != "" {
		return filepath.Dir(exe)
	}
	return ""
}

// aiWorkDir 返回实际使用的工作目录：设置里填了就用它，否则用运行时回退。
func (a *Server) aiWorkDir(cfg ai.PublicConfig) string {
	if strings.TrimSpace(cfg.WorkDir) != "" {
		return strings.TrimSpace(cfg.WorkDir)
	}
	return a.aiWorkDirDefault
}

// ---- 配置 ----

func (a *Server) aiConfigPayload() map[string]any {
	snap := a.aiStore.Snapshot()
	return map[string]any{
		"config":    snap,
		"presets":   ai.Presets(),
		"templates": ai.DefaultTaskTemplates(),
		// effectiveWorkDir 是「实际会用哪个目录」——设置里没填时由后端给出回退值，
		// 前端把它当占位提示显示（避免用户以为「空 = 没有工作目录」）。
		"effectiveWorkDir": a.aiWorkDir(snap),
		// effectiveSearchUrl 同理：web_search 实际打哪个地址（空 = 内置默认）。
		"effectiveSearchUrl": a.aiSearchURL(snap),
		// 可选的官方搜索源（供设置页渲染下拉）。
		"searchProviders": func() []map[string]string {
			names := ai.SearchProviderNames()
			out := make([]map[string]string, 0, len(names))
			for _, id := range ai.SearchProviderIDs() {
				out = append(out, map[string]string{"id": id, "name": names[id]})
			}
			return out
		}(),
	}
}

// aiSearchURL 返回实际使用的搜索地址模板（空 = 内置默认）。
func (a *Server) aiSearchURL(cfg ai.PublicConfig) string {
	if s := strings.TrimSpace(cfg.SearchURL); s != "" {
		return s
	}
	return ai.DefaultSearchURL
}

func (a *Server) handleAIConfig(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, 200, a.aiConfigPayload())

	case http.MethodPut, http.MethodPost:
		raw, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
		if err != nil {
			http.Error(w, "read body: "+err.Error(), http.StatusBadRequest)
			return
		}
		in, err := ai.DecodeUpdate(raw)
		if err != nil {
			http.Error(w, "invalid json: "+err.Error(), http.StatusBadRequest)
			return
		}
		if _, err := a.aiStore.Update(in); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		// 热同步：改完就生效，不必让用户去点「重置 Token」。
		// （此前缺这一行，导致 MCP 侧一直按进程启动时的旧档位执行 ——
		// 最危险的方向是「降成只读后写工具照样能跑」。）
		a.syncMCPRunnerFromConfig()
		writeJSON(w, 200, a.aiConfigPayload())

	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

// handleAIPing 探测接入点连通性：既支持按已存 profileId 探测，也支持编辑器未保存草稿直测
// （对齐 handleAIModels 的 POST 契约：baseUrl/model/headers 优先取草稿，apiKey 为空且未勾 clearKey 时回退已存 Key）。
func (a *Server) handleAIPing(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var in struct {
		ProfileID string            `json:"profileId"`
		BaseURL   string            `json:"baseUrl"`
		APIKey    string            `json:"apiKey"`
		ClearKey  bool              `json:"clearKey"`
		Model     string            `json:"model"`
		Headers   map[string]string `json:"headers"`
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		http.Error(w, "read body: "+err.Error(), http.StatusBadRequest)
		return
	}
	if strings.TrimSpace(string(raw)) != "" {
		if err := json.Unmarshal(raw, &in); err != nil {
			http.Error(w, "invalid json: "+err.Error(), http.StatusBadRequest)
			return
		}
	}

	var (
		prof ai.Profile
		key  string
	)
	if id := strings.TrimSpace(in.ProfileID); id != "" {
		stored, ok := a.aiStore.GetProfile(id)
		if !ok {
			if strings.TrimSpace(in.BaseURL) == "" {
				http.Error(w, a.tReq(r, i18n.KeyCoreErrAiProfileNotFound), http.StatusBadRequest)
				return
			}
		} else {
			prof = stored
			if in.APIKey == "" && !in.ClearKey {
				k, err := a.aiStore.ResolveKey(id)
				if err != nil {
					http.Error(w, err.Error(), http.StatusBadRequest)
					return
				}
				key = k
			}
		}
	}
	if u := strings.TrimSpace(in.BaseURL); u != "" {
		prof.BaseURL = u
	}
	if m := strings.TrimSpace(in.Model); m != "" {
		prof.Model = m
	} else if prof.Model == "" && len(prof.Models) > 0 {
		prof.Model = prof.Models[0]
	}
	if in.APIKey != "" {
		key = in.APIKey
	} else if in.ClearKey {
		key = ""
	}
	if len(in.Headers) > 0 {
		prof.Headers = in.Headers
	}
	if strings.TrimSpace(prof.BaseURL) == "" {
		http.Error(w, a.tReq(r, i18n.KeyCoreErrAiBaseUrlEmpty), http.StatusBadRequest)
		return
	}
	if strings.TrimSpace(prof.Model) == "" {
		// 尚未填模型时退化为探测上游 /models，填完 Base URL 与 Key 即可先验证连通性。
		if _, err := a.aiClient.ListModels(r.Context(), prof, key); err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		writeJSON(w, 200, map[string]any{"status": "ok"})
		return
	}
	if err := a.aiClient.PingProfile(r.Context(), prof, key); err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	writeJSON(w, 200, map[string]any{"status": "ok"})
}

// handleAIModels 拉取上游的模型清单与能力元数据（「是否支持思考 / 档位」以上游为准）。
//
// 两种用法：
//
// GET /api/ai/models?profileId=X 用已存的 profile（Key 走 DPAPI 解密）
// POST /api/ai/models {baseUrl,apiKey,headers,profileId?}
// 用**编辑器里现填的**参数（新增 profile 还没保存时也能「从上游获取」）；
// apiKey 为空且给了 profileId ⇒ 回退用已存的 Key（用户没重新输 Key 的常见情形）。
func (a *Server) handleAIModels(w http.ResponseWriter, r *http.Request) {
	var (
		prof ai.Profile
		key  string
	)
	switch r.Method {
	case http.MethodGet:
		id := strings.TrimSpace(r.URL.Query().Get("profileId"))
		if id == "" {
			id = a.aiStore.Snapshot().ActiveID
		}
		p, ok := a.aiStore.GetProfile(id)
		if !ok {
			http.Error(w, a.tReq(r, i18n.KeyCoreErrAiProfileNotFound), http.StatusBadRequest)
			return
		}
		prof = p
		key, _ = a.aiStore.ResolveKey(id)

	case http.MethodPost:
		var in struct {
			ProfileID string            `json:"profileId"`
			BaseURL   string            `json:"baseUrl"`
			APIKey    string            `json:"apiKey"`
			Headers   map[string]string `json:"headers"`
		}
		raw, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
		if err := json.Unmarshal(raw, &in); err != nil {
			http.Error(w, "invalid json: "+err.Error(), http.StatusBadRequest)
			return
		}
		var stored ai.Profile
		if in.ProfileID != "" {
			if p, ok := a.aiStore.GetProfile(in.ProfileID); ok {
				stored = p
			}
		}
		prof = stored
		prof.BaseURL = strings.TrimSpace(in.BaseURL)
		if prof.BaseURL == "" {
			prof.BaseURL = stored.BaseURL
		}
		key = in.APIKey
		if key == "" && in.ProfileID != "" {
			key, _ = a.aiStore.ResolveKey(in.ProfileID)
		}
		if len(in.Headers) > 0 {
			prof.Headers = in.Headers
		}

	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	if strings.TrimSpace(prof.BaseURL) == "" {
		http.Error(w, a.tReq(r, i18n.KeyCoreErrAiBaseUrlEmpty), http.StatusBadRequest)
		return
	}
	models, err := a.aiClient.ListModels(r.Context(), prof, key)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	writeJSON(w, 200, map[string]any{"status": "ok", "models": models})
}

// ---- 对话（SSE）----
func (a *Server) handleAIChat(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	fl, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, 32<<20)) // 放宽到 32MB：要装 base64 图片（单轮 ≤4 张 × ≤5MB）
	if err != nil {
		http.Error(w, "read body: "+err.Error(), http.StatusBadRequest)
		return
	}
	var in struct {
		ConversationID string   `json:"conversationId"`
		ProjectID      string   `json:"projectId"`
		FlowIDs        []string `json:"flowIds"`
		Message        string   `json:"message"`
		Permission     string   `json:"permission"`
		ProfileID      string   `json:"profileId"`
		// Model 是本轮指定的模型（AI 窗口的模型浮层）。空 = 用 profile 的默认模型；
		// 非空只覆盖**这一次请求**，不回写 profile（与 reasoningEffort 同口径）。
		Model string `json:"model"`
		// ReasoningEffort 是**本轮**的思考档位覆盖（AI 窗口底部的档位下拉）。
		//
		// 为什么单独加：profile 里的 `reasoningEffort` 是「持久默认值」，而档位在设置页
		// 「默认不预选」（跟随上游）。实测 Workbuddy 这类网关**不带** reasoning_effort 时
		// 会把本该独立的 reasoning 字段**并进正文 content** ⇒ UI 思考框空白、答案里却带推理。
		// 所以运行时需要一个能按轮覆盖、且**不污染 profile** 的入口。
		// 空 = 不覆盖（用 profile 的值）。
		ReasoningEffort string `json:"reasoningEffort"`
		// Images 是随本轮发送的图片（多模态）。服务端会再做一次兜底校验。
		Images []ai.ImageRef `json:"images"`
		// Flows 是前端**内联**带过来的会话正文（原样是 proxy.Flow 的 JSON）。
		//
		// 为什么需要它：会话可能只存在于「历史批次」里 —— 批次是**纯前端**概念
		// （IndexedDB），后端实时列表里根本没有 ⇒ 只靠 flowIds 查不到正文。
		// 有了它，实时会话与历史批次就走同一条路（前端能拿到什么就送什么）。
		Flows json.RawMessage `json:"flows"`
		// FlowRefs 是选中会话的权威定位（id + 来源批次）。
		// Flows 只是摘要，正文/头可能缺失；有 FlowRefs 时后端按来源回源取完整件。
		FlowRefs []aiFlowRef `json:"flowRefs"`
		// FlowSnaps 是选中抓包会话的轻量展示快照，用于重启后恢复侧栏/顶部芯片。
		FlowSnaps []aiFlowSnap `json:"flowSnaps"`
		// SkillIDs 是本轮通过 / 激活的技能 ID（单轮生效）。
		SkillIDs []string `json:"skillIds"`
		// PlanMode 表示本轮是否开启计划模式开关。
		PlanMode bool `json:"planMode"`
		// MentionFiles 是本轮通过 @ 引用的工作目录相对路径文件。
		MentionFiles []string `json:"mentionFiles"`
		// MentionTools 是本轮通过 @ 软引导优先调用的内置工具名。
		MentionTools []string `json:"mentionTools"`
		// QuestionResponse 用于提交或跳过挂起的 ask_user 提问卡片。
		QuestionResponse *struct {
			QuestionID string         `json:"questionId"`
			Skipped    bool           `json:"skipped,omitempty"`
			Answers    map[string]any `json:"answers,omitempty"`
		} `json:"questionResponse,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		http.Error(w, "invalid json: "+err.Error(), http.StatusBadRequest)
		return
	}
	if strings.TrimSpace(in.Message) == "" && len(in.Images) == 0 && in.QuestionResponse == nil {
		http.Error(w, a.tReq(r, i18n.KeyCoreErrAiMsgEmpty), http.StatusBadRequest)
		return
	}
	if err := ai.ValidateImages(in.Images); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	cfg := a.aiStore.Snapshot()
	if in.ConversationID == "" {
		in.ConversationID = fmt.Sprintf("conv-%d", time.Now().UnixNano())
	}
	profID := in.ProfileID
	if profID == "" {
		profID = cfg.ActiveID
	}
	prof, ok := a.aiStore.GetProfile(profID)
	if !ok || prof.BaseURL == "" {
		http.Error(w, a.tReq(r, i18n.KeyCoreErrAiNoProfile), http.StatusBadRequest)
		return
	}
	// 本轮模型覆盖：只改这次请求用的副本，不回写 profile。
	if m := strings.TrimSpace(in.Model); m != "" {
		prof.Model = m
	}
	if prof.Model == "" {
		http.Error(w, a.tReq(r, i18n.KeyCoreErrAiNoModel), http.StatusBadRequest)
		return
	}
	// 本轮档位覆盖：只改这一次请求用的副本，**不回写 profile**（profile 的
	// reasoningEffort 语义是「持久默认值」，被每轮 UI 覆写会让设置页显示失真）。
	effort := strings.TrimSpace(in.ReasoningEffort)
	if effort != "" {
		prof.ReasoningEffort = effort
	}
	key, _ := a.aiStore.ResolveKey(profID)

	permission := in.Permission
	if permission == "" {
		permission = cfg.DefaultPermission
	}

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	// 在争用 runMu 前就先建立 SSE 响应头并下发 meta，确保插队等待上一轮收尾时前端立刻有流式反馈。
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")

	recorder := newAITurnRecorder()
	var conv *aiConv
	send := func(e ai.Event) {
		recorder.observe(e)
		if conv != nil {
			switch e.Type {
			case ai.EvApproval:
				if e.RequestID != "" {
					conv.mu.Lock()
					if conv.pendingApprovals == nil {
						conv.pendingApprovals = map[string]bool{}
					}
					conv.pendingApprovals[e.RequestID] = true
					conv.mu.Unlock()
				}
			case ai.EvApprovalExpired:
				if e.RequestID != "" {
					conv.mu.Lock()
					delete(conv.pendingApprovals, e.RequestID)
					conv.mu.Unlock()
				}
			}
		}
		data, _ := json.Marshal(e)
		_, _ = w.Write([]byte("data: "))
		_, _ = w.Write(data)
		_, _ = w.Write([]byte("\n\n"))
		fl.Flush()
	}
	send(ai.Event{Type: "meta", Message: in.ConversationID})

	conv = a.aiConvFor(in.ConversationID)
	store := a.getAIConvStore()
	effectiveProjectID := strings.TrimSpace(in.ProjectID)
	if meta, ok := store.getMeta(in.ConversationID); ok {
		effectiveProjectID = meta.ProjectID
	} else {
		conv.mu.Lock()
		if conv.projectID != "" {
			effectiveProjectID = conv.projectID
		} else if effectiveProjectID != "" {
			conv.projectID = effectiveProjectID
		}
		conv.mu.Unlock()
	}
	// 仅在对话所属项目存在有效目录时覆盖本次执行器的 workDir，不改写全局 ai.Config.WorkDir。
	workDir := a.aiWorkDir(cfg)
	if projDir := store.projectWorkDir(effectiveProjectID); projDir != "" {
		workDir = projDir
	}
	if !conv.runMu.TryLock() {
		send(ai.Event{Type: ai.EvPhase, Phase: "waiting_prev"})
		locked := make(chan struct{})
		go func() {
			conv.runMu.Lock()
			close(locked)
		}()
		select {
		case <-locked:
		case <-ctx.Done():
			go func() {
				<-locked
				conv.runMu.Unlock()
			}()
			return
		}
	}
	defer conv.runMu.Unlock()
	if ctx.Err() != nil {
		return
	}

	send(ai.Event{Type: ai.EvPhase, Phase: "assembling_context"})

	// 处理挂起的 ask_user 提问：提交则格式化续跑；直接发新消息则自动跳过解除挂起。
	effectiveMsg := in.Message
	clearPending := false
	if in.QuestionResponse != nil {
		status := "answered"
		if in.QuestionResponse.Skipped {
			status = "skipped"
		}
		pq, _ := store.resolvePendingQuestion(in.ConversationID, in.QuestionResponse.QuestionID, status, in.QuestionResponse.Answers)
		clearPending = true
		if strings.TrimSpace(effectiveMsg) == "" {
			effectiveMsg = ai.FormatQuestionResponse(pq, in.QuestionResponse.Skipped, in.QuestionResponse.Answers)
		}
	} else {
		if _, cleared := store.resolvePendingQuestion(in.ConversationID, "", "skipped", nil); cleared {
			clearPending = true
		}
	}

	// 组装上下文（只有选中集合变化或首轮时才重算，避免每轮重复塞大段正文）。
	// FlowRefs 是权威定位：按来源回源取完整件，前端内联的摘要只作为补充/兜底。
	ctxBlock := a.aiBuildContext(in.FlowIDs, aiContextBodyLimit)
	if len(in.FlowRefs) > 0 {
		if b := a.aiBuildContextFromRefs(in.FlowRefs, in.Flows, aiContextBodyLimit); b != "" {
			ctxBlock = b
		}
	} else if len(in.Flows) > 0 {
		if b := a.aiBuildContextFromRaw(in.Flows, aiContextBodyLimit); b != "" {
			ctxBlock = b
		}
	}
	activeSources := aiActiveSources(in.FlowRefs)

	// 附加本轮 / 技能、/plan 计划模式、@ 文件与工具软引导、以及人工修改过的脏工作清单状态。
	var turnExtra strings.Builder
	if in.PlanMode {
		turnExtra.WriteString("\n【计划模式已开启】请先只读调研并调用 `update_plan` 拆解分步工作清单，暂不执行写操作。\n")
	}
	if len(in.MentionTools) > 0 {
		fmt.Fprintf(&turnExtra, "\n【本轮优先工具（软引导，写操作仍走审批）】：%s\n", strings.Join(in.MentionTools, ", "))
	}
	if sb := a.aiBuildSkillsBlock(workDir, cfg.DisabledSkills, in.SkillIDs); sb != "" {
		turnExtra.WriteString(sb)
	}
	if fb := aiBuildMentionFilesBlock(workDir, in.MentionFiles); fb != "" {
		turnExtra.WriteString(fb)
	}
	planDirtyInjected := false
	if rec, ok := store.getConv(in.ConversationID); ok && rec != nil && rec.Plan != nil && rec.Plan.Dirty {
		planDirtyInjected = true
		turnExtra.WriteString("\n【用户已手动更新工作清单状态】\n")
		for i, step := range rec.Plan.Steps {
			st := "pending"
			if i < len(rec.Plan.PlanStatus) {
				st = rec.Plan.PlanStatus[i]
			}
			fmt.Fprintf(&turnExtra, "%d. [%s] %s\n", i+1, st, step)
		}
	}
	if turnExtra.Len() > 0 {
		effectiveMsg = strings.TrimSpace(effectiveMsg) + "\n" + turnExtra.String()
	}

	conv.mu.Lock()
	conv.running = true
	conv.turnSeq++
	myTurn := conv.turnSeq
	conv.activeRecorder = recorder
	conv.pendingApprovals = map[string]bool{}
	conv.projectID = effectiveProjectID
	reg := a.aiRegistry(workDir, prof, key, cfg, send, activeSources)
	if conv.runner == nil {
		conv.runner = ai.NewRunner(a.aiClient, reg)
	}
	conv.runner.Client = a.aiClient
	conv.runner.Registry = reg
	conv.runner.Profile = prof
	conv.runner.APIKey = key
	conv.runner.WorkDir = workDir
	conv.runner.MaxSteps = cfg.MaxSteps
	conv.runner.ToolOutputLimit = cfg.ToolOutputLimit
	conv.runner.TokenBudget = cfg.TokenBudget
	conv.runner.Outputs = a.aiOutputs
	conv.runner.ApprovalTimeout = time.Duration(cfg.ApprovalTimeoutSec) * time.Second
	conv.runner.SetPermission(permission)
	conv.runner.Emit = send
	conv.cancel = cancel

	ctxKey := strings.Join(in.FlowIDs, ",")
	if len(in.FlowRefs) > 0 {
		parts := make([]string, 0, len(in.FlowRefs))
		for _, ref := range in.FlowRefs {
			parts = append(parts, ref.Batch+":"+ref.ID)
		}
		ctxKey = strings.Join(parts, ",")
	}
	sysPrompt := a.buildAISystemPrompt()
	switch {
	case len(conv.messages) == 0:
		conv.messages = ai.InitialMessages(sysPrompt, ctxBlock, effectiveMsg)
	case ctxKey != conv.lastCtxKey && ctxBlock != "":
		if conv.messages[0].Role == ai.RoleSystem {
			conv.messages[0].Content = sysPrompt
		} else {
			conv.messages = append([]ai.Message{{Role: ai.RoleSystem, Content: sysPrompt}}, conv.messages...)
		}
		// 上下文变了：保留历史，插入一条「上下文已更新」的说明 + 新上下文。
		conv.messages = append(conv.messages,
			ai.Message{Role: ai.RoleUser, Content: fmt.Sprintf("（我重新选择了 %d 条会话，以下是最新上下文）\n%s\n%s", len(in.FlowIDs), ctxBlock, effectiveMsg)})
	default:
		if conv.messages[0].Role == ai.RoleSystem {
			conv.messages[0].Content = sysPrompt
		} else {
			conv.messages = append([]ai.Message{{Role: ai.RoleSystem, Content: sysPrompt}}, conv.messages...)
		}
		conv.messages = append(conv.messages, ai.Message{Role: ai.RoleUser, Content: effectiveMsg})
	}
	// 图片挂到本轮的 user 消息上（三个分支的末条都是 user）。
	if len(in.Images) > 0 && len(conv.messages) > 0 {
		conv.messages[len(conv.messages)-1].Images = in.Images
	}
	conv.flowIDs = in.FlowIDs
	conv.lastCtxKey = ctxKey
	runner := conv.runner
	history := append([]ai.Message{}, conv.messages...)
	conv.mu.Unlock()
	if ctx.Err() != nil {
		return
	}

	out, runErr := runner.Run(ctx, history)

	conv.mu.Lock()
	// 存回会话历史前把图片 base64 清掉（只留 `[图片]` 占位）：避免内存长期压着几 MB，
	// 也正好符合「图片只发该轮」的口径。
	strippedOut := ai.StripImages(out)
	conv.messages = strippedOut
	if conv.turnSeq == myTurn {
		conv.running = false
		conv.cancel = nil
		conv.pendingApprovals = nil
		conv.activeRecorder = nil
	}
	lastCtxKey := conv.lastCtxKey
	conv.mu.Unlock()

	if runErr != nil {
		send(ai.Event{Type: ai.EvError, Error: runErr.Error()})
	}

	now := time.Now()
	imgDay := now.Format("2006-01-02")
	var savedImgs []string
	if cfg.HistoryEnabled && len(in.Images) > 0 {
		savedImgs = a.saveHistoryImages(in.Images)
	}
	blocks, usage, recErr := recorder.snapshot()
	if recErr == "" && runErr != nil {
		recErr = runErr.Error()
	}
	// 无流式 delta（如部分非流式回退或错误路径）时，用最终消息兜底补齐正文块。
	if len(blocks) == 0 && len(out) > len(history) {
		if ans, _ := aiHistoryFromMessages(out[len(history):]); strings.TrimSpace(ans) != "" {
			blocks = append(blocks, aiTurnBlock{Type: "text", Content: ans})
		}
	}
	flowSnaps := in.FlowSnaps
	if flowSnaps == nil {
		if len(in.FlowRefs) > 0 {
			flowSnaps = make([]aiFlowSnap, 0, len(in.FlowRefs))
			for _, ref := range in.FlowRefs {
				if ref.ID != "" {
					flowSnaps = append(flowSnaps, aiFlowSnap{ID: ref.ID, Batch: ref.Batch})
				}
			}
		} else if len(in.FlowIDs) > 0 {
			flowSnaps = make([]aiFlowSnap, 0, len(in.FlowIDs))
			for _, fid := range in.FlowIDs {
				if fid != "" {
					flowSnaps = append(flowSnaps, aiFlowSnap{ID: fid})
				}
			}
		} else {
			flowSnaps = []aiFlowSnap{}
		}
	}
	kind := aiConvKindChat
	taskID := ""
	if strings.HasPrefix(in.ConversationID, "task:") {
		kind = aiConvKindTask
		taskID = strings.TrimPrefix(in.ConversationID, "task:")
	}
	latestPlan := recorder.latestPlan()
	pendingQ := recorder.pendingQuestion()
	displayQ := in.Message
	if strings.TrimSpace(displayQ) == "" && in.QuestionResponse != nil {
		if in.QuestionResponse.Skipped {
			displayQ = "（跳过提问，按默认继续）"
		} else {
			displayQ = "（已提交提问答复）"
		}
	}
	store.recordTurn(aiRecordTurnInput{
		ConversationID:  in.ConversationID,
		ProjectID:       effectiveProjectID,
		Kind:            kind,
		TaskID:          taskID,
		ProfileID:       profID,
		Model:           prof.Model,
		ReasoningEffort: effort,
		Permission:      permission,
		FlowSnaps:       flowSnaps,
		LastCtxKey:      lastCtxKey,
		Messages:        strippedOut,
		Plan:            latestPlan,
		ClearPlanDirty:  planDirtyInjected,
		PendingQuestion: pendingQ,
		ClearPending:    clearPending && pendingQ == nil,
		Turn: aiConvTurn{
			TS:        now.Format(time.RFC3339),
			Question:  displayQ,
			Images:    savedImgs,
			ImageDate: imgDay,
			Blocks:    blocks,
			Usage:     usage,
			Error:     recErr,
			Model:     prof.Model,
			ProfileID: profID,
		},
		Persist: cfg.HistoryEnabled,
	})

	// 兼容旧版 /api/ai/history 按天记录。
	if cfg.HistoryEnabled && len(out) > len(history) {
		answer, tools := aiHistoryFromMessages(out[len(history):])
		a.appendAIHistory(aiHistoryRecord{
			TS:             now.Format(time.RFC3339),
			ConversationID: in.ConversationID,
			FlowIDs:        in.FlowIDs,
			Question:       in.Message,
			Answer:         answer,
			Tools:          tools,
			Usage:          usage,
			Images:         savedImgs,
		})
	}

	send(ai.Event{Type: "end"})
	_ = fl
}

func (a *Server) aiConvFor(id string) *aiConv {
	a.aiMu.Lock()
	c := a.aiConvs[id]
	if c == nil {
		c = &aiConv{}
		a.aiConvs[id] = c
	}
	a.aiMu.Unlock()

	// 重启后首次续聊时从持久化档案懒加载上下文，确保无缝衔接历史对话。
	c.mu.Lock()
	needHydrate := len(c.messages) == 0
	c.mu.Unlock()
	if needHydrate {
		if rec, ok := a.getAIConvStore().getConv(id); ok && rec != nil {
			c.mu.Lock()
			if len(c.messages) == 0 && len(rec.Messages) > 0 {
				c.messages = append([]ai.Message(nil), rec.Messages...)
				c.lastCtxKey = rec.LastCtxKey
				c.projectID = rec.Meta.ProjectID
			}
			c.mu.Unlock()
		}
	}
	return c
}

// handleAIProfileModels 追加 / 删除某个接入点的可选模型清单。
//
// POST /api/ai/profile/models {profileId, add:[], remove:[]}
//
// 为什么要专用端点：/api/ai/config 的 profiles 是整表覆盖，AI 窗口与设置窗
// 同时改会互相覆盖；这里由 Store 在锁内做读改写。
func (a *Server) handleAIProfileModels(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var in struct {
		ProfileID string   `json:"profileId"`
		Add       []string `json:"add"`
		Remove    []string `json:"remove"`
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		http.Error(w, "read body: "+err.Error(), http.StatusBadRequest)
		return
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		http.Error(w, "invalid json: "+err.Error(), http.StatusBadRequest)
		return
	}
	id := strings.TrimSpace(in.ProfileID)
	if id == "" {
		http.Error(w, a.tReq(r, i18n.KeyCoreErrAiProfileIdEmpty), http.StatusBadRequest)
		return
	}
	cfg, err := a.aiStore.UpdateProfileModels(id, in.Add, in.Remove)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	writeJSON(w, 200, map[string]any{"status": "ok", "config": cfg})
}

func (a *Server) handleAIApprove(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var in struct {
		ConversationID string `json:"conversationId"`
		RequestID      string `json:"requestId"`
		Approved       bool   `json:"approved"`
		Always         bool   `json:"always"`
	}
	raw, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err := json.Unmarshal(raw, &in); err != nil {
		http.Error(w, "invalid json: "+err.Error(), http.StatusBadRequest)
		return
	}
	a.aiMu.Lock()
	conv := a.aiConvs[in.ConversationID]
	a.aiMu.Unlock()
	var rn *ai.Runner
	if conv != nil {
		conv.mu.Lock()
		rn = conv.runner
		conv.mu.Unlock()
	}
	if rn == nil {
		http.Error(w, a.tReq(r, i18n.KeyCoreErrAiChatNotFound), http.StatusNotFound)
		return
	}
	if !rn.ResolveApproval(in.RequestID, in.Approved, in.Always) {
		http.Error(w, a.tReq(r, i18n.KeyCoreErrAiApprovalNotFound), http.StatusNotFound)
		return
	}
	if conv != nil {
		decision := "denied"
		if in.Approved {
			if in.Always {
				decision = "always"
			} else {
				decision = "allowed"
			}
		}
		conv.mu.Lock()
		delete(conv.pendingApprovals, in.RequestID)
		rec := conv.activeRecorder
		conv.mu.Unlock()
		if rec != nil {
			rec.resolveApproval(in.RequestID, decision)
		}
	}
	writeJSON(w, 200, map[string]string{"status": "ok"})
}

func (a *Server) handleAIStop(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var in struct {
		ConversationID string `json:"conversationId"`
	}
	raw, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	_ = json.Unmarshal(raw, &in)
	a.aiMu.Lock()
	conv := a.aiConvs[in.ConversationID]
	a.aiMu.Unlock()
	if conv != nil {
		conv.mu.Lock()
		cancelFn := conv.cancel
		conv.mu.Unlock()
		if cancelFn != nil {
			cancelFn()
		}
	}
	writeJSON(w, 200, map[string]string{"status": "ok"})
}

func (a *Server) handleAIReset(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var in struct {
		ConversationID string `json:"conversationId"`
	}
	raw, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	_ = json.Unmarshal(raw, &in)
	a.aiMu.Lock()
	delete(a.aiConvs, in.ConversationID)
	a.aiMu.Unlock()
	writeJSON(w, 200, map[string]string{"status": "ok"})
}

// buildAISystemPrompt 以内置权威提示词为基底，实时拼接当前运行配置快照。
// 每次对话与多轮续聊都动态生成，确保用户中途切换开关或增删规则后 AI 立即感知。
func (a *Server) buildAISystemPrompt() string {
	var b strings.Builder
	b.WriteString(ai.DefaultSystemPrompt)
	b.WriteString("\n\n【当前 qing 运行配置快照】\n")

	a.cfgMu.Lock()
	cfg := a.cfg
	a.cfgMu.Unlock()

	onOff := func(v bool) string {
		if v {
			return "开"
		}
		return "关"
	}

	capturing := cfg.Capturing
	if !capturing && a.srv != nil {
		if running, _ := a.srv.Status(); running {
			capturing = true
		}
	}
	fmt.Fprintf(&b, "- 代理监听：%s %s｜抓包=%s｜系统代理=%s｜管理 API=%s\n",
		cfg.ProxyType, listenAddr(cfg), onOff(capturing), onOff(cfg.SystemProxy), a.APIAddr())

	a.sslmu.Lock()
	sslCfg := a.loadSSLProxying().Cfg
	a.sslmu.Unlock()
	sslProfileName := "无"
	sslProfileMode := ""
	if act := sslCfg.Active(); act != nil {
		sslProfileName = act.Name
		sslProfileMode = string(act.Mode)
	}
	autoBypassCount := 0
	if a.srv != nil {
		autoBypassCount = len(a.srv.AutoBypassList())
	}
	fmt.Fprintf(&b, "- HTTPS/SSL：解密=%s｜策略=%s(%s)｜失败自动绕行=%s（静默断连=%s，同父域联动=%s，临时绕行 %d 条）\n",
		onOff(sslCfg.IsEnabled), sslProfileName, sslProfileMode, onOff(sslCfg.AutoBypassEnabled()),
		onOff(sslCfg.AutoBypassSilentPinEnabled()), onOff(sslCfg.AutoBypassPromoteParentEnabled()), autoBypassCount)

	upOn := cfgUpstreamEnabled(cfg)
	if upOn {
		fmt.Fprintf(&b, "- 二级代理：开（%s，mode=%s）\n", redactProxyURL(cfg.UpstreamProxy), cfg.UpstreamProxyMode)
	} else {
		b.WriteString("- 二级代理：关\n")
	}

	if a.srv != nil {
		rwCfg := a.srv.RewriteConfig()
		rwOn := rwCfg != nil && rwCfg.Enabled
		rwN := len(a.srv.Rules())

		bp := a.srv.Breakpoints()
		bpOn := bp != nil && bp.Enabled
		bpN := 0
		if bp != nil {
			bpN = len(bp.Items)
		}

		gw := a.srv.GatewayConfig()
		gwOn := gw != nil && gw.Enabled
		gwN := 0
		if gw != nil {
			gwN = len(gw.Entries)
		}

		th := a.srv.ThrottleConfig()
		thOn := th != nil && th.Enabled
		thN := 0
		if th != nil {
			thN = len(th.Profiles)
		}

		extCfg := a.srv.ExtConfig()
		mirOn := extCfg != nil && extCfg.MirrorEnabled
		scrOn := extCfg != nil && extCfg.ScriptEnabled
		mirN, scrN := 0, 0
		for _, r := range a.srv.ExtRules() {
			if r == nil {
				continue
			}
			if r.Kind == "script" {
				scrN++
			} else if r.Kind == "mirror" {
				mirN++
			}
		}
		hostsCfg := a.srv.HostsConfig()
		fmt.Fprintf(&b, "- 规则状态：重写(%s,%d条) / 断点(%s,%d条) / 网关(%s,%d条) / 限速(%s,%d条) / 镜像(%s,%d条) / 脚本(%s,%d条) / Hosts(%s,%d条)\n",
			onOff(rwOn), rwN, onOff(bpOn), bpN, onOff(gwOn), gwN, onOff(thOn), thN, onOff(mirOn), mirN, onOff(scrOn), scrN, onOff(hostsCfg.Enabled), len(hostsCfg.Profiles))

		tunRunning := false
		if ctrl := a.getTUNController(false); ctrl != nil {
			tunRunning = ctrl.Status().Running
		}
		rpCfg := a.srv.ReverseProxyConfig()
		rpOn := rpCfg != nil && rpCfg.Enabled
		rpN := 0
		if rpCfg != nil {
			rpN = len(rpCfg.Rules)
		}
		fmt.Fprintf(&b, "- 透明/反向代理：TUN(%s) / 反向代理(%s,%d条)\n", onOff(tunRunning), onOff(rpOn), rpN)

		indep := a.aiIndependentSnapshot()
		checked := make([]string, 0, len(indep.Features))
		for _, f := range indep.Features {
			if f.Checked {
				checked = append(checked, f.Key)
			}
		}
		checkedText := "无"
		if len(checked) > 0 {
			checkedText = strings.Join(checked, ",")
		}
		aiProxyText := "未开启"
		if indep.AIProxy != "" {
			aiProxyText = indep.AIProxy
		}
		fmt.Fprintf(&b, "- AI 独立模式：总开关=%s｜已勾选=%s｜AI 调试端口=%s\n",
			onOff(indep.Enabled), checkedText, aiProxyText)
	}

	return b.String()
}
