package uisrv

// 脚本管理与运行环境的辅助 API。
//
// 端点：
//
// GET    /api/script/env          读「脚本环境」+ 检测结果（python 版本与超时）
// PUT    /api/script/env          保存 python 解释器路径（空 = 走 PATH）与 timeoutSec
// GET    /api/script/file?name=x  读受管脚本文件（配置目录/scripts/）
// GET    /api/script/file?ruleId= 按已保存脚本规则读取（受管文件或规则绑定的外部 .py 只读）
// PUT    /api/script/file         写受管脚本文件 {name, content}
// DELETE /api/script/file?name=x  删除未被任何规则引用的受管脚本文件
// POST   /api/script/file/copy    复制受管脚本文件 {from, to}
// GET    /api/script/logs         读脚本执行日志 {items:[...]}
// DELETE /api/script/logs         清空脚本执行日志
// GET    /api/script/logs/stream  SSE 实时推送脚本执行日志
// POST   /api/script/dryrun       无网络干跑脚本（支持 synthetic sample 或已抓 flowId）
// POST   /api/script/check        只读静态检查脚本语法与 Qing 语义诊断
// GET    /api/script/recent       最近抓包列表（供干跑选择器使用）
// GET    /api/script/tpl          读「我的模板」
// PUT    /api/script/tpl          保存「我的模板」{items:[{id,name,code,updated}]}
//
// 为什么脚本文件走接口而不是让编辑器直接写盘：
// 界面跑在 WebView2 / WKWebView 里，没有文件系统权限；而且受管目录能保证「脚本文件都在一处」，
// 规则里只存相对名，换机器/迁移配置目录时不会断链。
//
// 安全边界：受管文件名字只接受单层文件名 + 白名单扩展名（.py / .txt），解析后的绝对路径
// 必须仍在 scripts/ 内；外部 .py 只允许读取已保存脚本规则显式绑定的绝对路径（只读），
// 禁止任意路径读取或写入。

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"qing/core/internal/i18n"
	"qing/core/internal/proxy"
)

const (
	scriptFileMaxBytes    = 1 << 20 // 单个脚本 1MB，远超正常脚本体积
	scriptDryRunMaxBytes  = 4 << 20 // 干跑请求上限 4MB（含内联代码与样本正文）
	scriptDefaultTimeout  = 8
	scriptMaxTimeout      = 60
	scriptDefaultLogLimit = 200
	scriptRecentFlowLimit = 50
	scriptTplFileName     = "script-templates.json"
)

// scriptDir 返回受管的脚本目录（配置目录/scripts）。
func (a *Server) scriptDir() string {
	dir := filepath.Dir(a.configPath)
	if dir == "" || dir == "." {
		return "scripts"
	}
	return filepath.Join(dir, "scripts")
}

// scriptFileName 校验并返回受管目录的安全文件名（仅允许单层 .py / .txt）；不合法返回空串。
func scriptFileName(raw string) string {
	name := strings.TrimSpace(raw)
	if name == "" || len(name) > 128 {
		return ""
	}
	// 只允许单层文件名：含分隔符 / 盘符 / 上跳一律拒绝。
	if strings.ContainsAny(name, `/\:*?"<>|`) || strings.Contains(name, "..") {
		return ""
	}
	if filepath.Base(name) != name {
		return ""
	}
	switch strings.ToLower(filepath.Ext(name)) {
	case ".py", ".txt":
		return name
	}
	return ""
}

