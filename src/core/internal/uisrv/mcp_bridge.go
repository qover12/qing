package uisrv

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"path/filepath"
	"qing/core/internal/i18n"
	"sort"
	"strings"
	"sync"
	"time"

	"qing/core/internal/ai"
	"qing/core/internal/appver"
	"qing/core/internal/mcpsrv"
)

// mcpExposedToolNames 是「暴露给外部 MCP 客户端」的工具白名单。
//
// 为什么用白名单而不是「把 aiRegistry 全量透传」：aiRegistry 里有内置 agent
// 的特权工具（read_file / list_dir / search_files 等 fs 5 个 + write_file +
// edit_file + shell + web_search）和 2 个内部机制（update_plan / spawn_agent）。
// 把它们交给任意 MCP host 等于把本机文件系统与命令执行权外包出去。
// export_har 也不开：它写文件，且路径由远端传参决定，需要额外的越界校验。
//
// 这里只列内部名，实际实现来自 aiRegistry（单一真源，不另写一套）。
// 定板：MCP **不再分只读/写**、也没有审批——客户端调什么就执行什么。
// 这里只保留白名单本身（安全边界仍在：不暴露 fs/shell/web/plan/spawn/export_har）。
// TODO(mcp-tools)：后续按需补齐镜像与脚本规则的 CRUD 工具（覆盖
// capture_mirror_* / capture_script_*），加名字时同步 mcp_bridge_test.go 的期望值。
var mcpReadToolNames = []string{
	"list_sources",
	"list_flows",
	"search_flows",
	"get_flow",
	"read_other_flows",
	"get_stats",
	"get_raw",
	"get_flow_stream",
	"decode_protobuf",
	"decode_data",
	// ：设备列表（AI 指定设备前要先知道有哪些设备）
	"list_devices",
	"get_app_config",
}

var mcpWriteToolNames = []string{
	"proto_schema",
	"breakpoint_pending",
	"replay",
	"rewrite_rules_crud",
	"breakpoint_rules_crud",
	"gateway_rules_crud",
	"capture_control",
	// ：AI 独立功能（六个可配置功能 + SSL / Hosts + 设备/调试会话）
	"throttle_rules_crud",
	"mirror_rules_crud",
	"script_rules_crud",
	"ssl_proxying_crud",
	"hosts_rules_crud",
	"begin_debug_session",
	"end_debug_session",
}

// mcpExposedToolNames 是白名单全集（只读在前、写在后）。
var mcpExposedToolNames = append(append([]string{}, mcpReadToolNames...), mcpWriteToolNames...)

// mcpState 是 MCP 端点的运行时状态。
type mcpState struct {
	mu     sync.RWMutex
	server *mcpsrv.Server
	// bodyStore 用于 get_flow 的 body 落盘
	bodyStore *mcpsrv.BodyStore
	// lastErr 记录初始化失败原因（MCP 窗口展示）
	lastErr string
	// audit 是最近 MCP 调用的环形台账（只读页面展示，不落盘、不记 body/参数值）。
	audit []mcpCallRecord
}

// mcpAuditLimit 是内存台账条数上限（用户定板：50 条，不落盘）。
const mcpAuditLimit = 50

// mcpCallRecord 是一次 MCP 工具调用的摘要。
// Args 只存**参数键名**（不含值）：够定位「改的是哪条规则」，
// 又不会把 URL/token 之类写进可截图的地方。
type mcpCallRecord struct {
	At       string   `json:"at"`
	Tool     string   `json:"tool"`
	Result   string   `json:"result"` // ok | denied | error
	Duration int64    `json:"durationMs"`
	Args     []string `json:"args,omitempty"`
}

// mcpBodyDir 返回 body 落盘目录（与 ai.json 同级的 mcp-body）。
func mcpBodyDir(configPath string) string {
	return filepath.Join(filepath.Dir(configPath), "mcp-body")
}

