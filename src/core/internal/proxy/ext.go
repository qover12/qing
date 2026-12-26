package proxy

// 扩展拦截器：镜像（mirror）与脚本（script）。
//
// 统一使用 ExtRule 存储，用 Kind 区分；配置与规则同文件存放在 interceptors.json，
// 采用 {"config": <ExtConfig>, "rules": [<ExtRule>...]} 包壳格式，
// 并向后兼容旧版扁平 ExtConfig 与顶层 []*ExtRule 数组。
//
// 脚本引擎已升级为纯 mitmproxy 语法的 Python 持久化工作进程池（见 script_worker.go / script_runner.py）。

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	nethttp "net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"qing/core/internal/atomicfile"
	"qing/core/internal/sysproc"
)

// ExtRule 是一条扩展拦截器规则（镜像 / 脚本共用）。
type ExtRule struct {
	ID      string `json:"id"`
	Kind    string `json:"kind"` // mirror | script
	Enabled bool   `json:"enabled"`
	Name    string `json:"name,omitempty"`
	Folder  string `json:"folder,omitempty"`

	// Filter 是过滤表达式（A9，见 filter.go）。
	Filter string `json:"filter,omitempty"`

	// ---- 简易匹配 ----
	// URL 为空时回落到上面的 Filter（旧规则兼容）；非空时按通配匹配整条 URL，
	// 不含 * ? 的模式视为前缀匹配。
	// Method 取 ANY / GET / POST / ...，空或 ANY 表示不限方法。
	Method string `json:"method,omitempty"`
	URL    string `json:"url,omitempty"`

	// ---- 镜像专用 ----
	Target     string `json:"target,omitempty"`
	HeaderHost string `json:"headerHost,omitempty"`
	SNI        string `json:"sni,omitempty"`
	CertCN     string `json:"certCN,omitempty"`

	// ---- 脚本专用 ----
	// Script 是脚本文件路径（绝对路径，或相对于配置目录的路径）。
	// Runtime 取 "" | auto | python | python3 | py。
	// Phase 取 request | response | both（默认 both）。
	Script  string `json:"script,omitempty"`
	Runtime string `json:"runtime,omitempty"`
	Phase   string `json:"phase,omitempty"`
}

// ExtConfig 是两类扩展拦截器的全局配置（对应 config 目录下的 interceptors.json）。
type ExtConfig struct {
	MirrorEnabled bool      `json:"mirrorEnabled"`
	ScriptEnabled bool      `json:"scriptEnabled"`
	MirrorFolders []string  `json:"mirrorFolders"`
	ScriptFolders []string  `json:"scriptFolders"`
	ScriptEnv     ScriptEnv `json:"scriptEnv"`
}

// ScriptEnv configures the Python script runtime globally.
type ScriptEnv struct {
	Python     string `json:"python,omitempty"`
	TimeoutSec int    `json:"timeoutSec,omitempty"` // 0 = default 8s, valid 1..60
}

// ScriptRequestResult holds the outcome of running request-phase scripts.
type ScriptRequestResult struct {
	Body     []byte
	Killed   bool
	MockResp *nethttp.Response
	MockBody []byte
}

// ScriptResponseResult holds the outcome of running response-phase scripts.
type ScriptResponseResult struct {
	Body   []byte
	Killed bool
}

const (
	ExtKindMirror = "mirror"
	ExtKindScript = "script"

	scriptTimeout    = 8 * time.Second
	scriptMinTimeout = 1
	scriptMaxTimeout = 60
)

type extEnvelope struct {
	Config *ExtConfig `json:"config"`
	Rules  []*ExtRule `json:"rules"`
}

// ---------- 存储 ----------

func (s *Server) extFilePath() string {
	if s.certMgr == nil {
		return "interceptors.json"
	}
	dir := filepath.Dir(s.certMgr.CAPEMPath())
	if dir == "" || dir == "." {
		return "interceptors.json"
	}
	return filepath.Join(dir, "interceptors.json")
}

func normalizeExtConfig(c *ExtConfig) *ExtConfig {
	if c == nil {
		c = &ExtConfig{}
	}
	cp := *c
	cp.MirrorFolders = EnsureFolderAncestors(cp.MirrorFolders)
	cp.ScriptFolders = EnsureFolderAncestors(cp.ScriptFolders)
	if cp.MirrorFolders == nil {
		cp.MirrorFolders = []string{}
	}
	if cp.ScriptFolders == nil {
		cp.ScriptFolders = []string{}
	}
	return &cp
}

// loadExtEnvelope decodes canonical {"config":...,"rules":...}, legacy flat ExtConfig,
// or legacy top-level []*ExtRule array.
func loadExtEnvelope(data []byte) (cfg *ExtConfig, hasCfg bool, rules []*ExtRule, hasRules bool, err error) {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 {
		return nil, false, nil, false, nil
	}
	if trimmed[0] == '[' {
		var rs []*ExtRule
		if uerr := json.Unmarshal(trimmed, &rs); uerr != nil {
			return nil, false, nil, false, uerr
		}
		if rs == nil {
			rs = []*ExtRule{}
		}
		return nil, false, rs, true, nil
	}
	if trimmed[0] != '{' {
		return nil, false, nil, false, fmt.Errorf("invalid interceptors.json root token %q", trimmed[0])
	}
	var raw map[string]json.RawMessage
	if uerr := json.Unmarshal(trimmed, &raw); uerr != nil {
		return nil, false, nil, false, uerr
	}
	_, envHasCfg := raw["config"]
	_, envHasRules := raw["rules"]
	if envHasCfg || envHasRules {
		var env extEnvelope
		if uerr := json.Unmarshal(trimmed, &env); uerr != nil {
			return nil, false, nil, false, uerr
		}
		if envHasCfg && env.Config != nil {
			cfg = normalizeExtConfig(env.Config)
			hasCfg = true
		}
		if envHasRules {
			if env.Rules == nil {
				env.Rules = []*ExtRule{}
			}
			rules = env.Rules
			hasRules = true
		}
		return cfg, hasCfg, rules, hasRules, nil
	}
	var flat ExtConfig
	if uerr := json.Unmarshal(trimmed, &flat); uerr != nil {
		return nil, false, nil, false, uerr
	}
	return normalizeExtConfig(&flat), true, nil, false, nil
}