// managedScriptName 将规则中的 script 字段（如 "scripts/demo.py" 或 "demo.py"）规范化为受管文件名。
// 非受管路径（如绝对路径、含子目录或非法扩展名）返回空串。
func managedScriptName(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	s = strings.ReplaceAll(s, `\`, "/")
	s = strings.TrimPrefix(s, "./")
	if strings.HasPrefix(s, "scripts/") {
		s = strings.TrimPrefix(s, "scripts/")
	}
	return scriptFileName(s)
}

// scriptPathInDir 返回 scripts/<name> 并做 Rel 越界双保险校验。
func (a *Server) scriptPathInDir(name string) (string, bool) {
	dir := a.scriptDir()
	p := filepath.Join(dir, name)
	rel, err := filepath.Rel(dir, p)
	if err != nil || rel == "" || rel == "." || strings.HasPrefix(rel, "..") || filepath.IsAbs(rel) {
		return "", false
	}
	return p, true
}

// findScriptRule 按规则 ID 查找已保存的脚本规则。
func (a *Server) findScriptRule(ruleID string) *proxy.ExtRule {
	ruleID = strings.TrimSpace(ruleID)
	if ruleID == "" {
		return nil
	}
	for _, r := range a.srv.ExtRules() {
		if r != nil && r.Kind == proxy.ExtKindScript && r.ID == ruleID {
			return r
		}
	}
	return nil
}

// isManagedScriptReferenced 检查受管文件名是否仍被任一已保存的脚本规则引用。
func (a *Server) isManagedScriptReferenced(name string) bool {
	if name == "" {
		return false
	}
	for _, r := range a.srv.ExtRules() {
		if r != nil && r.Kind == proxy.ExtKindScript && managedScriptName(r.Script) == name {
			return true
		}
	}
	return false
}

// isSafeExternalPyPath 校验已保存脚本规则绑定的外部脚本路径：必须是绝对路径且扩展名为 .py。
func isSafeExternalPyPath(raw string) (string, bool) {
	if raw == "" || strings.ContainsAny(raw, "\r\n\x00") {
		return "", false
	}
	if !filepath.IsAbs(raw) {
		return "", false
	}
	clean := filepath.Clean(raw)
	if strings.ToLower(filepath.Ext(clean)) != ".py" {
		return "", false
	}
	return clean, true
}

type scriptFileReq struct {
	Name    string `json:"name"`
	Content string `json:"content"`
}

func (a *Server) handleScriptFile(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		if ruleID := strings.TrimSpace(r.URL.Query().Get("ruleId")); ruleID != "" {
			a.handleScriptFileByRule(w, r, ruleID)
			return
		}
		name := scriptFileName(r.URL.Query().Get("name"))
		if name == "" {
			http.Error(w, a.tReq(r, i18n.KeyCoreErrScriptBadName), http.StatusBadRequest)
			return
		}
		p, ok := a.scriptPathInDir(name)
		if !ok {
			http.Error(w, a.tReq(r, i18n.KeyCoreErrScriptBadPath), http.StatusBadRequest)
			return
		}
		data, err := os.ReadFile(p)
		if err != nil {
			writeJSON(w, http.StatusOK, map[string]any{
				"name":     name,
				"path":     p,
				"external": false,
				"content":  "",
				"exists":   false,
			})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"name":     name,
			"path":     p,
			"external": false,
			"content":  string(data),
			"exists":   true,
		})

	case http.MethodPut, http.MethodPost:
		raw, err := io.ReadAll(io.LimitReader(r.Body, scriptFileMaxBytes+64<<10))
		if err != nil {
			http.Error(w, "read body: "+err.Error(), http.StatusBadRequest)
			return
		}
		var in scriptFileReq
		if err := json.Unmarshal(raw, &in); err != nil {
			http.Error(w, "invalid json: "+err.Error(), http.StatusBadRequest)
			return
		}
		name := scriptFileName(in.Name)
		if name == "" {
			http.Error(w, a.tReq(r, i18n.KeyCoreErrScriptBadNameExt), http.StatusBadRequest)
			return
		}
		if len(in.Content) > scriptFileMaxBytes {
			http.Error(w, a.tReq(r, i18n.KeyCoreErrScriptTooLarge), http.StatusBadRequest)
			return
		}
		dir := a.scriptDir()
		if err := os.MkdirAll(dir, 0o755); err != nil {
			http.Error(w, a.tReq(r, i18n.KeyCoreErrScriptMkdirFail, "err", err.Error()), http.StatusInternalServerError)
			return
		}
		p, ok := a.scriptPathInDir(name)
		if !ok {
			http.Error(w, a.tReq(r, i18n.KeyCoreErrScriptBadPath), http.StatusBadRequest)
			return
		}
		if err := os.WriteFile(p, []byte(in.Content), 0o644); err != nil {
			http.Error(w, a.tReq(r, i18n.KeyCoreErrScriptWriteFail, "err", err.Error()), http.StatusInternalServerError)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "name": name, "path": p})

	case http.MethodDelete:
		name := scriptFileName(r.URL.Query().Get("name"))
		if name == "" {
			http.Error(w, a.tReq(r, i18n.KeyCoreErrScriptBadName), http.StatusBadRequest)
			return
		}
		if a.isManagedScriptReferenced(name) {
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "deleted": false})
			return
		}
		p, ok := a.scriptPathInDir(name)
		if !ok {
			http.Error(w, a.tReq(r, i18n.KeyCoreErrScriptBadPath), http.StatusBadRequest)
			return
		}
		err := os.Remove(p)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				writeJSON(w, http.StatusOK, map[string]any{"ok": true, "deleted": false})
				return
			}
			http.Error(w, "delete script: "+err.Error(), http.StatusInternalServerError)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "deleted": true})

	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

func (a *Server) handleScriptFileByRule(w http.ResponseWriter, r *http.Request, ruleID string) {
	rule := a.findScriptRule(ruleID)
	if rule == nil {
		http.Error(w, "script rule not found", http.StatusNotFound)
		return
	}
	if mname := managedScriptName(rule.Script); mname != "" {
		p, ok := a.scriptPathInDir(mname)
		if !ok {
			http.Error(w, a.tReq(r, i18n.KeyCoreErrScriptBadPath), http.StatusBadRequest)
			return
		}
		data, err := os.ReadFile(p)
		if err != nil {
			writeJSON(w, http.StatusOK, map[string]any{
				"name":     mname,
				"path":     p,
				"external": false,
				"exists":   false,
				"content":  "",
			})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"name":     mname,
			"path":     p,
			"external": false,
			"exists":   true,
			"content":  string(data),
		})
		return
	}
	cleanPath, ok := isSafeExternalPyPath(rule.Script)
	if !ok {
		http.Error(w, a.tReq(r, i18n.KeyCoreErrScriptBadPath), http.StatusBadRequest)
		return
	}
	st, err := os.Stat(cleanPath)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{
			"name":     filepath.Base(cleanPath),
			"path":     cleanPath,
			"external": true,
			"exists":   false,
			"content":  "",
		})
		return
	}
	if st.Size() > scriptFileMaxBytes {
		http.Error(w, a.tReq(r, i18n.KeyCoreErrScriptTooLarge), http.StatusBadRequest)
		return
	}
	data, err := os.ReadFile(cleanPath)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{
			"name":     filepath.Base(cleanPath),
			"path":     cleanPath,
			"external": true,
			"exists":   false,
			"content":  "",
		})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"name":     filepath.Base(cleanPath),
		"path":     cleanPath,
		"external": true,
		"exists":   true,
		"content":  string(data),
	})
}

func (a *Server) handleScriptFileCopy(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, 64<<10))
	if err != nil {
		http.Error(w, "read body: "+err.Error(), http.StatusBadRequest)
		return
	}
	var in struct {
		From string `json:"from"`
		To   string `json:"to"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		http.Error(w, "invalid json: "+err.Error(), http.StatusBadRequest)
		return
	}
	fromName := scriptFileName(in.From)
	toName := scriptFileName(in.To)
	if fromName == "" || toName == "" {
		http.Error(w, a.tReq(r, i18n.KeyCoreErrScriptBadNameExt), http.StatusBadRequest)
		return
	}
	src, ok := a.scriptPathInDir(fromName)
	if !ok {
		http.Error(w, a.tReq(r, i18n.KeyCoreErrScriptBadPath), http.StatusBadRequest)
		return
	}
	dst, ok := a.scriptPathInDir(toName)
	if !ok {
		http.Error(w, a.tReq(r, i18n.KeyCoreErrScriptBadPath), http.StatusBadRequest)
		return
	}
	data, err := os.ReadFile(src)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			http.Error(w, "source script not found", http.StatusNotFound)
			return
		}
		http.Error(w, "read source script: "+err.Error(), http.StatusInternalServerError)
		return
	}
	if len(data) > scriptFileMaxBytes {
		http.Error(w, a.tReq(r, i18n.KeyCoreErrScriptTooLarge), http.StatusBadRequest)
		return
	}
	if err := os.MkdirAll(a.scriptDir(), 0o755); err != nil {
		http.Error(w, a.tReq(r, i18n.KeyCoreErrScriptMkdirFail, "err", err.Error()), http.StatusInternalServerError)
		return
	}
	if err := os.WriteFile(dst, data, 0o644); err != nil {
		http.Error(w, a.tReq(r, i18n.KeyCoreErrScriptWriteFail, "err", err.Error()), http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "name": toName, "path": dst})
}