// initMCP 构造 MCP server（进程启动时调一次）。
//
// 失败不阻断启动：MCP 是附加能力，配坏了不该让抓包工具起不来。原因写进
// 启动日志与 mcpState.lastErr，设置页会显示「不可用 + 原因」。
func (a *Server) initMCP() {
	if a.configPath == "" {
		StartupLog("mcp", "skip", "no-config-path")
		return
	}

	store, err := mcpsrv.NewBodyStore(mcpBodyDir(a.configPath))
	if err != nil {
		a.setMCPError(err)
		return
	}

	cfg := a.aiStore.Snapshot()

	// MCP 不再走权限档/审批：runner 固定完全档，
	// 也不挂审批事件（Emits 为空 ⇒ 永远不会弹卡）。
	reg := a.aiRegistry(mcpWorkDir(cfg.WorkDir, a.aiWorkDirDefault), ai.Profile{}, "", cfg, func(ai.Event) {})
	runner := ai.NewRunner(a.aiClient, reg)
	runner.ApplyConfig(
		mcpWorkDir(cfg.WorkDir, a.aiWorkDirDefault),
		cfg.ToolOutputLimit,
		ai.PermFull,
		approvalTimeoutOf(cfg.ApprovalTimeoutSec),
	)
	a.mcpRunner.set(runner)

	exposed, err := buildExposedTools(reg)
	if err != nil {
		a.setMCPError(err)
		return
	}

	StartupLog("mcp", "initPhase", "step=before-mcpsrv-new")
	srv, err := mcpsrv.New(mcpsrv.Options{
		Tools:   exposed,
		Invoker: mcpInvoker{a: a, runner: runner},
		Auth:    a.mcpAuthorize,
		Version: mcpServerVersion(),
	})
	if err != nil {
		StartupLog("mcp", "initPhase", "step=mcpsrv-new-fail", "err", err.Error())
		a.setMCPError(err)
		return
	}
	StartupLog("mcp", "initPhase", "step=after-mcpsrv-new")

	a.mcp.mu.Lock()
	a.mcp.server = srv
	a.mcp.bodyStore = store
	a.mcp.lastErr = ""
	a.mcp.mu.Unlock()

	StartupLog("mcp", "ready", fmt.Sprintf("tools=%d token=%v", len(exposed), a.aiStore.MCPTokenEnabled()))
}

// mcpServerVersion 是上报给 MCP 客户端的版本号（与主程序版本号统一真源）。
func mcpServerVersion() string { return appver.Current() }

// mcpWorkDir 取工作目录（配置为空时用默认值）。
func mcpWorkDir(cfgWorkDir, def string) string {
	if strings.TrimSpace(cfgWorkDir) != "" {
		return cfgWorkDir
	}
	return def
}

func (a *Server) setMCPError(err error) {
	a.mcp.mu.Lock()
	a.mcp.lastErr = err.Error()
	a.mcp.mu.Unlock()
	StartupLog("mcp", "error", err.Error())
}

// buildExposedTools 按白名单从注册表挑工具，转成 mcpsrv 的形态。
// perm == 只读时**只挑只读工具**：写工具根本不注册，客户端 tools/list 里看不到。
func buildExposedTools(reg *ai.Registry) ([]mcpsrv.ExposedTool, error) {
	out := make([]mcpsrv.ExposedTool, 0, len(mcpExposedToolNames))
	for _, name := range mcpExposedToolNames {
		t, ok := reg.Get(name)
		if !ok {
			return nil, fmt.Errorf("白名单里的工具 %q 未在注册表中注册", name)
		}
		out = append(out, mcpsrv.ExposedTool{
			MCPName: mcpsrv.ToolPrefix + name,
			Tool:    t,
		})
	}
	return out, nil
}

// mcpBodyStore 返回当前的 body 落盘器（可能为 nil：MCP 未初始化时）。
//
// 为 nil 时 get_flow 仍可用，只是不落盘、仅内联前 8KB —— 抓包工具的核心
// 能力不该因为「MCP 没开」而消失（内置 AI 也在用这个工具）。
func (a *Server) mcpBodyStore() *mcpsrv.BodyStore {
	a.mcp.mu.RLock()
	defer a.mcp.mu.RUnlock()
	return a.mcp.bodyStore
}

