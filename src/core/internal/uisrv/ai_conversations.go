package uisrv

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"qing/core/internal/ai"
	"qing/core/internal/i18n"
)

const (
	aiConvDirName          = "ai-conversations"
	aiConvProjectsFile     = "projects.json"
	aiConvIndexFile        = "index.json"
	aiConvSubDir           = "convs"
	aiConvLegacyMarkerFile = ".legacy_migrated"
	aiConvKindChat         = "chat"
	aiConvKindTask         = "task"
)

// aiProject 表示绑定到本地工作目录的对话分组项目。
type aiProject struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Path      string `json:"path"`
	Collapsed bool   `json:"collapsed,omitempty"`
	Order     int    `json:"order,omitempty"`
	CreatedAt string `json:"createdAt"`
}

// aiConvMeta 是对话侧栏所需的轻量索引记录。
type aiConvMeta struct {
	ID              string `json:"id"`
	ProjectID       string `json:"projectId,omitempty"`
	Kind            string `json:"kind"`
	TaskID          string `json:"taskId,omitempty"`
	Title           string `json:"title"`
	Pinned          bool   `json:"pinned,omitempty"`
	CreatedAt       string `json:"createdAt"`
	UpdatedAt       string `json:"updatedAt"`
	ProfileID       string `json:"profileId,omitempty"`
	Model           string `json:"model,omitempty"`
	ReasoningEffort string `json:"reasoningEffort,omitempty"`
	Permission      string `json:"permission,omitempty"`
	FlowCount       int    `json:"flowCount,omitempty"`
	TurnCount       int    `json:"turnCount,omitempty"`
	LastPreview     string `json:"lastPreview,omitempty"`
	PendingQuestion bool   `json:"pendingQuestion,omitempty"`
}

// aiPlanState 持久化对话最新的工作清单状态。
type aiPlanState struct {
	Steps      []string `json:"steps"`
	PlanStatus []string `json:"planStatus"`
	Dirty      bool     `json:"dirty,omitempty"`
	UpdatedAt  string   `json:"updatedAt,omitempty"`
}

// aiFlowSnap 保存对话关联抓包会话的轻量展示快照，用于重启后回显。
type aiFlowSnap struct {
	ID         string `json:"id"`
	Batch      string `json:"batch,omitempty"`
	Method     string `json:"method,omitempty"`
	StatusCode int    `json:"statusCode,omitempty"`
	URL        string `json:"url,omitempty"`
	Live       bool   `json:"live,omitempty"`
}

// aiTurnBlock 记录单轮对话中按产生顺序排列的界面回放块。
type aiTurnBlock struct {
	Type       string              `json:"type"`
	Content    string              `json:"content,omitempty"`
	DurationMs int64               `json:"durationMs,omitempty"`
	Tool       string              `json:"tool,omitempty"`
	Args       string              `json:"args,omitempty"`
	Result     string              `json:"result,omitempty"`
	Failed     bool                `json:"failed,omitempty"`
	Meta       *ai.ToolMeta        `json:"meta,omitempty"`
	Steps      []string            `json:"steps,omitempty"`
	PlanStatus []string            `json:"planStatus,omitempty"`
	RequestID  string              `json:"requestId,omitempty"`
	Scope      string              `json:"scope,omitempty"`
	Preview    string              `json:"preview,omitempty"`
	Decision   string              `json:"decision,omitempty"`
	Question   *ai.PendingQuestion `json:"question,omitempty"`
}

// aiConvTurn 是单轮问答的完整界面回放数据。
type aiConvTurn struct {
	ID        string        `json:"id"`
	TS        string        `json:"ts"`
	Question  string        `json:"question"`
	Images    []string      `json:"images,omitempty"`
	ImageDate string        `json:"imageDate,omitempty"`
	Blocks    []aiTurnBlock `json:"blocks,omitempty"`
	Usage     *ai.Usage     `json:"usage,omitempty"`
	Error     string        `json:"error,omitempty"`
	Model     string        `json:"model,omitempty"`
	ProfileID string        `json:"profileId,omitempty"`
}

// aiConvRecord 是单条对话的完整持久化档案（上下文 + 界面回放）。
type aiConvRecord struct {
	Meta            aiConvMeta          `json:"meta"`
	FlowSnaps       []aiFlowSnap        `json:"flowSnaps,omitempty"`
	LastCtxKey      string              `json:"lastCtxKey,omitempty"`
	Messages        []ai.Message        `json:"messages,omitempty"`
	Turns           []aiConvTurn        `json:"turns,omitempty"`
	Plan            *aiPlanState        `json:"plan,omitempty"`
	PendingQuestion *ai.PendingQuestion `json:"pendingQuestion,omitempty"`
}

// aiTurnRecorder 在一轮 Agent 执行期间按事件顺序采集可回放的 UI 块。
type aiTurnRecorder struct {
	mu           sync.Mutex
	blocks       []aiTurnBlock
	usage        *ai.Usage
	lastError    string
	curTextIdx   int
	curRsnIdx    int
	curRsnStart  time.Time
	curPlanIdx   int
	openToolIdxs []int
}

func newAITurnRecorder() *aiTurnRecorder {
	return &aiTurnRecorder{
		curTextIdx: -1,
		curRsnIdx:  -1,
		curPlanIdx: -1,
	}
}

func (r *aiTurnRecorder) closeReasoningLocked(now time.Time) {
	if r.curRsnIdx < 0 || r.curRsnIdx >= len(r.blocks) {
		r.curRsnIdx = -1
		return
	}
	if !r.curRsnStart.IsZero() && r.blocks[r.curRsnIdx].DurationMs == 0 {
		ms := now.Sub(r.curRsnStart).Milliseconds()
		if ms < 0 {
			ms = 0
		}
		r.blocks[r.curRsnIdx].DurationMs = ms
	}
	r.curRsnIdx = -1
	r.curRsnStart = time.Time{}
}

