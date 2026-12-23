package uisrv

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"qing/core/internal/ai"
	"qing/core/internal/i18n"
)

const aiMentionFileMaxBytes = 64 * 1024

// aiSkillConfigDir 返回用户级技能目录所在的配置根目录。
func (a *Server) aiSkillConfigDir() string {
	if a.configPath == "" {
		return ""
	}
	return filepath.Dir(a.configPath)
}

// aiEffectiveWorkDirForProject 解析某项目（或全局默认）的实际工作目录。
func (a *Server) aiEffectiveWorkDirForProject(projectID string) string {
	cfg := a.aiStore.Snapshot()
	workDir := a.aiWorkDir(cfg)
	if pid := strings.TrimSpace(projectID); pid != "" {
		if projDir := a.getAIConvStore().projectWorkDir(pid); projDir != "" {
			workDir = projDir
		}
	}
	return workDir
}

// handleAISkills 处理 GET/POST /api/ai/skills。
func (a *Server) handleAISkills(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		projectID := r.URL.Query().Get("projectId")
		workDir := a.aiEffectiveWorkDirForProject(projectID)
		cfg := a.aiStore.Snapshot()
		skills, dirs := ai.ScanSkills(workDir, a.aiSkillConfigDir(), cfg.DisabledSkills)
		writeJSON(w, http.StatusOK, map[string]any{
			"skills":   skills,
			"dirs":     dirs,
			"commands": ai.DefaultSlashCommands(),
		})

	case http.MethodPost:
		var in struct {
			Action    string `json:"action"` // refresh | open_dir
			Scope     string `json:"scope"`  // user | workspace
			ProjectID string `json:"projectId"`
		}
		raw, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
		if len(bytes.TrimSpace(raw)) > 0 {
			if err := json.Unmarshal(raw, &in); err != nil {
				http.Error(w, "invalid json: "+err.Error(), http.StatusBadRequest)
				return
			}
		}
		workDir := a.aiEffectiveWorkDirForProject(in.ProjectID)
		configDir := a.aiSkillConfigDir()

		if strings.TrimSpace(in.Action) == "open_dir" {
			target := ""
			if in.Scope == ai.SkillSourceWorkspace && workDir != "" {
				target = filepath.Join(workDir, ".qing", "skills")
			} else if configDir != "" {
				target = filepath.Join(configDir, "skills")
			}
			if target == "" {
				writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "no skills directory available"})
				return
			}
			if err := os.MkdirAll(target, 0o755); err != nil {
				writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
				return
			}
			hook := currentRevealHook()
			if hook == nil {
				writeJSON(w, http.StatusOK, map[string]any{"ok": false, "reason": a.tReq(r, i18n.KeyCoreDocsOpenFolderUnsupported), "path": target})
				return
			}
			if err := hook(target); err != nil {
				writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error(), "path": target})
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "path": target})
			return
		}

		cfg := a.aiStore.Snapshot()
		skills, dirs := ai.ScanSkills(workDir, configDir, cfg.DisabledSkills)
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":       true,
			"skills":   skills,
			"dirs":     dirs,
			"commands": ai.DefaultSlashCommands(),
		})

	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

// aiMentionItem 是 /api/ai/mentions 的统一候选结构。
type aiMentionItem struct {
	Kind       string `json:"kind"`
	ID         string `json:"id"`
	Batch      string `json:"batch,omitempty"`
	BatchLabel string `json:"batchLabel,omitempty"`
	Label      string `json:"label"`
	Subtitle   string `json:"subtitle,omitempty"`
	Method     string `json:"method,omitempty"`
	StatusCode int    `json:"statusCode,omitempty"`
	Mutating   bool   `json:"mutating,omitempty"`
}