// ExtConfig 返回扩展拦截器配置快照。未初始化时按「两个都关」处理。
func (s *Server) ExtConfig() *ExtConfig {
	if v, ok := s.extStore.Load().(*ExtConfig); ok && v != nil {
		return normalizeExtConfig(v)
	}
	return &ExtConfig{MirrorFolders: []string{}, ScriptFolders: []string{}}
}

// SetExtConfig 更新配置：内存态 + 完整 {config, rules} 原子落盘 + 重建规则快照。
func (s *Server) SetExtConfig(c *ExtConfig) {
	nc := normalizeExtConfig(c)
	s.extFileMu.Lock()
	s.extStore.Store(nc)
	s.mu.RLock()
	rules := append([]*ExtRule(nil), s.extRules...)
	s.mu.RUnlock()
	s.persistExtEnvelope(nc, rules)
	s.extFileMu.Unlock()
	s.rebuildExtCache()
}

// LoadExtConfig 启动时载入配置（兼容新 envelope 与旧扁平格式）。
func (s *Server) LoadExtConfig() *ExtConfig {
	path := s.extFilePath()
	data, err := os.ReadFile(path)
	if err != nil {
		c := &ExtConfig{MirrorFolders: []string{}, ScriptFolders: []string{}}
		s.extStore.Store(c)
		return c
	}
	cfg, hasCfg, _, _, lerr := loadExtEnvelope(data)
	if lerr != nil {
		log.Printf("扩展拦截器配置解析失败(%s): %v（按全部关闭处理）", path, lerr)
		c := &ExtConfig{MirrorFolders: []string{}, ScriptFolders: []string{}}
		s.extStore.Store(c)
		s.rebuildExtCache()
		return c
	}
	if !hasCfg {
		c := &ExtConfig{MirrorFolders: []string{}, ScriptFolders: []string{}}
		s.extStore.Store(c)
		s.rebuildExtCache()
		return c
	}
	s.extStore.Store(cfg)
	s.rebuildExtCache()
	log.Printf("扩展拦截器配置已载入：镜像=%v，脚本=%v", cfg.MirrorEnabled, cfg.ScriptEnabled)
	return normalizeExtConfig(cfg)
}

// ExtRules 返回全部扩展规则（含未启用）的副本。
func (s *Server) ExtRules() []*ExtRule {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]*ExtRule, 0, len(s.extRules))
	out = append(out, s.extRules...)
	return out
}

// SetExtRules 整体覆盖扩展规则：内存态 + 完整 {config, rules} 原子落盘 + 重建快照。
func (s *Server) SetExtRules(rs []*ExtRule) {
	if rs == nil {
		rs = []*ExtRule{}
	}
	s.extFileMu.Lock()
	s.mu.Lock()
	s.extRules = rs
	s.mu.Unlock()
	s.persistExtEnvelope(s.ExtConfig(), rs)
	s.extFileMu.Unlock()
	s.rebuildExtCache()
}

// SetExtRulesByKind 仅替换指定 kind 的扩展规则，保留其他 kind 的规则不变。
func (s *Server) SetExtRulesByKind(kind string, rs []*ExtRule) {
	s.extFileMu.Lock()
	s.mu.Lock()
	merged := make([]*ExtRule, 0, len(s.extRules)+len(rs))
	for _, r := range s.extRules {
		if r != nil && r.Kind != kind {
			merged = append(merged, r)
		}
	}
	for _, r := range rs {
		if r != nil {
			merged = append(merged, r)
		}
	}
	s.extRules = merged
	s.mu.Unlock()
	s.persistExtEnvelope(s.ExtConfig(), merged)
	s.extFileMu.Unlock()
	s.rebuildExtCache()
}

// LoadExtRules 启动时载入扩展规则（兼容新 envelope 与旧顶层数组格式）。
func (s *Server) LoadExtRules() []*ExtRule {
	path := s.extFilePath()
	data, err := os.ReadFile(path)
	if err != nil {
		s.rebuildExtCache()
		return nil
	}
	_, _, rs, hasRules, lerr := loadExtEnvelope(data)
	if lerr != nil {
		log.Printf("扩展拦截器规则解析失败(%s): %v", path, lerr)
		s.rebuildExtCache()
		return nil
	}
	if !hasRules {
		s.rebuildExtCache()
		return nil
	}
	s.mu.Lock()
	s.extRules = rs
	s.mu.Unlock()
	s.rebuildExtCache()
	if n := len(rs); n > 0 {
		log.Printf("扩展拦截器规则已载入：%d 条", n)
	}
	return rs
}