// mcpInvoker 把 ai.Runner.CallTool 适配成 mcpsrv.Invoker，并顺手记一条内存台账。
// 台账只在调用**完成**时写一条，不在热路径上加锁或做解析以外的事。
type mcpInvoker struct {
	a      *Server
	runner *ai.Runner
}

func (v mcpInvoker) Invoke(ctx context.Context, toolName string, args json.RawMessage) (string, error) {
	start := time.Now()
	out, err := v.runner.CallTool(ctx, toolName, args)
	v.a.recordMCPCall(toolName, mcpResultOf(err), time.Since(start).Milliseconds(), args)
	return out, err
}

// mcpResultOf 把 error 归成三档（只用于台账展示，不改变行为）。
func mcpResultOf(err error) string {
	if err == nil {
		return "ok"
	}
	msg := err.Error()
	if strings.Contains(msg, "已拒绝") || strings.Contains(msg, "未批准") {
		return "denied"
	}
	return "error"
}

// recordMCPCall 往环形台账里写一条（不落盘、不记参数值、不记 body）。
func (a *Server) recordMCPCall(tool, result string, dur int64, args json.RawMessage) {
	rec := mcpCallRecord{
		At:       time.Now().Format("15:04:05"),
		Tool:     tool,
		Result:   result,
		Duration: dur,
		Args:     mcpArgKeys(args),
	}
	a.mcp.mu.Lock()
	a.mcp.audit = append(a.mcp.audit, rec)
	if n := len(a.mcp.audit); n > mcpAuditLimit {
		// 只留最近 N 条（一次性拷贝，避免底层数组一直变长）
		a.mcp.audit = append([]mcpCallRecord{}, a.mcp.audit[n-mcpAuditLimit:]...)
	}
	a.mcp.mu.Unlock()
}