// handleAIMentions 处理 GET /api/ai/mentions?kind=flow|file|tool&q=&projectId=&limit=20。
func (a *Server) handleAIMentions(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	kind := strings.TrimSpace(strings.ToLower(r.URL.Query().Get("kind")))
	query := strings.TrimSpace(strings.ToLower(r.URL.Query().Get("q")))
	projectID := strings.TrimSpace(r.URL.Query().Get("projectId"))
	limit := 20
	if rawLim := strings.TrimSpace(r.URL.Query().Get("limit")); rawLim != "" {
		var n int
		if _, err := fmt.Sscanf(rawLim, "%d", &n); err == nil && n > 0 {
			if n > 50 {
				n = 50
			}
			limit = n
		}
	}

	var items []aiMentionItem
	switch kind {
	case "flow":
		items = a.listMentionFlows(query, limit)
	case "file":
		workDir := a.aiEffectiveWorkDirForProject(projectID)
		items = listMentionFiles(workDir, query, limit)
	case "tool":
		workDir := a.aiEffectiveWorkDirForProject(projectID)
		items = a.listMentionTools(workDir, query, limit)
	default:
		items = append(items, a.listMentionFlows(query, 8)...)
		items = append(items, listMentionFiles(a.aiEffectiveWorkDirForProject(projectID), query, 8)...)
		items = append(items, a.listMentionTools(a.aiEffectiveWorkDirForProject(projectID), query, 8)...)
	}
	if items == nil {
		items = []aiMentionItem{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"kind": kind, "items": items})
}

func (a *Server) listMentionFlows(query string, limit int) []aiMentionItem {
	out := make([]aiMentionItem, 0, limit)
	if a.srv != nil {
		flows := a.srv.Flows()
		// 从最新抓包倒序返回，优先展示刚发生的实时请求。
		for i := len(flows) - 1; i >= 0 && len(out) < limit; i-- {
			f := flows[i]
			if f == nil {
				continue
			}
			hay := strings.ToLower(f.Method + " " + f.URL + " " + f.Host + " " + fmt.Sprintf("%d", f.StatusCode))
			if query != "" && !strings.Contains(hay, query) {
				continue
			}
			out = append(out, aiMentionItem{
				Kind:       "flow",
				ID:         f.ID,
				Label:      f.URL,
				Subtitle:   f.Host,
				Method:     f.Method,
				StatusCode: f.StatusCode,
			})
		}
	}
	if len(out) >= limit || a.hist == nil {
		return out
	}
	batches, err := a.hist.ListLite()
	if err != nil || len(batches) == 0 {
		return out
	}
	// 仅扫描最近若干历史批次的轻量索引，兼顾跨批次检索与响应速度。
	maxBatches := 5
	if len(batches) < maxBatches {
		maxBatches = len(batches)
	}
	for bi := 0; bi < maxBatches && len(out) < limit; bi++ {
		b := batches[bi]
		if b == nil || b.ID == "" {
			continue
		}
		raw, rerr := a.hist.BatchListPageRaw(b.ID, 0, 200, true)
		if rerr != nil || len(raw) == 0 {
			continue
		}
		var page struct {
			Flows []struct {
				ID         string `json:"id"`
				Method     string `json:"method"`
				URL        string `json:"url"`
				Host       string `json:"host"`
				StatusCode int    `json:"statusCode"`
			} `json:"flows"`
		}
		if json.Unmarshal(raw, &page) != nil {
			continue
		}
		bLabel := strings.TrimSpace(b.Name)
		if bLabel == "" && b.StartedAt > 0 {
			bLabel = time.UnixMilli(b.StartedAt).Format("01-02 15:04")
		}
		if bLabel == "" {
			bLabel = b.ID
		}
		for _, f := range page.Flows {
			if len(out) >= limit {
				break
			}
			if f.ID == "" {
				continue
			}
			hay := strings.ToLower(f.Method + " " + f.URL + " " + f.Host + " " + fmt.Sprintf("%d", f.StatusCode))
			if query != "" && !strings.Contains(hay, query) {
				continue
			}
			out = append(out, aiMentionItem{
				Kind:       "flow",
				ID:         f.ID,
				Batch:      b.ID,
				BatchLabel: bLabel,
				Label:      f.URL,
				Subtitle:   f.Host,
				Method:     f.Method,
				StatusCode: f.StatusCode,
			})
		}
	}
	return out
}