func (r *aiTurnRecorder) observe(ev ai.Event) {
	now := time.Now()
	r.mu.Lock()
	defer r.mu.Unlock()

	switch ev.Type {
	case ai.EvReasoning:
		if ev.Content == "" {
			return
		}
		r.curTextIdx = -1
		if r.curRsnIdx < 0 {
			r.blocks = append(r.blocks, aiTurnBlock{Type: "reasoning", Content: ev.Content})
			r.curRsnIdx = len(r.blocks) - 1
			r.curRsnStart = now
		} else {
			r.blocks[r.curRsnIdx].Content += ev.Content
		}

	case ai.EvDelta:
		if ev.Content == "" {
			return
		}
		r.closeReasoningLocked(now)
		if r.curTextIdx < 0 {
			r.blocks = append(r.blocks, aiTurnBlock{Type: "text", Content: ev.Content})
			r.curTextIdx = len(r.blocks) - 1
		} else {
			r.blocks[r.curTextIdx].Content += ev.Content
		}

	case ai.EvToolStart:
		r.closeReasoningLocked(now)
		r.curTextIdx = -1
		r.blocks = append(r.blocks, aiTurnBlock{
			Type: "tool",
			Tool: ev.Tool,
			Args: ev.Args,
		})
		r.openToolIdxs = append(r.openToolIdxs, len(r.blocks)-1)

	case ai.EvToolEnd:
		r.closeReasoningLocked(now)
		r.curTextIdx = -1
		idx := -1
		if len(r.openToolIdxs) > 0 {
			idx = r.openToolIdxs[len(r.openToolIdxs)-1]
			r.openToolIdxs = r.openToolIdxs[:len(r.openToolIdxs)-1]
		}
		if idx >= 0 && idx < len(r.blocks) {
			r.blocks[idx].Result = ev.Result
			r.blocks[idx].DurationMs = ev.DurationMs
			r.blocks[idx].Failed = ev.Failed
			r.blocks[idx].Meta = ev.Meta
		} else {
			r.blocks = append(r.blocks, aiTurnBlock{
				Type:       "tool",
				Tool:       ev.Tool,
				Args:       ev.Args,
				Result:     ev.Result,
				DurationMs: ev.DurationMs,
				Failed:     ev.Failed,
				Meta:       ev.Meta,
			})
		}

	case ai.EvPlan:
		r.closeReasoningLocked(now)
		r.curTextIdx = -1
		steps := append([]string(nil), ev.Steps...)
		st := append([]string(nil), ev.PlanStatus...)
		if r.curPlanIdx >= 0 && r.curPlanIdx < len(r.blocks) {
			r.blocks[r.curPlanIdx].Steps = steps
			r.blocks[r.curPlanIdx].PlanStatus = st
		} else {
			r.blocks = append(r.blocks, aiTurnBlock{
				Type:       "plan",
				Steps:      steps,
				PlanStatus: st,
			})
			r.curPlanIdx = len(r.blocks) - 1
		}

	case ai.EvQuestion:
		if ev.Question == nil {
			return
		}
		r.closeReasoningLocked(now)
		r.curTextIdx = -1
		cp := *ev.Question
		cp.Questions = append([]ai.QuestionItem(nil), ev.Question.Questions...)
		r.blocks = append(r.blocks, aiTurnBlock{
			Type:     "question",
			Question: &cp,
		})

	case ai.EvApproval:
		r.closeReasoningLocked(now)
		r.curTextIdx = -1
		r.blocks = append(r.blocks, aiTurnBlock{
			Type:      "approval",
			RequestID: ev.RequestID,
			Tool:      ev.Tool,
			Scope:     ev.Scope,
			Preview:   ev.Preview,
		})

	case ai.EvApprovalExpired:
		for i := len(r.blocks) - 1; i >= 0; i-- {
			if r.blocks[i].Type == "approval" && r.blocks[i].RequestID == ev.RequestID && r.blocks[i].Decision == "" {
				r.blocks[i].Decision = "expired"
				break
			}
		}

	case ai.EvCompact:
		if strings.TrimSpace(ev.Message) != "" {
			r.blocks = append(r.blocks, aiTurnBlock{Type: "system", Content: ev.Message})
		}

	case ai.EvUsage:
		if ev.Usage != nil {
			u := *ev.Usage
			r.usage = &u
		}

	case ai.EvError:
		r.closeReasoningLocked(now)
		if strings.TrimSpace(ev.Error) != "" {
			r.lastError = ev.Error
		}

	case ai.EvDone, "end":
		r.closeReasoningLocked(now)
	}
}