// ---------- 脚本环境 ----------

type scriptEnvInfo struct {
	Python        string `json:"python"`
	PythonPath    string `json:"pythonPath,omitempty"`
	PythonVersion string `json:"pythonVersion,omitempty"`
	PythonError   string `json:"pythonError,omitempty"`
	TimeoutSec    int    `json:"timeoutSec"`
}

func (a *Server) handleScriptEnv(w http.ResponseWriter, r *http.Request) {
	cfg := a.srv.ExtConfig()
	switch r.Method {
	case http.MethodGet:
		timeoutSec := cfg.ScriptEnv.TimeoutSec
		if timeoutSec <= 0 {
			timeoutSec = scriptDefaultTimeout
		}
		pyPath, pyVer, pyErr := proxy.ResolvePython(cfg.ScriptEnv.Python)
		info := scriptEnvInfo{
			Python:        cfg.ScriptEnv.Python,
			PythonPath:    pyPath,
			PythonVersion: pyVer,
			PythonError:   pyErr,
			TimeoutSec:    timeoutSec,
		}
		writeJSON(w, http.StatusOK, info)

	case http.MethodPut, http.MethodPost:
		var in struct {
			Python     string `json:"python"`
			TimeoutSec *int   `json:"timeoutSec"`
		}
		raw, err := io.ReadAll(io.LimitReader(r.Body, 64<<10))
		if err != nil {
			http.Error(w, "read body: "+err.Error(), http.StatusBadRequest)
			return
		}
		if err := json.Unmarshal(raw, &in); err != nil {
			http.Error(w, "invalid json: "+err.Error(), http.StatusBadRequest)
			return
		}
		py := strings.TrimSpace(in.Python)
		// 只做基本防呆：允许空（走 PATH）或绝对路径。不做「文件必须存在」的强校验 ——
		// 用户可能先填好、再把解释器拷过来。
		if py != "" && strings.ContainsAny(py, "\r\n") {
			http.Error(w, a.tReq(r, i18n.KeyCoreErrScriptPythonBad), http.StatusBadRequest)
			return
		}
		timeoutSec := cfg.ScriptEnv.TimeoutSec
		if in.TimeoutSec != nil {
			if *in.TimeoutSec < 0 || *in.TimeoutSec > scriptMaxTimeout {
				http.Error(w, "timeoutSec must be 0 or 1..60", http.StatusBadRequest)
				return
			}
			timeoutSec = *in.TimeoutSec
		}
		next := proxyExtConfigClone(cfg)
		next.ScriptEnv.Python = py
		next.ScriptEnv.TimeoutSec = timeoutSec
		a.srv.SetExtConfig(next)
		effectiveTimeout := timeoutSec
		if effectiveTimeout <= 0 {
			effectiveTimeout = scriptDefaultTimeout
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":         true,
			"python":     py,
			"timeoutSec": effectiveTimeout,
		})

	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

// ---------- 脚本执行日志与 SSE ----------

func (a *Server) handleScriptLogs(w http.ResponseWriter, r *http.Request) {
	ruleID := strings.TrimSpace(r.URL.Query().Get("ruleId"))
	switch r.Method {
	case http.MethodGet:
		limit := scriptDefaultLogLimit
		if ls := strings.TrimSpace(r.URL.Query().Get("limit")); ls != "" {
			if n, err := strconv.Atoi(ls); err == nil && n > 0 {
				limit = n
			}
		}
		items := a.srv.ScriptLogs(ruleID, limit)
		if items == nil {
			items = []proxy.ScriptLogEntry{}
		}
		writeJSON(w, http.StatusOK, map[string]any{"items": items})

	case http.MethodDelete:
		a.srv.ClearScriptLogs(ruleID)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})

	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

func (a *Server) handleScriptLogsStream(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	fl, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}
	ruleID := strings.TrimSpace(r.URL.Query().Get("ruleId"))

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")

	ch, unsub := a.srv.SubscribeScriptLogs()
	defer unsub()

	_, _ = w.Write([]byte(": connected\n\n"))
	fl.Flush()

	heartbeat := time.NewTicker(25 * time.Second)
	defer heartbeat.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-heartbeat.C:
			_, _ = w.Write([]byte(": ping\n\n"))
			fl.Flush()
		case entry, ok := <-ch:
			if !ok {
				return
			}
			if ruleID != "" && entry.RuleID != ruleID {
				continue
			}
			writeSSE(fl, w, entry)
		}
	}
}