func listMentionFiles(workDir, query string, limit int) []aiMentionItem {
	if strings.TrimSpace(workDir) == "" {
		return nil
	}
	var out []aiMentionItem
	_ = filepath.WalkDir(workDir, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if len(out) >= limit {
			return filepath.SkipAll
		}
		base := strings.ToLower(d.Name())
		if d.IsDir() {
			if base == ".git" || base == "node_modules" || base == "vendor" {
				return filepath.SkipDir
			}
			return nil
		}
		if isLikelyBinaryExt(base) {
			return nil
		}
		rel, rerr := filepath.Rel(workDir, path)
		if rerr != nil {
			return nil
		}
		rel = filepath.ToSlash(rel)
		if query != "" && !strings.Contains(strings.ToLower(rel), query) {
			return nil
		}
		out = append(out, aiMentionItem{
			Kind:     "file",
			ID:       rel,
			Label:    d.Name(),
			Subtitle: rel,
		})
		return nil
	})
	return out
}

func isLikelyBinaryExt(lowerName string) bool {
	for _, ext := range []string{
		".exe", ".dll", ".so", ".dylib", ".bin", ".zip", ".tar", ".gz", ".7z",
		".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".pdf", ".woff", ".woff2", ".ttf",
	} {
		if strings.HasSuffix(lowerName, ext) {
			return true
		}
	}
	return false
}

func (a *Server) listMentionTools(workDir, query string, limit int) []aiMentionItem {
	cfg := a.aiStore.Snapshot()
	// 传非 nil 空回调，确保仅聊天可用的 ask_user 也能出现在 @ 工具候选中。
	reg := a.aiRegistry(workDir, ai.Profile{}, "", cfg, func(ai.Event) {})
	names := reg.Names()
	out := make([]aiMentionItem, 0, min(len(names), limit))
	for _, name := range names {
		if len(out) >= limit {
			break
		}
		t, ok := reg.Get(name)
		if !ok {
			continue
		}
		if query != "" && !strings.Contains(strings.ToLower(name+" "+t.Description), query) {
			continue
		}
		out = append(out, aiMentionItem{
			Kind:     "tool",
			ID:       name,
			Label:    name,
			Subtitle: trimMentionDesc(t.Description, 72),
			Mutating: t.Mutating,
		})
	}
	return out
}

func trimMentionDesc(s string, maxRunes int) string {
	s = strings.TrimSpace(strings.ReplaceAll(s, "\n", " "))
	r := []rune(s)
	if len(r) <= maxRunes {
		return s
	}
	return string(r[:maxRunes]) + "…"
}