func (r *aiTurnRecorder) resolveApproval(requestID, decision string) {
	if r == nil || requestID == "" {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	for i := len(r.blocks) - 1; i >= 0; i-- {
		if r.blocks[i].Type == "approval" && r.blocks[i].RequestID == requestID {
			r.blocks[i].Decision = decision
			break
		}
	}
}

func (r *aiTurnRecorder) snapshot() ([]aiTurnBlock, *ai.Usage, string) {
	if r == nil {
		return nil, nil, ""
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.closeReasoningLocked(time.Now())
	blocks := make([]aiTurnBlock, len(r.blocks))
	copy(blocks, r.blocks)
	// 收尾时将尚未决议的审批块标记为已过期，避免回放时出现假死按钮。
	for i := range blocks {
		if blocks[i].Type == "approval" && blocks[i].Decision == "" {
			blocks[i].Decision = "expired"
		}
	}
	var usage *ai.Usage
	if r.usage != nil {
		u := *r.usage
		usage = &u
	}
	return blocks, usage, r.lastError
}

func (r *aiTurnRecorder) latestPlan() *aiPlanState {
	if r == nil {
		return nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.curPlanIdx < 0 || r.curPlanIdx >= len(r.blocks) {
		return nil
	}
	b := r.blocks[r.curPlanIdx]
	if b.Type != "plan" || len(b.Steps) == 0 {
		return nil
	}
	return &aiPlanState{
		Steps:      append([]string(nil), b.Steps...),
		PlanStatus: append([]string(nil), b.PlanStatus...),
		Dirty:      false,
		UpdatedAt:  time.Now().Format(time.RFC3339),
	}
}

func (r *aiTurnRecorder) pendingQuestion() *ai.PendingQuestion {
	if r == nil {
		return nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	for i := len(r.blocks) - 1; i >= 0; i-- {
		if r.blocks[i].Type == "question" && r.blocks[i].Question != nil {
			cp := *r.blocks[i].Question
			cp.Questions = append([]ai.QuestionItem(nil), r.blocks[i].Question.Questions...)
			return &cp
		}
	}
	return nil
}

// aiConvStore 管理 AI 项目目录与多对话持久化存储，并兼容未开启落盘时的当次内存切换。
type aiConvStore struct {
	mu           sync.Mutex
	baseDir      string
	legacyDir    string
	loaded       bool
	projects     []aiProject
	index        map[string]aiConvMeta
	memOnlyConvs map[string]*aiConvRecord
	persistedIDs map[string]bool
}

func newAIConvStore(configDir string) *aiConvStore {
	base := ""
	legacy := ""
	if strings.TrimSpace(configDir) != "" {
		base = filepath.Join(configDir, aiConvDirName)
		legacy = filepath.Join(configDir, aiHistoryDirName)
	}
	return &aiConvStore{
		baseDir:      base,
		legacyDir:    legacy,
		index:        map[string]aiConvMeta{},
		memOnlyConvs: map[string]*aiConvRecord{},
		persistedIDs: map[string]bool{},
	}
}

func (a *Server) getAIConvStore() *aiConvStore {
	a.aiMu.Lock()
	defer a.aiMu.Unlock()
	if a.aiConvStore == nil {
		dir := ""
		if a.configPath != "" {
			dir = filepath.Dir(a.configPath)
		}
		a.aiConvStore = newAIConvStore(dir)
	}
	return a.aiConvStore
}

func aiNewShortID(prefix string) string {
	var b [6]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("%s-%x", prefix, time.Now().UnixNano())
	}
	return prefix + "-" + hex.EncodeToString(b[:])
}

// aiConvFileName 把任意对话 ID 映射为跨平台合法文件名（避免 Windows 非法字符如 ':'）。
func aiConvFileName(id string) string {
	safe := true
	if id == "" || len(id) > 64 {
		safe = false
	} else {
		for i := 0; i < len(id); i++ {
			c := id[i]
			if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_') {
				safe = false
				break
			}
		}
	}
	if safe {
		return id + ".json"
	}
	var b strings.Builder
	for i := 0; i < len(id) && b.Len() < 32; i++ {
		c := id[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' {
			b.WriteByte(c)
		} else {
			b.WriteByte('_')
		}
	}
	sum := sha256.Sum256([]byte(id))
	prefix := b.String()
	if prefix == "" {
		prefix = "conv"
	}
	return prefix + "_" + hex.EncodeToString(sum[:6]) + ".json"
}

func aiTrimTitle(raw string, maxRunes int) string {
	if maxRunes <= 0 {
		maxRunes = 40
	}
	s := strings.Join(strings.Fields(strings.TrimSpace(raw)), " ")
	if s == "" {
		return ""
	}
	if utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	runes := []rune(s)
	return string(runes[:maxRunes]) + "…"
}

func aiNormalizePathKey(p string) string {
	clean := filepath.Clean(strings.TrimSpace(p))
	if os.PathSeparator == '\\' {
		return strings.ToLower(clean)
	}
	return clean
}

func (s *aiConvStore) projectsPath() string {
	if s.baseDir == "" {
		return ""
	}
	return filepath.Join(s.baseDir, aiConvProjectsFile)
}

func (s *aiConvStore) indexPath() string {
	if s.baseDir == "" {
		return ""
	}
	return filepath.Join(s.baseDir, aiConvIndexFile)
}

func (s *aiConvStore) convPath(id string) string {
	if s.baseDir == "" {
		return ""
	}
	return filepath.Join(s.baseDir, aiConvSubDir, aiConvFileName(id))
}

// Reload 在外部导入覆盖 AI 对话目录后重置加载态，下次访问重新从磁盘读取。
func (s *aiConvStore) Reload() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.loaded = false
	s.projects = nil
	s.index = map[string]aiConvMeta{}
	s.persistedIDs = map[string]bool{}
	s.ensureLoadedLocked()
}

// Count 返回内存中的 AI 对话条数（O(1)）。
func (s *aiConvStore) Count() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureLoadedLocked()
	return len(s.index)
}

func (s *aiConvStore) ensureLoadedLocked() {
	if s.loaded {
		return
	}
	s.loaded = true
	if s.baseDir == "" {
		return
	}
	if raw, err := os.ReadFile(s.projectsPath()); err == nil {
		var list []aiProject
		if json.Unmarshal(raw, &list) == nil {
			s.projects = list
		}
	}
	if raw, err := os.ReadFile(s.indexPath()); err == nil {
		var list []aiConvMeta
		if json.Unmarshal(raw, &list) == nil {
			for _, m := range list {
				if m.ID == "" {
					continue
				}
				if m.Kind == "" {
					m.Kind = aiConvKindChat
				}
				s.index[m.ID] = m
				s.persistedIDs[m.ID] = true
			}
		}
	}
	s.migrateLegacyHistoryLocked()
}