// persistExtEnvelope writes the complete {"config": ..., "rules": [...]} envelope atomically.
func (s *Server) persistExtEnvelope(cfg *ExtConfig, rs []*ExtRule) {
	if rs == nil {
		rs = []*ExtRule{}
	}
	payload := extEnvelope{
		Config: normalizeExtConfig(cfg),
		Rules:  rs,
	}
	data, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		log.Printf("扩展拦截器配置序列化失败: %v", err)
		return
	}
	writeJSONAtomic(s.extFilePath(), data)
}

// rebuildExtCache 重建「已启用规则」只读快照。
func (s *Server) rebuildExtCache() {
	cfg := s.ExtConfig()
	s.mu.RLock()
	all := append([]*ExtRule(nil), s.extRules...)
	s.mu.RUnlock()
	active := make([]*ExtRule, 0, len(all))
	for _, r := range all {
		if r == nil || !r.Enabled {
			continue
		}
		switch r.Kind {
		case ExtKindMirror:
			if !cfg.MirrorEnabled {
				continue
			}
		case ExtKindScript:
			if !cfg.ScriptEnabled {
				continue
			}
		default:
			continue
		}
		active = append(active, r)
	}
	s.extRulesCache.Store(active)
}

// snapshotExtRules 取「已启用规则」快照（无锁读）。
func (s *Server) snapshotExtRules() []*ExtRule {
	if v, ok := s.extRulesCache.Load().([]*ExtRule); ok && v != nil {
		return v
	}
	return nil
}

// ---------- 匹配 ----------

func extPhaseOK(r *ExtRule, phase string) bool {
	switch r.Kind {
	case ExtKindMirror:
		return phase == phaseRequest
	case ExtKindScript:
		p := r.Phase
		if p == "" || p == "both" {
			return true
		}
		return p == phase
	}
	return false
}

func extRuleMatches(r *ExtRule, f *Flow, phase string) bool {
	if r == nil || f == nil || !extPhaseOK(r, phase) {
		return false
	}
	if p := strings.TrimSpace(r.URL); p != "" {
		if m := strings.ToUpper(strings.TrimSpace(r.Method)); m != "" && m != "ANY" && m != "*" {
			if !strings.EqualFold(m, f.Method) {
				return false
			}
		}
		return wildcardMatchURL(p, f.URL)
	}
	if strings.TrimSpace(r.Filter) == "" {
		return false
	}
	return matchFlowFilterOrPattern(r.Filter, "", "", "", nil, f, phase)
}

func wildcardMatchURL(pattern, rawURL string) bool {
	p := strings.ToLower(strings.TrimSpace(pattern))
	u := strings.ToLower(rawURL)
	if p == "" || u == "" {
		return false
	}
	if !strings.ContainsAny(p, "*?") {
		if !strings.HasPrefix(u, p) {
			return false
		}
		if len(u) == len(p) {
			return true
		}
		switch u[len(p)] {
		case '/', '?', '#', ':':
			return true
		}
		return false
	}
	pi, ui := 0, 0
	star, mark := -1, 0
	for ui < len(u) {
		if pi < len(p) && (p[pi] == u[ui] || p[pi] == '?') {
			pi++
			ui++
			continue
		}
		if pi < len(p) && p[pi] == '*' {
			star = pi
			mark = ui
			pi++
			continue
		}
		if star >= 0 {
			pi = star + 1
			mark++
			ui = mark
			continue
		}
		return false
	}
	for pi < len(p) && p[pi] == '*' {
		pi++
	}
	return pi == len(p)
}

func (s *Server) matchExtRules(kind string, f *Flow, phase string) []*ExtRule {
	if f != nil && f.Hidden {
		return nil
	}
	s.ensureOrigin(f)
	var out []*ExtRule
	for _, r := range s.snapshotExtRules() {
		if r.Kind != kind {
			continue
		}
		if extRuleMatches(r, f, phase) {
			out = append(out, r)
		}
	}
	for _, r := range s.aiExtRules(kind, f) {
		if extRuleMatches(r, f, phase) {
			f.AIRuleHit = true
			out = append(out, r)
		}
	}
	return out
}

// HasExtRule 判断「是否有命中当前流的该阶段扩展规则」。
func (s *Server) HasExtRule(kind string, f *Flow, phase string) bool {
	for _, r := range s.snapshotExtRules() {
		if r.Kind != kind {
			continue
		}
		if extRuleMatches(r, f, phase) {
			return true
		}
	}
	for _, r := range s.aiExtRules(kind, f) {
		if extRuleMatches(r, f, phase) {
			return true
		}
	}
	return false
}

func (s *Server) HasMirrorRule(f *Flow, phase string) bool {
	return s.HasExtRule(ExtKindMirror, f, phase)
}

// HasScriptRule checks whether any enabled script rule matches f and phase,
// consulting cached hook flags (hasRequest/hasResponse) when known so scripts
// defining only request() do not trigger unnecessary response body buffering.
func (s *Server) HasScriptRule(f *Flow, phase string) bool {
	check := func(r *ExtRule) bool {
		if r.Kind != ExtKindScript || !extRuleMatches(r, f, phase) {
			return false
		}
		if pool := s.loadScriptPool(); pool != nil {
			absPath := s.resolveScriptPath(r.Script)
			if !pool.shouldRunHook(absPath, phase) {
				return false
			}
		}
		return true
	}
	for _, r := range s.snapshotExtRules() {
		if check(r) {
			return true
		}
	}
	for _, r := range s.aiExtRules(ExtKindScript, f) {
		if check(r) {
			return true
		}
	}
	return false
}

// ---------- 镜像 ----------