// aiBuildMentionFilesBlock 读取并拼接 @ 文件引用内容（跳过二进制，单文件上限 64KB）。
func aiBuildMentionFilesBlock(workDir string, files []string) string {
	if strings.TrimSpace(workDir) == "" || len(files) == 0 {
		return ""
	}
	cleanBase, err := filepath.EvalSymlinks(workDir)
	if err != nil {
		cleanBase = filepath.Clean(workDir)
	}
	var b strings.Builder
	for _, rawRel := range files {
		rel := strings.TrimSpace(rawRel)
		if rel == "" || filepath.IsAbs(rel) || strings.HasPrefix(rel, "/") || strings.HasPrefix(rel, `\`) {
			continue
		}
		cleanRel := filepath.Clean(rel)
		if cleanRel == ".." || strings.HasPrefix(cleanRel, ".."+string(filepath.Separator)) {
			continue
		}
		full := filepath.Join(workDir, cleanRel)
		realPath, err := filepath.EvalSymlinks(full)
		if err != nil {
			continue
		}
		if check, rerr := filepath.Rel(cleanBase, realPath); rerr != nil || check == ".." || strings.HasPrefix(check, ".."+string(filepath.Separator)) {
			continue
		}
		f, err := os.Open(realPath)
		if err != nil {
			continue
		}
		data, err := io.ReadAll(io.LimitReader(f, aiMentionFileMaxBytes+1))
		_ = f.Close()
		if err != nil || len(data) == 0 {
			continue
		}
		probe, _ := trimUTF8BytesPrefix(data, 4096)
		if bytes.IndexByte(probe, 0) >= 0 || !utf8.Valid(probe) {
			fmt.Fprintf(&b, "\n【引用文件 %s】（已跳过二进制文件）\n", filepath.ToSlash(cleanRel))
			continue
		}
		trimmed, truncated := trimUTF8BytesPrefix(data, aiMentionFileMaxBytes)
		fmt.Fprintf(&b, "\n【引用文件 %s】\n```\n%s\n```", filepath.ToSlash(cleanRel), string(trimmed))
		if truncated {
			fmt.Fprintf(&b, "\n[已截断：单文件注入上限 64KB]")
		}
		b.WriteByte('\n')
	}
	return b.String()
}

// aiBuildSkillsBlock 注入本轮选中的 / 技能全文。
func (a *Server) aiBuildSkillsBlock(workDir string, disabled []string, skillIDs []string) string {
	if len(skillIDs) == 0 {
		return ""
	}
	configDir := a.aiSkillConfigDir()
	var b strings.Builder
	for _, id := range skillIDs {
		info, content, err := ai.ReadSkillContent(workDir, configDir, disabled, id, "")
		if err != nil {
			continue
		}
		fmt.Fprintf(&b, "\n【本轮激活技能：%s（%s）】\n%s\n", info.Name, info.ID, strings.TrimSpace(content))
	}
	return b.String()
}

// aiToolAskUser 发起非阻塞持久化交互式提问卡片（最多 5 题）。
func (a *Server) aiToolAskUser(emit func(ai.Event)) ai.Tool {
	return ai.Tool{
		Name:        "ask_user",
		Description: "向用户发起 1–5 题结构化交互式提问卡片（单选/多选/自由输入，支持推荐项）。调用后本轮将立刻挂起并等待用户提交，不会超时。",
		Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"title": map[string]any{"type": "string", "description": "提问卡片标题（可选）"},
				"questions": map[string]any{
					"type":        "array",
					"description": "1–5 道问题列表",
					"items": map[string]any{
						"type": "object",
						"properties": map[string]any{
							"id":          map[string]any{"type": "string"},
							"title":       map[string]any{"type": "string"},
							"subtitle":    map[string]any{"type": "string"},
							"type":        map[string]any{"type": "string", "enum": []string{"single", "multiple", "text"}},
							"allowCustom": map[string]any{"type": "boolean"},
							"placeholder": map[string]any{"type": "string"},
							"options": map[string]any{
								"type": "array",
								"items": map[string]any{
									"type": "object",
									"properties": map[string]any{
										"value":       map[string]any{"type": "string"},
										"label":       map[string]any{"type": "string"},
										"description": map[string]any{"type": "string"},
										"recommended": map[string]any{"type": "boolean"},
									},
									"required": []string{"label"},
								},
							},
						},
						"required": []string{"title"},
					},
				},
			},
			"required": []string{"questions"},
		},
		Mutating: false,
		Run: func(ctx context.Context, args json.RawMessage) (string, error) {
			var in struct {
				Title     string            `json:"title"`
				Questions []ai.QuestionItem `json:"questions"`
			}
			if err := json.Unmarshal(args, &in); err != nil {
				return "", err
			}
			q := &ai.PendingQuestion{
				ID:        aiNewShortID("ask"),
				Title:     strings.TrimSpace(in.Title),
				Questions: in.Questions,
				CreatedAt: time.Now().Format(time.RFC3339),
				Status:    "pending",
			}
			if err := ai.ValidateQuestion(q); err != nil {
				return "", err
			}
			if emit != nil {
				emit(ai.Event{Type: ai.EvQuestion, Question: q})
			}
			return "已向用户展示交互式提问卡片，等待用户提交后再继续执行。", ai.ErrSuspendTurn
		},
	}
}

// handleAIConvPlan 处理 PATCH /api/ai/conversations/{id}/plan，供用户手动勾选/切五态并置 dirty。
func (a *Server) handleAIConvPlan(w http.ResponseWriter, r *http.Request, id string) {
	if r.Method != http.MethodPatch && r.Method != http.MethodPut {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var in struct {
		PlanStatus []string `json:"planStatus"`
		Index      *int     `json:"index"`
		Status     string   `json:"status"`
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
	plan, found, err := a.getAIConvStore().updateConvPlan(id, in.PlanStatus, in.Index, in.Status)
	if !found {
		http.Error(w, a.tReq(r, i18n.KeyCoreErrRecordNotFound), http.StatusNotFound)
		return
	}
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "plan": plan})
}