// migrateLegacyHistoryLocked 幂等迁移旧版按天 JSONL 历史到按对话档案，原文件保留不删。
func (s *aiConvStore) migrateLegacyHistoryLocked() {
	if s.baseDir == "" || s.legacyDir == "" {
		return
	}
	marker := filepath.Join(s.baseDir, aiConvLegacyMarkerFile)
	if _, err := os.Stat(marker); err == nil {
		return
	}
	entries, err := os.ReadDir(s.legacyDir)
	if err != nil {
		return
	}
	days := make([]string, 0, len(entries))
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".jsonl") {
			continue
		}
		days = append(days, strings.TrimSuffix(e.Name(), ".jsonl"))
	}
	sort.Strings(days)
	if len(days) == 0 {
		return
	}

	type legacyItem struct {
		day string
		rec aiHistoryRecord
	}
	grouped := map[string][]legacyItem{}
	order := []string{}
	for _, day := range days {
		p := filepath.Join(s.legacyDir, day+".jsonl")
		raw, rErr := os.ReadFile(p)
		if rErr != nil {
			continue
		}
		for idx, ln := range strings.Split(string(raw), "\n") {
			line := strings.TrimSpace(ln)
			if line == "" {
				continue
			}
			var rec aiHistoryRecord
			if json.Unmarshal([]byte(line), &rec) != nil {
				continue
			}
			cid := strings.TrimSpace(rec.ConversationID)
			if cid == "" {
				cid = fmt.Sprintf("legacy-%s-%d", day, idx)
			}
			if _, ok := grouped[cid]; !ok {
				order = append(order, cid)
			}
			grouped[cid] = append(grouped[cid], legacyItem{day: day, rec: rec})
		}
	}

	changed := false
	for _, cid := range order {
		if _, exists := s.index[cid]; exists {
			continue
		}
		items := grouped[cid]
		if len(items) == 0 {
			continue
		}
		isTask := strings.HasPrefix(cid, "task:")
		kind := aiConvKindChat
		taskID := ""
		title := ""
		if isTask {
			kind = aiConvKindTask
			taskID = strings.TrimPrefix(cid, "task:")
			title = extractLegacyTaskName(items[0].rec.Question, taskID)
		} else {
			for _, it := range items {
				if t := aiTrimTitle(it.rec.Question, 40); t != "" {
					title = t
					break
				}
			}
			if title == "" {
				title = cid
			}
		}

		turns := make([]aiConvTurn, 0, len(items))
		msgs := []ai.Message{{Role: ai.RoleSystem, Content: ""}}
		seenFlows := map[string]bool{}
		flowSnaps := []aiFlowSnap{}
		firstTS := items[0].rec.TS
		lastTS := items[len(items)-1].rec.TS
		lastPreview := ""

		for i, it := range items {
			turnID := it.rec.ID
			if turnID == "" {
				turnID = fmt.Sprintf("t-%d", i+1)
			}
			blocks := []aiTurnBlock{}
			if strings.TrimSpace(it.rec.Answer) != "" {
				blocks = append(blocks, aiTurnBlock{Type: "text", Content: it.rec.Answer})
			}
			turns = append(turns, aiConvTurn{
				ID:        turnID,
				TS:        it.rec.TS,
				Question:  it.rec.Question,
				Images:    append([]string(nil), it.rec.Images...),
				ImageDate: it.day,
				Blocks:    blocks,
				Usage:     it.rec.Usage,
			})
			if strings.TrimSpace(it.rec.Question) != "" {
				msgs = append(msgs, ai.Message{Role: ai.RoleUser, Content: it.rec.Question})
			}
			if strings.TrimSpace(it.rec.Answer) != "" {
				msgs = append(msgs, ai.Message{Role: ai.RoleAssistant, Content: it.rec.Answer})
				lastPreview = aiTrimTitle(it.rec.Answer, 60)
			}
			for _, fid := range it.rec.FlowIDs {
				if fid == "" || seenFlows[fid] {
					continue
				}
				seenFlows[fid] = true
				flowSnaps = append(flowSnaps, aiFlowSnap{ID: fid})
			}
		}

		if firstTS == "" {
			firstTS = time.Now().Format(time.RFC3339)
		}
		if lastTS == "" {
			lastTS = firstTS
		}
		meta := aiConvMeta{
			ID:          cid,
			Kind:        kind,
			TaskID:      taskID,
			Title:       title,
			CreatedAt:   firstTS,
			UpdatedAt:   lastTS,
			FlowCount:   len(flowSnaps),
			TurnCount:   len(turns),
			LastPreview: lastPreview,
		}
		rec := &aiConvRecord{
			Meta:      meta,
			FlowSnaps: flowSnaps,
			Messages:  msgs,
			Turns:     turns,
		}
		if err := s.writeConvFileLocked(rec); err == nil {
			s.index[cid] = meta
			s.persistedIDs[cid] = true
			changed = true
		}
	}
	if changed {
		_ = s.saveIndexLocked()
	}
	if err := os.MkdirAll(s.baseDir, 0o755); err == nil {
		_ = atomicWriteFile(marker, []byte(time.Now().Format(time.RFC3339)+"\n"), 0o644)
	}
}

func extractLegacyTaskName(q, fallback string) string {
	s := strings.TrimSpace(q)
	if !strings.HasPrefix(s, "[") {
		return fallback
	}
	end := strings.Index(s, "]")
	if end <= 1 {
		return fallback
	}
	inner := strings.TrimSpace(s[1:end])
	if sp := strings.IndexByte(inner, ' '); sp > 0 {
		rest := strings.TrimSpace(inner[sp+1:])
		if i := strings.IndexAny(rest, "\uff5c|"); i > 0 {
			if name := strings.TrimSpace(rest[:i]); name != "" {
				return name
			}
		}
		if rest != "" {
			return rest
		}
	}
	return fallback
}

func (s *aiConvStore) saveProjectsLocked() error {
	p := s.projectsPath()
	if p == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	list := s.projects
	if list == nil {
		list = []aiProject{}
	}
	data, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return err
	}
	return atomicWriteFile(p, append(data, '\n'), 0o644)
}

func (s *aiConvStore) saveIndexLocked() error {
	p := s.indexPath()
	if p == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	list := make([]aiConvMeta, 0, len(s.persistedIDs))
	for id := range s.persistedIDs {
		if m, ok := s.index[id]; ok {
			list = append(list, m)
		}
	}
	sortAIConvMetas(list)
	data, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return err
	}
	return atomicWriteFile(p, append(data, '\n'), 0o644)
}

func (s *aiConvStore) writeConvFileLocked(rec *aiConvRecord) error {
	p := s.convPath(rec.Meta.ID)
	if p == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	data, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	return atomicWriteFile(p, data, 0o644)
}

func (s *aiConvStore) readConvLocked(id string) (*aiConvRecord, bool) {
	if mem, ok := s.memOnlyConvs[id]; ok {
		return cloneAIConvRecord(mem), true
	}
	p := s.convPath(id)
	if p == "" {
		return nil, false
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		return nil, false
	}
	var rec aiConvRecord
	if json.Unmarshal(raw, &rec) != nil {
		return nil, false
	}
	if m, ok := s.index[id]; ok {
		rec.Meta = m
	}
	return &rec, true
}

func cloneAIConvRecord(in *aiConvRecord) *aiConvRecord {
	if in == nil {
		return nil
	}
	data, err := json.Marshal(in)
	if err != nil {
		cp := *in
		return &cp
	}
	var out aiConvRecord
	if json.Unmarshal(data, &out) != nil {
		cp := *in
		return &cp
	}
	return &out
}

func sortAIConvMetas(list []aiConvMeta) {
	sort.Slice(list, func(i, j int) bool {
		if list[i].Pinned != list[j].Pinned {
			return list[i].Pinned
		}
		if list[i].UpdatedAt != list[j].UpdatedAt {
			return list[i].UpdatedAt > list[j].UpdatedAt
		}
		return list[i].ID > list[j].ID
	})
}