// mcpArgKeys 取参数的**键名**（排序后），不取任何值。
func mcpArgKeys(args json.RawMessage) []string {
	if len(args) == 0 {
		return nil
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(args, &m); err != nil || len(m) == 0 {
		return nil
	}
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// handleMCP 是 /mcp 的入口。
func (a *Server) handleMCP(w http.ResponseWriter, r *http.Request) {
	a.mcp.mu.RLock()
	srv := a.mcp.server
	a.mcp.mu.RUnlock()
	if srv == nil {
		http.Error(w, "mcp not available: "+a.mcplastErr(), http.StatusServiceUnavailable)
		return
	}
	srv.Handler().ServeHTTP(w, r)
}

func (a *Server) mcplastErr() string {
	a.mcp.mu.RLock()
	defer a.mcp.mu.RUnlock()
	return a.mcp.lastErr
}

// mcpStatus 是 GET /api/mcp 的返回（MCP 窗口用它渲染）。
type mcpStatus struct {
	Available bool   `json:"available"`
	Endpoint  string `json:"endpoint"`
	// Clients 是最近 5 分钟内有请求的 MCP 客户端数（悬停文案「X个MCP实例」用它）。
	// ⚠ 不是 session 数：会话只增不减，会把一个客户端算成上百个（见 mcpsrv/activity.go）。
	Clients int `json:"clients"`
	// TokenEnabled 是「访问令牌」开关；关闭 = 端点不校验令牌。
	TokenEnabled bool     `json:"tokenEnabled"`
	TokenCount   int      `json:"tokenCount"`
	Tools        []string `json:"tools"`
	// ToolLabels 是工具名 → 中文名。
	ToolLabels map[string]string `json:"toolLabels,omitempty"`
	// Lan 是独立局域网 MCP 监听器的运行时状态。
	Lan *mcpLanStatus `json:"lan,omitempty"`
	// AIIndependent 是「AI 独立功能」整块状态（勾选 / 设备 / 调试端口 / 会话）。
	AIIndependent *aiIndependentStatus `json:"aiIndependent,omitempty"`
	// Audit 是最近调用台账（最多 50 条，只含参数键名，不含值/body）。
	Audit []mcpCallRecord `json:"audit,omitempty"`
	Error string          `json:"error,omitempty"`
}

func (a *Server) mcpStatusSnapshot() mcpStatus {
	a.mcp.mu.RLock()
	srv := a.mcp.server
	lastErr := a.mcp.lastErr
	audit := append([]mcpCallRecord{}, a.mcp.audit...)
	a.mcp.mu.RUnlock()

	lan := a.MCPLanStatus()
	st := mcpStatus{
		Available:    srv != nil,
		Error:        lastErr,
		Endpoint:     mcpEndpoint(a.APIAddr()),
		TokenEnabled: a.aiStore != nil && a.aiStore.MCPTokenEnabled(),
		TokenCount:   a.mcpTokenCount(),
		Lan:          &lan,
		Audit:        audit,
	}
	if srv != nil {
		st.Clients = srv.ActiveClients(mcpsrv.ActiveClientWindow)
		st.Tools = srv.ToolNames()
	}
	labels := make(map[string]string, len(st.Tools))
	for _, n := range st.Tools {
		name := strings.TrimPrefix(n, mcpsrv.ToolPrefix)
		if cn, ok := mcpToolLabels[name]; ok {
			labels[n] = cn
		}
	}
	st.ToolLabels = labels
	ai := a.aiIndependentSnapshot()
	st.AIIndependent = &ai
	return st
}

// handleMCPConfig 处理 GET /api/mcp（只读状态）。
//
// 起 MCP 没有总开关/权限档，写接口只剩「访问令牌」与「审计清空」，
// 分别挂在 /api/mcp/tokens 与 /api/mcp/audit。
func (a *Server) handleMCPConfig(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	writeJSON(w, 200, a.mcpStatusSnapshot())
}

// handleMCPTokens 处理访问令牌：
//
// GET → {enabled, tokens:[{id,name,masked,createdAt,lastUsedAt,useCount}]}
// POST → {name} 新建；**明文只在这一刻返回**（之后只给掩码）
// PUT → {enabled} 开关令牌校验
// DELETE → ?id= 删除
func (a *Server) handleMCPTokens(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, 200, map[string]any{
			"enabled": a.aiStore.MCPTokenEnabled(),
			"tokens":  a.aiStore.ListMCPTokens(),
		})
	case http.MethodPost:
		var in struct {
			Name string `json:"name"`
		}
		if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
			writeJSON(w, 400, map[string]string{"error": "bad json"})
			return
		}
		plain, item, err := a.aiStore.CreateMCPToken(in.Name)
		if err != nil {
			writeJSON(w, 400, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true, "token": plain, "item": item})
	case http.MethodPut:
		var in struct {
			Enabled *bool `json:"enabled"`
		}
		if err := json.NewDecoder(r.Body).Decode(&in); err != nil || in.Enabled == nil {
			writeJSON(w, 400, map[string]string{"error": a.tReq(r, i18n.KeyCoreErrEnabledRequired)})
			return
		}
		if err := a.aiStore.SetMCPTokenEnabled(*in.Enabled); err != nil {
			writeJSON(w, 500, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true, "enabled": *in.Enabled})
	case http.MethodDelete:
		id := r.URL.Query().Get("id")
		if id == "" {
			writeJSON(w, 400, map[string]string{"error": a.tReq(r, i18n.KeyCoreErrIdRequired)})
			return
		}
		if err := a.aiStore.DeleteMCPToken(id); err != nil {
			writeJSON(w, 404, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true})
	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

// handleMCPTokenReveal 返回某条令牌的明文（仅「复制」按钮用）。
func (a *Server) handleMCPTokenReveal(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	id := r.URL.Query().Get("id")
	if id == "" {
		writeJSON(w, 400, map[string]string{"error": a.tReq(r, i18n.KeyCoreErrIdRequired)})
		return
	}
	plain, err := a.aiStore.RevealMCPToken(id)
	if err != nil {
		writeJSON(w, 404, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, 200, map[string]any{"token": plain})
}

// mcpAuthorize 是 /mcp 的鉴权钩子（mcpsrv 在每次请求时调用）。
//
// 令牌开关关闭 ⇒ 不校验（nil error 直接放行）；开启 ⇒ 必须带
// `Authorization: Bearer <token>`，命中任一生效令牌即放行，并记一次访问。
func (a *Server) mcpAuthorize(r *http.Request) error {
	if !a.aiStore.MCPTokenEnabled() {
		return nil
	}
	h := r.Header.Get("Authorization")
	const prefix = "Bearer "
	if len(h) <= len(prefix) || !strings.EqualFold(h[:len(prefix)], prefix) {
		return fmt.Errorf("缺少 Bearer 令牌")
	}
	id, ok := a.aiStore.VerifyMCPToken(strings.TrimSpace(h[len(prefix):]))
	if !ok {
		return fmt.Errorf("令牌无效")
	}
	a.aiStore.TouchMCPToken(id)
	return nil
}

// handleMCPAudit 处理 GET（读台账）/ DELETE（清空）。台账只在内存。
func (a *Server) handleMCPAudit(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		a.mcp.mu.RLock()
		audit := append([]mcpCallRecord{}, a.mcp.audit...)
		a.mcp.mu.RUnlock()
		writeJSON(w, 200, map[string]any{"audit": audit})
	case http.MethodDelete:
		a.mcp.mu.Lock()
		a.mcp.audit = nil
		a.mcp.mu.Unlock()
		writeJSON(w, 200, map[string]any{"ok": true})
	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

// mcpEndpoint 把监听地址拼成客户端可直接填的 MCP 端点 URL。
//
// 监听在 0.0.0.0 / 空 host 时，客户端要填的是回环地址（MCP 规范也建议
// 本地服务只暴露 127.0.0.1）。
func mcpEndpoint(apiAddr string) string {
	addr := strings.TrimSpace(apiAddr)
	if addr == "" {
		addr = "127.0.0.1:9001"
	}
	// ":9001" → "127.0.0.1:9001"
	if strings.HasPrefix(addr, ":") {
		addr = "127.0.0.1" + addr
	}
	// "0.0.0.0:9001" → "127.0.0.1:9001"
	if strings.HasPrefix(addr, "0.0.0.0") {
		addr = "127.0.0.1" + strings.TrimPrefix(addr, "0.0.0.0")
	}
	return "http://" + addr + "/mcp"
}

// tokenHint 只暴露首尾各 4 个字符。
func tokenHint(tok string) string {
	if len(tok) < 12 {
		return ""
	}
	return tok[:4] + "…" + tok[len(tok)-4:]
}

// approvalTimeoutOf 把配置里的秒数转成 Duration（0/负走默认）。
func approvalTimeoutOf(sec int) time.Duration {
	if sec <= 0 {
		sec = ai.DefaultApprovalTimeoutSec
	}
	return time.Duration(sec) * time.Second
}

// syncMCPRunnerFromConfig 把当前配置快照热应用到 MCP 的 runner。
//
// 没有 MCP runner 时静默返回：MCP 是附加能力，不该影响设置保存。
func (a *Server) syncMCPRunnerFromConfig() {
	rn := a.mcpRunner.get()
	if rn == nil {
		return
	}
	cfg := a.aiStore.Snapshot()
	rn.ApplyConfig(
		mcpWorkDir(cfg.WorkDir, a.aiWorkDirDefault),
		cfg.ToolOutputLimit,
		ai.PermFull,
		approvalTimeoutOf(cfg.ApprovalTimeoutSec),
	)
}

// mcpRunnerRef 保存当前 MCP runner 的并发安全引用，供配置变更时热同步。
type mcpRunnerRef struct {
	mu     sync.RWMutex
	runner *ai.Runner
}

func (r *mcpRunnerRef) set(rn *ai.Runner) {
	r.mu.Lock()
	r.runner = rn
	r.mu.Unlock()
}

func (r *mcpRunnerRef) get() *ai.Runner {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.runner
}