// ---------- 脚本干跑与最近会话 ----------

type scriptDryRunHTTPReq struct {
	RuleID     string                   `json:"ruleId"`
	RuleName   string                   `json:"ruleName"`
	Code       string                   `json:"code"`
	ScriptPath string                   `json:"scriptPath"`
	Phase      string                   `json:"phase"`
	FlowID     string                   `json:"flowId"`
	Sample     proxy.ScriptDryRunSample `json:"sample"`
}

func copyPairsSlice(src [][2]string) [][2]string {
	if len(src) == 0 {
		return nil
	}
	out := make([][2]string, len(src))
	copy(out, src)
	return out
}

// dryRunSampleFromFlow 从已抓会话构造干跑样本（正文优先解压为明文，便于脚本读写）。
func (a *Server) dryRunSampleFromFlow(flowID string) (proxy.ScriptDryRunSample, bool) {
	f := a.srv.FlowByID(strings.TrimSpace(flowID))
	if f == nil {
		return proxy.ScriptDryRunSample{}, false
	}
	sample := proxy.ScriptDryRunSample{
		Method:      f.Method,
		URL:         f.URL,
		Headers:     copyPairsSlice(f.ReqHeaders),
		StatusCode:  f.StatusCode,
		RespHeaders: copyPairsSlice(f.RespHeaders),
	}
	if raw, _, err := a.readFlowBodyBytes(f, "live", "req", true); err == nil && len(raw) > 0 {
		sample.BodyBase64 = base64.StdEncoding.EncodeToString(raw)
	}
	if raw, _, err := a.readFlowBodyBytes(f, "live", "resp", true); err == nil && len(raw) > 0 {
		sample.RespBodyB64 = base64.StdEncoding.EncodeToString(raw)
	}
	return sample, true
}