func (s *Server) ApplyMirror(f *Flow, rawBody []byte) *mirrorTarget {
	if f != nil && f.Hidden {
		return nil
	}
	t := s.MirrorTargetFor(f)
	if t == nil || t.URL == nil {
		return nil
	}
	if orig, err := url.Parse(f.URL); err == nil && orig.Scheme != "" &&
		!strings.EqualFold(orig.Scheme, t.URL.Scheme) {
		s.mirrorLog(t.RuleID, fmt.Sprintf(
			"镜像不支持跨协议改向（%s → %s），已跳过；跨协议请用「重定向」重写",
			orig.Scheme, t.URL.Scheme))
		return nil
	}
	applyFlowURL(f, t.URL)
	f.Tunnel = false
	return t
}

func (s *Server) mirrorLog(ruleID, msg string) {
	now := time.Now()
	s.mirrorLogMu.Lock()
	if s.mirrorLogAt == nil {
		s.mirrorLogAt = map[string]time.Time{}
	}
	last, ok := s.mirrorLogAt[ruleID]
	if ok && now.Sub(last) < 30*time.Second {
		s.mirrorLogMu.Unlock()
		return
	}
	s.mirrorLogAt[ruleID] = now
	s.mirrorLogMu.Unlock()
	log.Printf("[镜像] %s", msg)
}

// ---------- Python 环境解析 ----------