func (s *aiConvStore) listProjects() []aiProject {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureLoadedLocked()
	out := make([]aiProject, len(s.projects))
	copy(out, s.projects)
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Order != out[j].Order {
			return out[i].Order < out[j].Order
		}
		return out[i].CreatedAt < out[j].CreatedAt
	})
	return out
}

func (s *aiConvStore) projectWorkDir(projectID string) string {
	id := strings.TrimSpace(projectID)
	if id == "" {
		return ""
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureLoadedLocked()
	for _, p := range s.projects {
		if p.ID == id {
			return strings.TrimSpace(p.Path)
		}
	}
	return ""
}

func (s *aiConvStore) addProject(locale, name, dirPath string) (aiProject, bool, error) {
	cleanPath := filepath.Clean(strings.TrimSpace(dirPath))
	if cleanPath == "" || cleanPath == "." {
		return aiProject{}, false, fmt.Errorf("%s", i18n.T(locale, i18n.KeyCoreErrAiProjectPathEmpty))
	}
	st, err := os.Stat(cleanPath)
	if err != nil {
		return aiProject{}, false, fmt.Errorf("%s", i18n.T(locale, i18n.KeyCoreErrAiProjectDirInaccessible, "err", err.Error()))
	}
	if !st.IsDir() {
		return aiProject{}, false, fmt.Errorf("%s", i18n.T(locale, i18n.KeyCoreErrAiProjectNotDir))
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureLoadedLocked()

	normKey := aiNormalizePathKey(cleanPath)
	for _, p := range s.projects {
		if aiNormalizePathKey(p.Path) == normKey {
			return p, true, nil
		}
	}
	n := strings.TrimSpace(name)
	if n == "" {
		n = filepath.Base(cleanPath)
		if n == "" || n == "." || n == string(os.PathSeparator) {
			n = cleanPath
		}
	}
	proj := aiProject{
		ID:        aiNewShortID("proj"),
		Name:      n,
		Path:      cleanPath,
		Order:     len(s.projects),
		CreatedAt: time.Now().Format(time.RFC3339),
	}
	s.projects = append(s.projects, proj)
	if err := s.saveProjectsLocked(); err != nil {
		return aiProject{}, false, err
	}
	return proj, false, nil
}

type aiProjectPatch struct {
	Name      *string `json:"name"`
	Collapsed *bool   `json:"collapsed"`
	Order     *int    `json:"order"`
}

func (s *aiConvStore) updateProject(locale, id string, patch aiProjectPatch) (aiProject, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureLoadedLocked()
	idx := -1
	for i := range s.projects {
		if s.projects[i].ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		return aiProject{}, false, nil
	}
	if patch.Name != nil {
		n := strings.TrimSpace(*patch.Name)
		if n == "" {
			return aiProject{}, true, fmt.Errorf("%s", i18n.T(locale, i18n.KeyCoreErrAiProjectNameEmpty))
		}
		s.projects[idx].Name = n
	}
	if patch.Collapsed != nil {
		s.projects[idx].Collapsed = *patch.Collapsed
	}
	if patch.Order != nil {
		s.projects[idx].Order = *patch.Order
	}
	if err := s.saveProjectsLocked(); err != nil {
		return aiProject{}, true, err
	}
	return s.projects[idx], true, nil
}

func (s *aiConvStore) deleteProject(id string, deleteConvs bool) ([]string, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureLoadedLocked()
	idx := -1
	for i := range s.projects {
		if s.projects[i].ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		return nil, false, nil
	}
	s.projects = append(s.projects[:idx], s.projects[idx+1:]...)
	if err := s.saveProjectsLocked(); err != nil {
		return nil, true, err
	}

	removedConvIDs := []string{}
	indexDirty := false
	for cid, meta := range s.index {
		if meta.ProjectID != id {
			continue
		}
		if deleteConvs {
			delete(s.index, cid)
			delete(s.memOnlyConvs, cid)
			if s.persistedIDs[cid] {
				delete(s.persistedIDs, cid)
				_ = os.Remove(s.convPath(cid))
				indexDirty = true
			}
			removedConvIDs = append(removedConvIDs, cid)
		} else {
			meta.ProjectID = ""
			s.index[cid] = meta
			if mem, ok := s.memOnlyConvs[cid]; ok {
				mem.Meta.ProjectID = ""
			}
			if s.persistedIDs[cid] {
				if rec, ok := s.readConvLocked(cid); ok {
					rec.Meta.ProjectID = ""
					_ = s.writeConvFileLocked(rec)
				}
				indexDirty = true
			}
		}
	}
	if indexDirty {
		_ = s.saveIndexLocked()
	}
	return removedConvIDs, true, nil
}

func (s *aiConvStore) listMetas() []aiConvMeta {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureLoadedLocked()
	out := make([]aiConvMeta, 0, len(s.index))
	for _, m := range s.index {
		out = append(out, m)
	}
	sortAIConvMetas(out)
	return out
}

func (s *aiConvStore) getConv(id string) (*aiConvRecord, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureLoadedLocked()
	return s.readConvLocked(id)
}

func (s *aiConvStore) getMeta(id string) (aiConvMeta, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureLoadedLocked()
	m, ok := s.index[id]
	return m, ok
}

type aiRecordTurnInput struct {
	ConversationID  string
	ProjectID       string
	Kind            string
	TaskID          string
	TitleFallback   string
	ProfileID       string
	Model           string
	ReasoningEffort string
	Permission      string
	FlowSnaps       []aiFlowSnap
	LastCtxKey      string
	Messages        []ai.Message
	Turn            aiConvTurn
	Plan            *aiPlanState
	ClearPlanDirty  bool
	PendingQuestion *ai.PendingQuestion
	ClearPending    bool
	Persist         bool
}

func (s *aiConvStore) recordTurn(in aiRecordTurnInput) aiConvMeta {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureLoadedLocked()

	now := time.Now().Format(time.RFC3339)
	if in.Turn.TS == "" {
		in.Turn.TS = now
	}
	if in.Turn.ID == "" {
		in.Turn.ID = aiNewShortID("turn")
	}

	rec, exists := s.readConvLocked(in.ConversationID)
	if !exists || rec == nil {
		kind := in.Kind
		if kind == "" {
			kind = aiConvKindChat
		}
		title := strings.TrimSpace(in.TitleFallback)
		if title == "" {
			title = aiTrimTitle(in.Turn.Question, 40)
		}
		if title == "" {
			title = in.ConversationID
		}
		rec = &aiConvRecord{
			Meta: aiConvMeta{
				ID:        in.ConversationID,
				ProjectID: in.ProjectID,
				Kind:      kind,
				TaskID:    in.TaskID,
				Title:     title,
				CreatedAt: now,
				UpdatedAt: now,
			},
		}
	} else {
		if rec.Meta.Title == "" {
			if t := strings.TrimSpace(in.TitleFallback); t != "" {
				rec.Meta.Title = t
			} else if t := aiTrimTitle(in.Turn.Question, 40); t != "" {
				rec.Meta.Title = t
			}
		}
		if in.Kind != "" && rec.Meta.Kind == "" {
			rec.Meta.Kind = in.Kind
		}
		if in.TaskID != "" && rec.Meta.TaskID == "" {
			rec.Meta.TaskID = in.TaskID
		}
	}

	// 新建对话或显式绑定项目时记录；已有对话不覆盖用户后续手动移动的结果。
	if !exists && in.ProjectID != "" {
		rec.Meta.ProjectID = in.ProjectID
	}
	if in.ProfileID != "" {
		rec.Meta.ProfileID = in.ProfileID
	}
	if in.Model != "" {
		rec.Meta.Model = in.Model
	}
	rec.Meta.ReasoningEffort = in.ReasoningEffort
	if in.Permission != "" {
		rec.Meta.Permission = in.Permission
	}
	if in.FlowSnaps != nil {
		snaps := make([]aiFlowSnap, len(in.FlowSnaps))
		for i, f := range in.FlowSnaps {
			f.Live = false
			snaps[i] = f
		}
		rec.FlowSnaps = snaps
	}
	if in.LastCtxKey != "" {
		rec.LastCtxKey = in.LastCtxKey
	}
	if len(in.Messages) > 0 {
		rec.Messages = in.Messages
	}
	if in.Plan != nil {
		rec.Plan = &aiPlanState{
			Steps:      append([]string(nil), in.Plan.Steps...),
			PlanStatus: append([]string(nil), in.Plan.PlanStatus...),
			Dirty:      false,
			UpdatedAt:  now,
		}
	} else if in.ClearPlanDirty && rec.Plan != nil {
		rec.Plan.Dirty = false
	}
	if in.PendingQuestion != nil {
		cp := *in.PendingQuestion
		cp.Questions = append([]ai.QuestionItem(nil), in.PendingQuestion.Questions...)
		cp.Status = "pending"
		rec.PendingQuestion = &cp
		rec.Meta.PendingQuestion = true
	} else if in.ClearPending {
		rec.PendingQuestion = nil
		rec.Meta.PendingQuestion = false
	}
	rec.Turns = append(rec.Turns, in.Turn)
	rec.Meta.UpdatedAt = now
	rec.Meta.FlowCount = len(rec.FlowSnaps)
	rec.Meta.TurnCount = len(rec.Turns)
	if p := aiLastPreviewOfTurn(in.Turn); p != "" {
		rec.Meta.LastPreview = p
	}

	s.index[rec.Meta.ID] = rec.Meta
	shouldPersist := in.Persist || s.persistedIDs[rec.Meta.ID]
	if shouldPersist && s.baseDir != "" {
		if err := s.writeConvFileLocked(rec); err == nil {
			s.persistedIDs[rec.Meta.ID] = true
			delete(s.memOnlyConvs, rec.Meta.ID)
			_ = s.saveIndexLocked()
		}
	} else {
		s.memOnlyConvs[rec.Meta.ID] = cloneAIConvRecord(rec)
	}
	return rec.Meta
}

func aiLastPreviewOfTurn(t aiConvTurn) string {
	for i := len(t.Blocks) - 1; i >= 0; i-- {
		if t.Blocks[i].Type == "text" && strings.TrimSpace(t.Blocks[i].Content) != "" {
			return aiTrimTitle(t.Blocks[i].Content, 60)
		}
	}
	if t.Error != "" {
		return aiTrimTitle(t.Error, 60)
	}
	return aiTrimTitle(t.Question, 60)
}

type aiConvPatch struct {
	Title           *string      `json:"title"`
	Pinned          *bool        `json:"pinned"`
	ProjectID       *string      `json:"projectId"`
	FlowSnaps       []aiFlowSnap `json:"flowSnaps"`
	HasFlowSnaps    bool         `json:"-"`
	ProfileID       *string      `json:"profileId"`
	Model           *string      `json:"model"`
	ReasoningEffort *string      `json:"reasoningEffort"`
	Permission      *string      `json:"permission"`
}

func (s *aiConvStore) updateConv(locale, id string, patch aiConvPatch) (aiConvMeta, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureLoadedLocked()
	rec, ok := s.readConvLocked(id)
	if !ok || rec == nil {
		return aiConvMeta{}, false, nil
	}
	if patch.Title != nil {
		t := strings.TrimSpace(*patch.Title)
		if t == "" {
			return aiConvMeta{}, true, fmt.Errorf("%s", i18n.T(locale, i18n.KeyCoreErrAiConvTitleEmpty))
		}
		rec.Meta.Title = t
	}
	if patch.Pinned != nil {
		rec.Meta.Pinned = *patch.Pinned
	}
	if patch.ProjectID != nil {
		pid := strings.TrimSpace(*patch.ProjectID)
		if pid != "" {
			found := false
			for _, p := range s.projects {
				if p.ID == pid {
					found = true
					break
				}
			}
			if !found {
				return aiConvMeta{}, true, fmt.Errorf("%s", i18n.T(locale, i18n.KeyCoreErrAiProjectNotFound))
			}
		}
		rec.Meta.ProjectID = pid
	}
	if patch.HasFlowSnaps {
		snaps := make([]aiFlowSnap, len(patch.FlowSnaps))
		for i, f := range patch.FlowSnaps {
			f.Live = false
			snaps[i] = f
		}
		rec.FlowSnaps = snaps
		rec.Meta.FlowCount = len(snaps)
	}
	if patch.ProfileID != nil {
		rec.Meta.ProfileID = strings.TrimSpace(*patch.ProfileID)
	}
	if patch.Model != nil {
		rec.Meta.Model = strings.TrimSpace(*patch.Model)
	}
	if patch.ReasoningEffort != nil {
		rec.Meta.ReasoningEffort = strings.TrimSpace(*patch.ReasoningEffort)
	}
	if patch.Permission != nil {
		rec.Meta.Permission = strings.TrimSpace(*patch.Permission)
	}

	s.index[id] = rec.Meta
	if s.persistedIDs[id] && s.baseDir != "" {
		if err := s.writeConvFileLocked(rec); err != nil {
			return aiConvMeta{}, true, err
		}
		if err := s.saveIndexLocked(); err != nil {
			return aiConvMeta{}, true, err
		}
	} else {
		s.memOnlyConvs[id] = cloneAIConvRecord(rec)
	}
	return rec.Meta, true, nil
}

func (s *aiConvStore) updateConvPlan(id string, statuses []string, index *int, status string) (*aiPlanState, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureLoadedLocked()
	rec, ok := s.readConvLocked(id)
	if !ok || rec == nil {
		return nil, false, nil
	}
	if rec.Plan == nil || len(rec.Plan.Steps) == 0 {
		return nil, true, fmt.Errorf("当前对话没有可更新的工作清单")
	}
	next := make([]string, len(rec.Plan.Steps))
	for i := range next {
		if i < len(rec.Plan.PlanStatus) {
			next[i] = rec.Plan.PlanStatus[i]
		} else {
			next[i] = "pending"
		}
	}
	if len(statuses) > 0 {
		if len(statuses) != len(rec.Plan.Steps) {
			return nil, true, fmt.Errorf("planStatus 长度 (%d) 与步骤数 (%d) 不一致", len(statuses), len(rec.Plan.Steps))
		}
		for i, st := range statuses {
			norm, valid := ai.NormalizePlanStatus(st)
			if !valid {
				return nil, true, fmt.Errorf("非法清单状态 %q", st)
			}
			next[i] = norm
		}
	} else if index != nil {
		if *index < 0 || *index >= len(rec.Plan.Steps) {
			return nil, true, fmt.Errorf("index 越界: %d", *index)
		}
		norm, valid := ai.NormalizePlanStatus(status)
		if !valid {
			return nil, true, fmt.Errorf("非法清单状态 %q", status)
		}
		next[*index] = norm
	} else {
		return nil, true, fmt.Errorf("缺少 planStatus 或 index/status")
	}
	rec.Plan.PlanStatus = next
	rec.Plan.Dirty = true
	rec.Plan.UpdatedAt = time.Now().Format(time.RFC3339)
	s.index[id] = rec.Meta
	if s.persistedIDs[id] && s.baseDir != "" {
		if err := s.writeConvFileLocked(rec); err != nil {
			return nil, true, err
		}
	} else {
		s.memOnlyConvs[id] = cloneAIConvRecord(rec)
	}
	cp := *rec.Plan
	cp.Steps = append([]string(nil), rec.Plan.Steps...)
	cp.PlanStatus = append([]string(nil), rec.Plan.PlanStatus...)
	return &cp, true, nil
}

func (s *aiConvStore) resolvePendingQuestion(id, questionID, status string, answers map[string]any) (*ai.PendingQuestion, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureLoadedLocked()
	rec, ok := s.readConvLocked(id)
	if !ok || rec == nil || rec.PendingQuestion == nil {
		return nil, false
	}
	if questionID != "" && rec.PendingQuestion.ID != questionID {
		return nil, false
	}
	pq := rec.PendingQuestion
	pq.Status = status
	if len(answers) > 0 {
		pq.Answers = answers
	}
	for ti := len(rec.Turns) - 1; ti >= 0; ti-- {
		for bi := len(rec.Turns[ti].Blocks) - 1; bi >= 0; bi-- {
			b := &rec.Turns[ti].Blocks[bi]
			if b.Type == "question" && b.Question != nil && b.Question.ID == pq.ID {
				b.Question.Status = status
				if len(answers) > 0 {
					b.Question.Answers = answers
				}
			}
		}
	}
	rec.PendingQuestion = nil
	rec.Meta.PendingQuestion = false
	s.index[id] = rec.Meta
	if s.persistedIDs[id] && s.baseDir != "" {
		_ = s.writeConvFileLocked(rec)
		_ = s.saveIndexLocked()
	} else {
		s.memOnlyConvs[id] = cloneAIConvRecord(rec)
	}
	return pq, true
}

func (s *aiConvStore) deleteConv(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureLoadedLocked()
	_, ok := s.index[id]
	if !ok {
		return false
	}
	delete(s.index, id)
	delete(s.memOnlyConvs, id)
	if s.persistedIDs[id] {
		delete(s.persistedIDs, id)
		_ = os.Remove(s.convPath(id))
		_ = s.saveIndexLocked()
	}
	return true
}

func (s *aiConvStore) clearAllConvs() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureLoadedLocked()
	ids := make([]string, 0, len(s.index))
	for id := range s.index {
		ids = append(ids, id)
		if s.persistedIDs[id] {
			_ = os.Remove(s.convPath(id))
		}
	}
	s.index = map[string]aiConvMeta{}
	s.memOnlyConvs = map[string]*aiConvRecord{}
	s.persistedIDs = map[string]bool{}
	_ = s.saveIndexLocked()
	return ids
}

// ---- HTTP 端点 ----

type aiConvListItem struct {
	aiConvMeta
	Running         bool `json:"running,omitempty"`
	PendingApproval bool `json:"pendingApproval,omitempty"`
}

func (a *Server) aiConvRuntimeStatus(id string) (running bool, pendingApproval bool) {
	a.aiMu.Lock()
	c := a.aiConvs[id]
	a.aiMu.Unlock()
	if c == nil {
		return false, false
	}
	c.mu.Lock()
	running = c.running
	pendingApproval = len(c.pendingApprovals) > 0
	c.mu.Unlock()
	return running, pendingApproval
}

func (a *Server) stopAndDropAIConv(id string) {
	a.aiMu.Lock()
	c := a.aiConvs[id]
	delete(a.aiConvs, id)
	a.aiMu.Unlock()
	if c != nil {
		c.mu.Lock()
		cancelFn := c.cancel
		c.mu.Unlock()
		if cancelFn != nil {
			cancelFn()
		}
	}
}

func (a *Server) handleAIProjects(w http.ResponseWriter, r *http.Request) {
	store := a.getAIConvStore()
	id := strings.TrimPrefix(r.URL.Path, "/api/ai/projects")
	id = strings.TrimPrefix(id, "/")
	id = strings.TrimSpace(id)

	if id == "" {
		switch r.Method {
		case http.MethodGet:
			writeJSON(w, http.StatusOK, map[string]any{"projects": store.listProjects()})
		case http.MethodPost:
			raw, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
			if err != nil {
				http.Error(w, "read body: "+err.Error(), http.StatusBadRequest)
				return
			}
			var in struct {
				Name string `json:"name"`
				Path string `json:"path"`
			}
			if err := json.Unmarshal(raw, &in); err != nil {
				http.Error(w, "invalid json: "+err.Error(), http.StatusBadRequest)
				return
			}
			proj, existed, err := store.addProject(a.RequestLocale(r), in.Name, in.Path)
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"project": proj, "existed": existed})
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
		return
	}

	switch r.Method {
	case http.MethodPatch, http.MethodPut:
		raw, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
		if err != nil {
			http.Error(w, "read body: "+err.Error(), http.StatusBadRequest)
			return
		}
		var patch aiProjectPatch
		if err := json.Unmarshal(raw, &patch); err != nil {
			http.Error(w, "invalid json: "+err.Error(), http.StatusBadRequest)
			return
		}
		proj, found, err := store.updateProject(a.RequestLocale(r), id, patch)
		if !found {
			http.Error(w, a.tReq(r, i18n.KeyCoreErrRecordNotFound), http.StatusNotFound)
			return
		}
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"project": proj})

	case http.MethodDelete:
		delConvs := r.URL.Query().Get("deleteConvs") == "true" || r.URL.Query().Get("deleteConvs") == "1"
		removedIDs, found, err := store.deleteProject(id, delConvs)
		if !found {
			http.Error(w, a.tReq(r, i18n.KeyCoreErrRecordNotFound), http.StatusNotFound)
			return
		}
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		for _, cid := range removedIDs {
			a.stopAndDropAIConv(cid)
		}
		writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "deleted": id, "removedConversations": removedIDs})

	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