func (a *Server) handleScriptDryRun(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, scriptDryRunMaxBytes))
	if err != nil {
		http.Error(w, "read body: "+err.Error(), http.StatusBadRequest)
		return
	}
	var in scriptDryRunHTTPReq
	if err := json.Unmarshal(raw, &in); err != nil {
		http.Error(w, "invalid json: "+err.Error(), http.StatusBadRequest)
		return
	}
	ruleID := strings.TrimSpace(in.RuleID)
	ruleName := strings.TrimSpace(in.RuleName)
	var rule *proxy.ExtRule
	if ruleID != "" {
		rule = a.findScriptRule(ruleID)
		if ruleName == "" && rule != nil {
			ruleName = rule.Name
		}
	}

	resolvedPath := ""
	if in.Code == "" && strings.TrimSpace(in.ScriptPath) != "" {
		sp := strings.TrimSpace(in.ScriptPath)
		if mname := managedScriptName(sp); mname != "" {
			p, ok := a.scriptPathInDir(mname)
			if !ok {
				http.Error(w, a.tReq(r, i18n.KeyCoreErrScriptBadPath), http.StatusBadRequest)
				return
			}
			resolvedPath = p
		} else if rule != nil {
			cleanRulePath, ok := isSafeExternalPyPath(rule.Script)
			if !ok || filepath.Clean(sp) != cleanRulePath {
				http.Error(w, a.tReq(r, i18n.KeyCoreErrScriptBadPath), http.StatusBadRequest)
				return
			}
			resolvedPath = cleanRulePath
		} else {
			http.Error(w, a.tReq(r, i18n.KeyCoreErrScriptBadPath), http.StatusBadRequest)
			return
		}
	}

	sample := in.Sample
	if flowID := strings.TrimSpace(in.FlowID); flowID != "" {
		var ok bool
		sample, ok = a.dryRunSampleFromFlow(flowID)
		if !ok {
			http.Error(w, a.tReq(r, i18n.KeyCoreErrFlowNotFound), http.StatusNotFound)
			return
		}
	}

	res := a.srv.DryRunScript(proxy.ScriptDryRunRequest{
		RuleID:     ruleID,
		RuleName:   ruleName,
		Code:       in.Code,
		ScriptPath: resolvedPath,
		Phase:      in.Phase,
		Sample:     sample,
	})
	writeJSON(w, http.StatusOK, res)
}