// ResolvePython locates the Python interpreter and queries its version string.
// When customPath is empty, it probes python3, python, py in order via exec.LookPath.
func ResolvePython(customPath string) (resolvedPath, version, errText string) {
	custom := strings.TrimSpace(customPath)
	var candidate string
	if custom == "" {
		for _, name := range []string{"python3", "python", "py"} {
			if p, err := exec.LookPath(name); err == nil && p != "" {
				candidate = p
				break
			}
		}
		if candidate == "" {
			return "", "", "未找到 Python 解释器（已尝试 python3、python、py）"
		}
	} else {
		if filepath.IsAbs(custom) {
			st, err := os.Stat(custom)
			if err != nil {
				return "", "", fmt.Sprintf("Python 路径不存在：%s (%v)", custom, err)
			}
			if st.IsDir() {
				return "", "", fmt.Sprintf("Python 路径是目录：%s", custom)
			}
			candidate = custom
		} else {
			p, err := exec.LookPath(custom)
			if err != nil {
				return "", "", fmt.Sprintf("找不到 Python 解释器：%s (%v)", custom, err)
			}
			candidate = p
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, candidate, "--version")
	sysproc.HideWindow(cmd)
	out, err := cmd.CombinedOutput()
	ver := strings.TrimSpace(string(out))
	if i := strings.IndexAny(ver, "\r\n"); i >= 0 {
		ver = strings.TrimSpace(ver[:i])
	}
	if ctx.Err() == context.DeadlineExceeded {
		return candidate, "", "执行 python --version 超时"
	}
	if err != nil {
		if ver != "" {
			return candidate, "", ver
		}
		return candidate, "", err.Error()
	}
	return candidate, ver, ""
}

// scriptCommand validates runtime and resolves the Python interpreter.
// Node runtime support has been removed; accepted values: "", "auto", "python", "python3", "py".
func scriptCommand(runtime, _ string, env ScriptEnv) (string, []string, error) {
	rt := strings.ToLower(strings.TrimSpace(runtime))
	switch rt {
	case "", "auto", "python", "python3", "py":
		resolved, _, errText := ResolvePython(env.Python)
		if errText != "" && resolved == "" {
			return "", nil, errors.New(errText)
		}
		if resolved == "" {
			return "", nil, errors.New("未找到可用的 Python 解释器")
		}
		return resolved, nil, nil
	default:
		return "", nil, fmt.Errorf("不支持的脚本运行方式：%s（仅支持 auto / python / python3 / py）", runtime)
	}
}

// SetScriptBaseDir configures the base directory used to resolve relative managed script paths
// (for example, "scripts/foo.py" under the application config directory).
func (s *Server) SetScriptBaseDir(dir string) {
	if s == nil {
		return
	}
	s.scriptBaseDir.Store(strings.TrimSpace(dir))
}

func (s *Server) loadScriptBaseDir() string {
	if s == nil {
		return ""
	}
	if v, ok := s.scriptBaseDir.Load().(string); ok {
		return v
	}
	return ""
}

func (s *Server) resolveScriptPath(raw string) string {
	p := strings.TrimSpace(raw)
	if p == "" {
		return ""
	}
	if !filepath.IsAbs(p) {
		if base := s.loadScriptBaseDir(); base != "" {
			cand := filepath.Join(base, p)
			if _, err := os.Stat(cand); err == nil {
				p = cand
			} else {
				legacy := filepath.Join(filepath.Dir(s.extFilePath()), p)
				if _, lerr := os.Stat(legacy); lerr == nil {
					p = legacy
				} else {
					p = cand
				}
			}
		} else {
			p = filepath.Join(filepath.Dir(s.extFilePath()), p)
		}
	}
	if abs, err := filepath.Abs(p); err == nil {
		return abs
	}
	return p
}

func (s *Server) scriptTimeoutValue() time.Duration {
	if s.scriptLimit > 0 {
		return s.scriptLimit
	}
	if sec := s.ExtConfig().ScriptEnv.TimeoutSec; sec > 0 {
		if sec < scriptMinTimeout {
			sec = scriptMinTimeout
		} else if sec > scriptMaxTimeout {
			sec = scriptMaxTimeout
		}
		return time.Duration(sec) * time.Second
	}
	return scriptTimeout
}

// ---------- 脚本执行 ----------

func decodedBodyBytes(raw []byte, enc string) []byte {
	if len(raw) == 0 {
		return []byte{}
	}
	if b, err := DecodeBodyBytes(raw, enc, 8*1024*1024); err == nil {
		if b == nil {
			return []byte{}
		}
		return b
	}
	return raw
}

func cloneScriptMeta(src map[string]any) map[string]any {
	if len(src) == 0 {
		return nil
	}
	out := make(map[string]any, len(src))
	for k, v := range src {
		out[k] = v
	}
	return out
}

func (s *Server) execScriptRule(rule *ExtRule, wreq *scriptWorkerReq) (*scriptWorkerResp, string, int64, error) {
	start := time.Now()
	rt := strings.ToLower(strings.TrimSpace(rule.Runtime))
	switch rt {
	case "", "auto", "python", "python3", "py":
	default:
		return nil, "", 0, fmt.Errorf("不支持的脚本运行方式：%s（仅支持 auto / python / python3 / py）", rule.Runtime)
	}

	absPath := s.resolveScriptPath(rule.Script)
	if absPath == "" {
		return nil, "", 0, fmt.Errorf("脚本路径为空")
	}
	st, statErr := os.Stat(absPath)
	if statErr != nil {
		return nil, absPath, 0, fmt.Errorf("无法访问脚本文件：%v", statErr)
	}
	wreq.ScriptPath = absPath

	timeout := s.scriptTimeoutValue()
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()

	pool := s.ensureScriptPool()
	resp, err := pool.exec(ctx, s.ExtConfig().ScriptEnv.Python, wreq)
	durMs := time.Since(start).Milliseconds()
	if err != nil {
		if ctx.Err() == context.DeadlineExceeded {
			return nil, absPath, durMs, fmt.Errorf("超过 %s 未返回", timeout)
		}
		return nil, absPath, durMs, err
	}
	pool.recordHookInfo(absPath, st, resp.HasRequest, resp.HasResponse)
	return resp, absPath, durMs, nil
}

// ApplyScriptRequest runs matching request-phase scripts via the persistent Python worker pool.
func (s *Server) ApplyScriptRequest(f *Flow, req *nethttp.Request, body []byte, bodyComplete bool) ScriptRequestResult {
	res := ScriptRequestResult{Body: body}
	if f != nil && f.Hidden {
		return res
	}
	rules := s.matchExtRules(ExtKindScript, f, phaseRequest)
	if len(rules) == 0 {
		return res
	}
	seenBody := func() []byte {
		if bodyComplete {
			return res.Body
		}
		return nil
	}
	for _, r := range rules {
		absPath := s.resolveScriptPath(r.Script)
		if pool := s.loadScriptPool(); pool != nil && !pool.shouldRunHook(absPath, phaseRequest) {
			continue
		}
		ruleName := interceptorNameFallback(r.Name, r.Filter, "")
		reqMethod := req.Method
		reqURL := f.URL
		wreq := &scriptWorkerReq{
			Op:     "request",
			FlowID: f.ID,
			Request: &scriptWireReq{
				Method:  req.Method,
				URL:     f.URL,
				Headers: cloneHeaderPairs(req.Header),
				BodyB64: base64.StdEncoding.EncodeToString(seenBody()),
			},
			Metadata: cloneScriptMeta(f.scriptMeta),
		}
		out, resolvedPath, durMs, err := s.execScriptRule(r, wreq)
		if err != nil {
			errMsg := err.Error()
			f.AddNote("请求脚本 " + filepath.Base(r.Script) + " 执行失败：" + errMsg)
			f.addScriptLog(FlowScriptLog{
				RuleID: r.ID, RuleName: ruleName, Phase: phaseRequest,
				Action: "error", DurationMs: durMs, Error: errMsg,
			})
			s.recordScriptLog(ScriptLogEntry{
				RuleID: r.ID, RuleName: ruleName, Script: resolvedPath,
				FlowID: f.ID, Phase: phaseRequest, Method: reqMethod, URL: reqURL,
				DurationMs: durMs, Action: "error", Error: errMsg,
			})
			continue
		}
		if !out.OK {
			f.AddNote("请求脚本 " + filepath.Base(r.Script) + " 执行失败：" + truncateText(out.Error, 300))
			f.addScriptLog(FlowScriptLog{
				RuleID: r.ID, RuleName: ruleName, Phase: phaseRequest,
				Action: "error", DurationMs: durMs, Logs: out.Logs, Error: out.Error,
			})
			s.recordScriptLog(ScriptLogEntry{
				RuleID: r.ID, RuleName: ruleName, Script: resolvedPath,
				FlowID: f.ID, Phase: phaseRequest, Method: reqMethod, URL: reqURL,
				DurationMs: durMs, Action: "error", Logs: out.Logs, Error: out.Error,
			})
			continue
		}

		if out.MetadataChanged || len(out.Metadata) > 0 {
			f.scriptMeta = cloneScriptMeta(out.Metadata)
		}

		if out.Killed {
			f.markInterceptor(ExtKindScript, r.ID, ruleName, HitDirRequest)
			f.AddNote("请求脚本 " + filepath.Base(r.Script) + " 中止了请求")
			f.addScriptLog(FlowScriptLog{
				RuleID: r.ID, RuleName: ruleName, Phase: phaseRequest,
				Action: "killed", DurationMs: durMs, Logs: out.Logs,
			})
			s.recordScriptLog(ScriptLogEntry{
				RuleID: r.ID, RuleName: ruleName, Script: resolvedPath,
				FlowID: f.ID, Phase: phaseRequest, Method: reqMethod, URL: reqURL,
				DurationMs: durMs, Action: "killed", Logs: out.Logs,
			})
			res.Killed = true
			return res
		}

		modified := false
		if out.RequestChanged && out.Request != nil {
			modified = true
			if out.Request.Method != "" && out.Request.Method != req.Method {
				req.Method = out.Request.Method
				f.Method = out.Request.Method
			}
			if out.Request.URL != "" && out.Request.URL != f.URL {
				oldHost := ""
				if req.URL != nil {
					oldHost = req.URL.Host
				}
				if oldHost == "" {
					oldHost = req.Host
				}
				if u, perr := url.Parse(out.Request.URL); perr == nil {
					req.URL = u
					if u.Host != "" && !strings.EqualFold(u.Host, oldHost) {
						req.Host = u.Host
					} else if req.Host == "" {
						req.Host = u.Host
					}
					applyFlowURL(f, u)
				}
			}
			if out.Request.Headers != nil {
				setHeaderPairs(req.Header, out.Request.Headers)
				f.ReqHeaders = cloneHeaderPairs(req.Header)
			}
			if out.Request.BodyChanged {
				if !bodyComplete {
					f.AddNote("脚本 " + filepath.Base(r.Script) + " 想改请求体，但请求体走了流式转发（长度未知或超过记录上限），正文修改未生效；其余修改已应用")
				} else if nb, derr := base64.StdEncoding.DecodeString(out.Request.BodyB64); derr == nil {
					res.Body = nb
					f.ReqBody = decodeContent(nb, "")
					req.ContentLength = int64(len(nb))
				} else {
					f.AddNote("请求脚本 " + filepath.Base(r.Script) + " 返回的 body 不是合法 base64，已忽略")
				}
			}
		}

		if out.Mock && out.Response != nil {
			mockBody, derr := base64.StdEncoding.DecodeString(out.Response.BodyB64)
			if derr != nil {
				f.AddNote("请求脚本 " + filepath.Base(r.Script) + " 构造的 mock body 不是合法 base64，已置空")
				mockBody = nil
			}
			code := out.Response.StatusCode
			if code <= 0 {
				code = nethttp.StatusOK
			}
			reason := out.Response.Reason
			if reason == "" {
				reason = nethttp.StatusText(code)
			}
			hdr := make(nethttp.Header)
			setHeaderPairs(hdr, out.Response.Headers)
			mockResp := &nethttp.Response{
				Proto:      "HTTP/1.1",
				ProtoMajor: 1,
				ProtoMinor: 1,
				StatusCode: code,
				Status:     fmt.Sprintf("%d %s", code, reason),
				Header:     hdr,
			}
			f.markInterceptor(ExtKindScript, r.ID, ruleName, HitDirRequest)
			f.addScriptLog(FlowScriptLog{
				RuleID: r.ID, RuleName: ruleName, Phase: phaseRequest,
				Action: "mock", DurationMs: durMs, Logs: out.Logs,
			})
			s.recordScriptLog(ScriptLogEntry{
				RuleID: r.ID, RuleName: ruleName, Script: resolvedPath,
				FlowID: f.ID, Phase: phaseRequest, Method: req.Method, URL: f.URL,
				DurationMs: durMs, Action: "mock", Logs: out.Logs,
			})
			res.MockResp = mockResp
			res.MockBody = mockBody
			return res
		}

		action := "noop"
		if modified {
			action = "modified"
			f.markInterceptor(ExtKindScript, r.ID, ruleName, HitDirRequest)
		}
		f.addScriptLog(FlowScriptLog{
			RuleID: r.ID, RuleName: ruleName, Phase: phaseRequest,
			Action: action, DurationMs: durMs, Logs: out.Logs,
		})
		s.recordScriptLog(ScriptLogEntry{
			RuleID: r.ID, RuleName: ruleName, Script: resolvedPath,
			FlowID: f.ID, Phase: phaseRequest, Method: req.Method, URL: f.URL,
			DurationMs: durMs, Action: action, Logs: out.Logs,
		})
	}
	return res
}

// ApplyScriptResponse runs matching response-phase scripts via the persistent Python worker pool.
// When bodyComplete is false (streaming response), headers/status/kill still run, while body
// mutations are skipped with a Flow note.
func (s *Server) ApplyScriptResponse(f *Flow, resp *nethttp.Response, body []byte, bodyComplete bool) ScriptResponseResult {
	res := ScriptResponseResult{Body: body}
	if f != nil && f.Hidden {
		return res
	}
	rules := s.matchExtRules(ExtKindScript, f, phaseResponse)
	if len(rules) == 0 {
		return res
	}
	reqHeaders := f.ReqHeaders
	reqBodyBytes := []byte(f.ReqBody)
	for _, r := range rules {
		absPath := s.resolveScriptPath(r.Script)
		if pool := s.loadScriptPool(); pool != nil && !pool.shouldRunHook(absPath, phaseResponse) {
			continue
		}
		ruleName := interceptorNameFallback(r.Name, r.Filter, "")
		var respBodyB64 string
		if bodyComplete {
			respBodyB64 = base64.StdEncoding.EncodeToString(res.Body)
		}
		reason := cleanStatusText(resp.StatusCode, resp.Status)
		if reason == "" {
			reason = nethttp.StatusText(resp.StatusCode)
		}
		wreq := &scriptWorkerReq{
			Op:     "response",
			FlowID: f.ID,
			Request: &scriptWireReq{
				Method:  f.Method,
				URL:     f.URL,
				Headers: reqHeaders,
				BodyB64: base64.StdEncoding.EncodeToString(reqBodyBytes),
			},
			Response: &scriptWireResp{
				StatusCode: resp.StatusCode,
				Reason:     reason,
				Headers:    cloneHeaderPairs(resp.Header),
				BodyB64:    respBodyB64,
			},
			Metadata: cloneScriptMeta(f.scriptMeta),
		}
		out, resolvedPath, durMs, err := s.execScriptRule(r, wreq)
		if err != nil {
			errMsg := err.Error()
			f.AddNote("响应脚本 " + filepath.Base(r.Script) + " 执行失败：" + errMsg)
			f.addScriptLog(FlowScriptLog{
				RuleID: r.ID, RuleName: ruleName, Phase: phaseResponse,
				Action: "error", DurationMs: durMs, Error: errMsg,
			})
			s.recordScriptLog(ScriptLogEntry{
				RuleID: r.ID, RuleName: ruleName, Script: resolvedPath,
				FlowID: f.ID, Phase: phaseResponse, Method: f.Method, URL: f.URL,
				DurationMs: durMs, Action: "error", Error: errMsg,
			})
			continue
		}
		if !out.OK {
			f.AddNote("响应脚本 " + filepath.Base(r.Script) + " 执行失败：" + truncateText(out.Error, 300))
			f.addScriptLog(FlowScriptLog{
				RuleID: r.ID, RuleName: ruleName, Phase: phaseResponse,
				Action: "error", DurationMs: durMs, Logs: out.Logs, Error: out.Error,
			})
			s.recordScriptLog(ScriptLogEntry{
				RuleID: r.ID, RuleName: ruleName, Script: resolvedPath,
				FlowID: f.ID, Phase: phaseResponse, Method: f.Method, URL: f.URL,
				DurationMs: durMs, Action: "error", Logs: out.Logs, Error: out.Error,
			})
			continue
		}

		if out.MetadataChanged || len(out.Metadata) > 0 {
			f.scriptMeta = cloneScriptMeta(out.Metadata)
		}

		if out.Killed {
			f.markInterceptor(ExtKindScript, r.ID, ruleName, HitDirResponse)
			f.AddNote("响应脚本 " + filepath.Base(r.Script) + " 中止了响应")
			f.addScriptLog(FlowScriptLog{
				RuleID: r.ID, RuleName: ruleName, Phase: phaseResponse,
				Action: "killed", DurationMs: durMs, Logs: out.Logs,
			})
			s.recordScriptLog(ScriptLogEntry{
				RuleID: r.ID, RuleName: ruleName, Script: resolvedPath,
				FlowID: f.ID, Phase: phaseResponse, Method: f.Method, URL: f.URL,
				DurationMs: durMs, Action: "killed", Logs: out.Logs,
			})
			res.Killed = true
			return res
		}

		modified := false
		if out.ResponseChanged && out.Response != nil {
			modified = true
			if out.Response.StatusCode > 0 {
				resp.StatusCode = out.Response.StatusCode
				rText := out.Response.Reason
				if rText == "" {
					rText = nethttp.StatusText(out.Response.StatusCode)
				}
				resp.Status = fmt.Sprintf("%d %s", out.Response.StatusCode, rText)
				f.StatusCode = out.Response.StatusCode
				f.StatusText = cleanStatusText(out.Response.StatusCode, resp.Status)
			}
			if out.Response.Headers != nil {
				setHeaderPairs(resp.Header, out.Response.Headers)
				f.RespHeaders = cloneHeaderPairs(resp.Header)
				f.RespContentType = resp.Header.Get("Content-Type")
			}
			if out.Response.BodyChanged {
				if !bodyComplete {
					f.AddNote("脚本 " + filepath.Base(r.Script) + " 想改响应体，但响应体走了流式转发（长度未知或超过记录上限），正文修改未生效；其余修改已应用")
				} else if nb, derr := base64.StdEncoding.DecodeString(out.Response.BodyB64); derr == nil {
					res.Body = nb
					f.RespBody = decodeContent(nb, "")
				} else {
					f.AddNote("响应脚本 " + filepath.Base(r.Script) + " 返回的 body 不是合法 base64，已忽略")
				}
			}
		}

		action := "noop"
		if modified {
			action = "modified"
			f.markInterceptor(ExtKindScript, r.ID, ruleName, HitDirResponse)
		}
		f.addScriptLog(FlowScriptLog{
			RuleID: r.ID, RuleName: ruleName, Phase: phaseResponse,
			Action: action, DurationMs: durMs, Logs: out.Logs,
		})
		s.recordScriptLog(ScriptLogEntry{
			RuleID: r.ID, RuleName: ruleName, Script: resolvedPath,
			FlowID: f.ID, Phase: phaseResponse, Method: f.Method, URL: f.URL,
			DurationMs: durMs, Action: action, Logs: out.Logs,
		})
	}
	return res
}

// ---------- 脚本 Mock 写回助手 ----------

func (s *Server) finalizeScriptMock(f *Flow, mockResp *nethttp.Response, mockBody []byte) []byte {
	stripResponseHopByHop(mockResp.Header)
	mockResp.Header.Del("Transfer-Encoding")
	mockResp.Header.Del("Content-Length")
	s.stripAltSvcIfEnabled(mockResp.Header)
	if !respCodeAllowsBody(mockResp.StatusCode) {
		mockBody = nil
		mockResp.ContentLength = 0
	} else {
		mockResp.Header.Set("Content-Length", strconv.Itoa(len(mockBody)))
		mockResp.ContentLength = int64(len(mockBody))
	}
	f.StatusCode = mockResp.StatusCode
	f.StatusText = cleanStatusText(mockResp.StatusCode, mockResp.Status)
	f.RespHeaders = cloneHeaderPairs(mockResp.Header)
	f.RespContentType = mockResp.Header.Get("Content-Type")
	f.RespBody = decodeContent(mockBody, contentEncodingOf(mockResp.Header))
	f.captureImageBody(f.RespContentType, contentEncodingOf(mockResp.Header), mockBody)
	f.RespSize = len(mockBody)
	f.RespBodySize = len(mockBody)
	f.RespBodyKept = int64(len(mockBody))
	f.RespHeadersSize = headersByteSize(f.RespHeaders, mockResp.Proto+" "+mockResp.Status)
	f.TotalSize = f.ReqHeadersSize + f.ReqBodySize + f.RespHeadersSize + f.RespBodySize
	f.RespTruncated = false
	f.Pending = false
	return mockBody
}

func (s *Server) respondScriptMockWriter(f *Flow, w nethttp.ResponseWriter, r *nethttp.Request, res ScriptRequestResult, start time.Time) {
	body := s.finalizeScriptMock(f, res.MockResp, res.MockBody)
	for k, vs := range res.MockResp.Header {
		for _, v := range vs {
			w.Header().Add(k, v)
		}
	}
	now := time.Now()
	f.RespStartMs = now.UnixMilli()
	w.WriteHeader(res.MockResp.StatusCode)
	if (r == nil || !strings.EqualFold(r.Method, nethttp.MethodHead)) && len(body) > 0 {
		if _, werr := w.Write(body); werr != nil {
			f.Error = werr.Error()
		}
	}
	end := time.Now()
	f.RespEndMs = end.UnixMilli()
	f.DurationMs = end.Sub(start).Milliseconds()
	s.publish(f)
}

func (s *Server) respondScriptMockConn(f *Flow, conn interface {
	Write([]byte) (int, error)
	Close() error
}, req *nethttp.Request, res ScriptRequestResult, start time.Time) bool {
	body := s.finalizeScriptMock(f, res.MockResp, res.MockBody)
	if req != nil && req.Close {
		res.MockResp.Header.Set("Connection", "close")
	}
	var headBuf bytes.Buffer
	statusText := cleanStatusText(res.MockResp.StatusCode, res.MockResp.Status)
	if statusText == "" {
		statusText = nethttp.StatusText(res.MockResp.StatusCode)
	}
	fmt.Fprintf(&headBuf, "HTTP/1.1 %d %s\r\n", res.MockResp.StatusCode, statusText)
	_ = res.MockResp.Header.Write(&headBuf)
	headBuf.WriteString("\r\n")

	now := time.Now()
	f.RespStartMs = now.UnixMilli()
	writeOK := true
	if _, werr := conn.Write(headBuf.Bytes()); werr != nil {
		f.Error = werr.Error()
		writeOK = false
	} else if (req == nil || !strings.EqualFold(req.Method, nethttp.MethodHead)) && len(body) > 0 {
		if _, werr := conn.Write(body); werr != nil {
			f.Error = werr.Error()
			writeOK = false
		}
	}
	end := time.Now()
	f.RespEndMs = end.UnixMilli()
	f.DurationMs = end.Sub(start).Milliseconds()
	s.publish(f)
	if !writeOK {
		_ = conn.Close()
		return false
	}
	return true
}

// ---------- 小工具 ----------

type limitedWriter struct {
	buf *bytes.Buffer
	max int
}

func (w *limitedWriter) Write(p []byte) (int, error) {
	if room := w.max - w.buf.Len(); room > 0 {
		if len(p) <= room {
			w.buf.Write(p)
		} else {
			w.buf.Write(p[:room])
		}
	}
	return len(p), nil
}

func cloneHeaderPairs(h nethttp.Header) [][2]string {
	if len(h) == 0 {
		return nil
	}
	out := make([][2]string, 0, len(h))
	for k, vs := range h {
		for _, v := range vs {
			out = append(out, [2]string{k, v})
		}
	}
	sortHeaderPairs(out)
	return out
}

func setHeaderPairs(dst nethttp.Header, pairs [][2]string) {
	for k := range dst {
		delete(dst, k)
	}
	for _, p := range pairs {
		if len(p) != 2 {
			continue
		}
		dst.Add(p[0], p[1])
	}
}

func applyFlowURL(f *Flow, u *url.URL) {
	f.URL = u.String()
	f.Scheme = u.Scheme
	f.Host = u.Host
	f.Path = u.Path
}

func sortHeaderPairs(pairs [][2]string) {
	sort.Slice(pairs, func(i, j int) bool {
		if pairs[i][0] != pairs[j][0] {
			return pairs[i][0] < pairs[j][0]
		}
		return pairs[i][1] < pairs[j][1]
	})
}

func writeJSONAtomicE(path string, data []byte) error {
	if err := atomicfile.WriteFileWithBackup(path, data, 0o644); err != nil {
		log.Printf("落盘失败(%s): %v", path, err)
		return err
	}
	return nil
}

func writeJSONAtomic(path string, data []byte) {
	_ = writeJSONAtomicE(path, data)
}

func truncateText(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}