func (a *Server) handleAIConversations(w http.ResponseWriter, r *http.Request) {
	store := a.getAIConvStore()
	id := strings.TrimPrefix(r.URL.Path, "/api/ai/conversations")
	id = strings.TrimPrefix(id, "/")
	id = strings.TrimSpace(id)
	if strings.HasSuffix(id, "/plan") {
		convID := strings.TrimSuffix(id, "/plan")
		if convID != "" && !strings.Contains(convID, "/") {
			a.handleAIConvPlan(w, r, convID)
			return
		}
	}

	if id == "" {
		switch r.Method {
		case http.MethodGet:
			cfg := a.aiStore.Snapshot()
			metas := store.listMetas()
			items := make([]aiConvListItem, 0, len(metas))
			for _, m := range metas {
				run, pend := a.aiConvRuntimeStatus(m.ID)
				items = append(items, aiConvListItem{
					aiConvMeta:      m,
					Running:         run,
					PendingApproval: pend,
				})
			}
			writeJSON(w, http.StatusOK, map[string]any{
				"projects":         store.listProjects(),
				"conversations":    items,
				"historyEnabled":   cfg.HistoryEnabled,
				"effectiveWorkDir": a.aiWorkDir(cfg),
			})

		case http.MethodDelete:
			ids := store.clearAllConvs()
			for _, cid := range ids {
				a.stopAndDropAIConv(cid)
			}
			writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "cleared": len(ids)})

		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
		return
	}

	switch r.Method {
	case http.MethodGet:
		rec, ok := store.getConv(id)
		if !ok || rec == nil {
			http.Error(w, a.tReq(r, i18n.KeyCoreErrRecordNotFound), http.StatusNotFound)
			return
		}
		snaps := make([]aiFlowSnap, len(rec.FlowSnaps))
		for i, f := range rec.FlowSnaps {
			f.Live = a.resolveAIFlow(aiFlowRef{ID: f.ID, Batch: f.Batch}) != nil
			snaps[i] = f
		}
		rec.FlowSnaps = snaps
		run, pend := a.aiConvRuntimeStatus(id)
		writeJSON(w, http.StatusOK, map[string]any{
			"conversation":    rec,
			"running":         run,
			"pendingApproval": pend,
		})

	case http.MethodPatch, http.MethodPut:
		raw, err := io.ReadAll(io.LimitReader(r.Body, 2<<20))
		if err != nil {
			http.Error(w, "read body: "+err.Error(), http.StatusBadRequest)
			return
		}
		var rawMap map[string]json.RawMessage
		if err := json.Unmarshal(raw, &rawMap); err != nil {
			http.Error(w, "invalid json: "+err.Error(), http.StatusBadRequest)
			return
		}
		var patch aiConvPatch
		if err := json.Unmarshal(raw, &patch); err != nil {
			http.Error(w, "invalid json: "+err.Error(), http.StatusBadRequest)
			return
		}
		if _, has := rawMap["flowSnaps"]; has {
			patch.HasFlowSnaps = true
		}
		meta, found, err := store.updateConv(a.RequestLocale(r), id, patch)
		if !found {
			http.Error(w, a.tReq(r, i18n.KeyCoreErrRecordNotFound), http.StatusNotFound)
			return
		}
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		// 同步更新运行中内存态的项目归属，确保下一轮工具立即切到新目录。
		if patch.ProjectID != nil {
			a.aiMu.Lock()
			c := a.aiConvs[id]
			a.aiMu.Unlock()
			if c != nil {
				c.mu.Lock()
				c.projectID = meta.ProjectID
				c.mu.Unlock()
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{"meta": meta})

	case http.MethodDelete:
		a.stopAndDropAIConv(id)
		if !store.deleteConv(id) {
			http.Error(w, a.tReq(r, i18n.KeyCoreErrRecordNotFound), http.StatusNotFound)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "deleted": id})

	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}