func (a *Server) handleScriptCheck(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	const maxBody = scriptFileMaxBytes + 64<<10
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxBody+1))
	if err != nil {
		http.Error(w, "read body: "+err.Error(), http.StatusBadRequest)
		return
	}
	if len(raw) > maxBody {
		http.Error(w, "request body too large", http.StatusBadRequest)
		return
	}
	var in proxy.ScriptCheckRequest
	if err := json.Unmarshal(raw, &in); err != nil {
		http.Error(w, "invalid json: "+err.Error(), http.StatusBadRequest)
		return
	}
	res := a.srv.CheckScript(in)
	writeJSON(w, http.StatusOK, res)
}

type scriptRecentFlowItem struct {
	ID          string `json:"id"`
	Method      string `json:"method"`
	URL         string `json:"url"`
	StatusCode  int    `json:"statusCode"`
	ContentType string `json:"contentType,omitempty"`
	TimeMs      int64  `json:"timeMs"`
}

func (a *Server) handleScriptRecent(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	flows := a.srv.Flows()
	items := make([]scriptRecentFlowItem, 0, scriptRecentFlowLimit)
	for i := len(flows) - 1; i >= 0 && len(items) < scriptRecentFlowLimit; i-- {
		f := flows[i]
		if f == nil {
			continue
		}
		ct := f.RespContentType
		if ct == "" {
			ct = f.ReqContentType
		}
		var tm int64
		if !f.Time.IsZero() {
			tm = f.Time.UnixMilli()
		}
		items = append(items, scriptRecentFlowItem{
			ID:          f.ID,
			Method:      f.Method,
			URL:         f.URL,
			StatusCode:  f.StatusCode,
			ContentType: ct,
			TimeMs:      tm,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

// ---------- 我的模板 ----------

type scriptTemplate struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Code    string `json:"code"`
	Updated string `json:"updated,omitempty"`
}

func (a *Server) scriptTplPath() string {
	dir := filepath.Dir(a.configPath)
	if dir == "" || dir == "." {
		return scriptTplFileName
	}
	return filepath.Join(dir, scriptTplFileName)
}

func (a *Server) handleScriptTpl(w http.ResponseWriter, r *http.Request) {
	path := a.scriptTplPath()
	switch r.Method {
	case http.MethodGet:
		items := []scriptTemplate{}
		if data, err := os.ReadFile(path); err == nil {
			_ = json.Unmarshal(data, &items)
		}
		if items == nil {
			items = []scriptTemplate{}
		}
		writeJSON(w, http.StatusOK, map[string]any{"items": items})
	case http.MethodPut, http.MethodPost:
		var in struct {
			Items []scriptTemplate `json:"items"`
		}
		raw, err := io.ReadAll(io.LimitReader(r.Body, 4<<20))
		if err != nil {
			http.Error(w, "read body: "+err.Error(), http.StatusBadRequest)
			return
		}
		if err := json.Unmarshal(raw, &in); err != nil {
			http.Error(w, "invalid json: "+err.Error(), http.StatusBadRequest)
			return
		}
		if in.Items == nil {
			in.Items = []scriptTemplate{}
		}
		data, _ := json.MarshalIndent(in.Items, "", "  ")
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			http.Error(w, a.tReq(r, i18n.KeyCoreErrMkdirFail, "err", err.Error()), http.StatusInternalServerError)
			return
		}
		if err := os.WriteFile(path, data, 0o644); err != nil {
			http.Error(w, a.tReq(r, i18n.KeyCoreErrScriptWriteFail, "err", err.Error()), http.StatusInternalServerError)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "items": in.Items})
	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

// proxyExtConfigClone 复制一份 ExtConfig，避免改到共享快照（ExtConfig 已返回副本，
// 这里再克隆一次是为了让调用点读起来不会误解成「在原对象上改」）。
func proxyExtConfigClone(c *proxy.ExtConfig) *proxy.ExtConfig {
	if c == nil {
		return &proxy.ExtConfig{}
	}
	cp := *c
	if cp.MirrorFolders != nil {
		cp.MirrorFolders = append([]string(nil), cp.MirrorFolders...)
	}
	if cp.ScriptFolders != nil {
		cp.ScriptFolders = append([]string(nil), cp.ScriptFolders...)
	}
	return &cp
}
