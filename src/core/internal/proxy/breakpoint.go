package proxy

// 断点（Breakpoint）—— 新增。
//
// 与「重写规则」(Rule) 的本质区别：
// - 重写规则：命中后**直接改写**内容，全程不打扰用户，请求照常快速返回
// - 断点 ：命中后把请求/响应**挂起**，等用户在「断点执行器」里查看、修改、放行
//
// 因此断点除了规则数据，还需要一套运行时状态：谁正被挂着、挂了多久、用户点了什么。
// 这段状态只活在内存里，不落盘（进程重启后残留的挂起项本就该消失，客户端的连接也早断了）。

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"qing/core/internal/atomicfile"
)

// breakpointTimeout 是断点挂起超时的**默认值**（60s），超过即自动放行。
// A24起可由用户在设置里覆盖 —— 运行期一律用 s.BreakpointTimeout，
// 不要再直接引用本常量（否则会「改了配置却仍按 60s 超时」）。
//
// 为什么必须有超时：断点会**真的把请求卡住**。用户若没注意到（或走开了），
// 浏览器会一直转圈、APP 会直接报网络错误，而用户往往以为「网络坏了」——
// 排查半天才发现是自己开了断点。60 秒取自常见客户端的默认请求超时区间
// （约 30~120 秒），既留够手工编辑的时间，又不会让调用方长时间空等。
const breakpointTimeout = 60 * time.Second

// ：执行器新增「延长」——每次 +60s，单条累计最多延长 5 分钟。
// 与 breakpointTimeout 一样，这两个值只描述**延长**这一步；全局超时仍由
// SetBreakpointTimeoutSec 决定（用户可能把默认超时设成 10 分钟，此时延长上限
// 是在「原始截止时间」之上的额外 5 分钟，不改变原有超时语义）。
const (
	breakpointExtendStep = 60 * time.Second
	breakpointExtendMax  = 5 * time.Minute
)

// BreakpointPhase 断点触发的阶段。
const (
	phaseRequest  = "request"
	phaseResponse = "response"
)

// Breakpoint 是一条断点规则。
type Breakpoint struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Enabled bool   `json:"enabled"`

	Method          string `json:"method"` // 空 = ANY
	URLPattern      string `json:"urlPattern"`
	MatchType       string `json:"matchType,omitempty"`
	WildcardEnabled *bool  `json:"wildcardEnabled,omitempty"`

	// Filter 是过滤表达式。
	//
	// 语义与 Rule.Filter 完全一致：**非空时优先于 Method / URLPattern / MatchType**，
	// 为空时走旧字段。抽成同一套实现是为了让重写规则与断点的匹配行为严格一致 ——
	// 两者编辑器长得一样，用户对"匹配条件"的预期也一样，各写一份迟早出现
	// "同一条条件在重写里命中、在断点里不命中"这种没法解释的差异。
	Filter string `json:"filter,omitempty"`

	// 两个都关的规则不会生效 —— 前端会拦下这种配置，后端这里只是不做匹配。
	OnRequest  bool `json:"onRequest"`
	OnResponse bool `json:"onResponse"`

	// Folder 是所属文件夹名（空 = 根目录）。
	Folder string `json:"folder,omitempty"`
}

// BreakpointStore 是断点的持久化结构（对应 config 目录下的 breakpoints.json）。
//
// 为什么文件夹单独存一个数组，而不是从 Items 推导：
// 用户可能「先建好文件夹、再往里加断点」，也可能把文件夹里的东西全移走
// 而希望文件夹本身留着。只靠 Items 推导会让空文件夹凭空消失。
type BreakpointStore struct {
	Enabled bool          `json:"enabled"` // 「启用断点」总开关（列表窗口左上角那个）
	Folders []string      `json:"folders"` // 文件夹名列表（含空文件夹）
	Items   []*Breakpoint `json:"items"`
}

// PendingBreakpoint 是一条「已被拦下、等待用户处理」的记录。
// 前端「断点执行器」窗口展示的就是它的列表。
type PendingBreakpoint struct {
	ID   string `json:"id"`
	Seq  int    `json:"seq"` // 递增序号，按拦截顺序展示
	Flow string `json:"flowId"`

	Phase    string `json:"phase"` // request | response
	RuleID   string `json:"ruleId"`
	RuleName string `json:"ruleName"`

	Method string `json:"method"`
	URL    string `json:"url"`
	Host   string `json:"host"`

	// ---- 请求阶段可编辑的内容 ----
	ReqHeaders   [][2]string `json:"reqHeaders,omitempty"`
	ReqBody      string      `json:"reqBody,omitempty"`
	ReqBodyType  string      `json:"reqBodyType,omitempty"` // text | json | none
	ReqTruncated bool        `json:"reqTruncated,omitempty"`

	// ---- ：大正文 / 图片 ----
	// 正文本体留在内存（Server.pendBodies），JSON 里只放元数据：
	// ReqBody 只在 ReqBodyInline=true（可打印且 ≤64KB）时才有内容。
	ReqBodySize       int64    `json:"reqBodySize,omitempty"`
	ReqContentType    string   `json:"reqContentType,omitempty"`
	ReqBodyKind       string   `json:"reqBodyKind,omitempty"` // none|text|json|form|multipart|image|binary
	ReqBodyInline     bool     `json:"reqBodyInline,omitempty"`
	ReqParts          []BpPart `json:"reqParts,omitempty"`
	ReqHasReplacement bool     `json:"reqHasReplacement,omitempty"`

	// ---- 响应阶段可编辑的内容 ----
	StatusCode   int         `json:"statusCode,omitempty"`
	StatusText   string      `json:"statusText,omitempty"`
	RespHeaders  [][2]string `json:"respHeaders,omitempty"`
	RespBody     string      `json:"respBody,omitempty"`
	RespBodyType string      `json:"respBodyType,omitempty"`

	RespBodySize       int64    `json:"respBodySize,omitempty"`
	RespContentType    string   `json:"respContentType,omitempty"`
	RespBodyKind       string   `json:"respBodyKind,omitempty"`
	RespBodyInline     bool     `json:"respBodyInline,omitempty"`
	RespParts          []BpPart `json:"respParts,omitempty"`
	RespHasReplacement bool     `json:"respHasReplacement,omitempty"`

	CreatedMs  int64 `json:"createdMs"`
	DeadlineMs int64 `json:"deadlineMs"`
	TimeoutSec int   `json:"timeoutSec"`

	// 用户处置结果投递通道（容量 1，保证不阻塞投递方）
	ch chan *BreakpointAction

	// 延长通知通道（容量 1）：前端点「延长」时投递一个空信号，
	// 等待方据此重置定时器。与 ch 分开是因为「延长」不是处置结果，
	// 不能走同一条通道（否则会被当成 resume/abort）。
	extCh chan struct{}
}

// BreakpointResolution 描述一条挂起断点最终的结局，供前端展示/清理。
type BreakpointResolution struct {
	ID       string `json:"id"`
	Action   string `json:"action"` // resume | abort | timeout
	AtMs     int64  `json:"atMs"`
	FlowID   string `json:"flowId"`
	RuleName string `json:"ruleName"`
}

// BreakpointAction 是用户对一条挂起断点的处置指令。
type BreakpointAction struct {
	// Action：resume=放行（按可能修改过的内容继续）｜abort=中止该请求
	Action string `json:"action"`

	// NoEdits=true 表示「继续（原样放行）」：一个字段都不应用，连用户换过的图片/文件也不生效。
	// ：以前靠「不带任何字段」隐式表达，但替换字节存在挂起项上（不在 payload 里），
	// 光看字段是否为空分不出「没改」和「改了但不想应用」。
	NoEdits bool `json:"noEdits,omitempty"`

	// ---- 请求阶段：用户可改方法 / URL / 头 / 体 ----
	Method     string      `json:"method,omitempty"`
	URL        string      `json:"url,omitempty"`
	ReqHeaders [][2]string `json:"reqHeaders,omitempty"`
	// 用指针区分「改成空内容」与「不修改」：空字符串是合法编辑结果
	ReqBody *string `json:"reqBody,omitempty"`

	// ---- 响应阶段：用户可改状态码 / 头 / 体 ----
	StatusCode  int         `json:"statusCode,omitempty"`
	StatusText  string      `json:"statusText,omitempty"`
	RespHeaders [][2]string `json:"respHeaders,omitempty"`
	RespBody    *string     `json:"respBody,omitempty"`
}

// ---------- 持久化 ----------

// breakpointsFilePath 返回断点持久化文件路径（与规则/证书同目录，随绿色版一起携带）。
func (s *Server) breakpointsFilePath() string {
	if s.certMgr == nil {
		return "breakpoints.json"
	}
	dir := filepath.Dir(s.certMgr.CAPEMPath())
	if dir == "" || dir == "." {
		return "breakpoints.json"
	}
	return filepath.Join(dir, "breakpoints.json")
}

// SetBreakpointsE 先将断点配置原子落盘，落盘成功后再更新内存快照。
func normalizeBreakpointStore(st *BreakpointStore) {
	if st == nil {
		return
	}
	st.Folders = EnsureFolderAncestors(st.Folders)
	for _, b := range st.Items {
		if b != nil && b.Folder != "" {
			b.Folder = NormalizeFolderPath(b.Folder)
		}
	}
}

func (s *Server) SetBreakpointsE(st *BreakpointStore) error {
	if st == nil {
		st = &BreakpointStore{}
	}
	normalizeBreakpointStore(st)
	if err := s.persistBreakpointsE(st); err != nil {
		return err
	}
	s.bpStore.Store(st)
	return nil
}

// SetBreakpoints 更新断点配置（内存态 + 落盘，兼容内部调用与单测）。
func (s *Server) SetBreakpoints(st *BreakpointStore) {
	if st == nil {
		st = &BreakpointStore{}
	}
	normalizeBreakpointStore(st)
	s.bpStore.Store(st)
	_ = s.persistBreakpointsE(st)
}

// Breakpoints 返回当前断点配置的快照。
func (s *Server) Breakpoints() *BreakpointStore {
	if v, ok := s.bpStore.Load().(*BreakpointStore); ok && v != nil {
		return v
	}
	return &BreakpointStore{}
}

// LoadBreakpoints 从磁盘载入断点配置（应用启动时调用）。文件不存在时静默返回空配置。
func (s *Server) LoadBreakpoints() *BreakpointStore {
	path := s.breakpointsFilePath()
	data, err := os.ReadFile(path)
	if err != nil {
		s.bpStore.Store(&BreakpointStore{})
		return &BreakpointStore{}
	}
	var st BreakpointStore
	if err := json.Unmarshal(data, &st); err != nil {
		log.Printf("断点文件解析失败(%s): %v", path, err)
		s.bpStore.Store(&BreakpointStore{})
		return &BreakpointStore{}
	}
	normalizeBreakpointStore(&st)
	s.bpStore.Store(&st)
	n := 0
	for _, b := range st.Items {
		if b != nil && b.Enabled {
			n++
		}
	}
	log.Printf("已载入 %d 条断点规则（启用 %d 条，总开关=%v）", len(st.Items), n, st.Enabled)
	return &st
}

// persistBreakpointsE 把断点配置原子写入磁盘，返回序列化或写盘错误。
func (s *Server) persistBreakpointsE(st *BreakpointStore) error {
	data, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		log.Printf("断点序列化失败: %v", err)
		return err
	}
	if err := atomicfile.WriteFile(s.breakpointsFilePath(), data, 0o644); err != nil {
		log.Printf("断点落盘失败(%s): %v", s.breakpointsFilePath(), err)
		return err
	}
	return nil
}

// ---------- 匹配 ----------

// matchBreakpoint 返回第一条「在该阶段生效且命中该流」的断点。没有则返回 nil。
// 阶段过滤：请求阶段只看 OnRequest，响应阶段只看 OnResponse。
func (s *Server) matchBreakpoint(f *Flow, phase string) *Breakpoint {
	if f != nil && f.Hidden {
		return nil
	}
	st := s.Breakpoints()
	if st == nil || !st.Enabled {
		return nil
	}
	// ：来源先定下来（AI 独立断点只看 AI 来源的请求）。
	s.ensureOrigin(f)
	for _, b := range st.Items {
		if b == nil || !b.Enabled {
			continue
		}
		if phase == phaseRequest && !b.OnRequest {
			continue
		}
		if phase == phaseResponse && !b.OnResponse {
			continue
		}
		if !matchFlowFilterOrPattern(b.Filter, b.Method, b.URLPattern, b.MatchType, b.WildcardEnabled, f, phase) {
			continue
		}
		return b
	}
	// 用户断点没命中 → 再看 AI 独立断点（后跑；总开关已由上面的 st.Enabled 守住）。
	for _, b := range s.aiBreakpoints(f) {
		if b == nil || !b.Enabled {
			continue
		}
		if phase == phaseRequest && !b.OnRequest {
			continue
		}
		if phase == phaseResponse && !b.OnResponse {
			continue
		}
		if !matchFlowFilterOrPattern(b.Filter, b.Method, b.URLPattern, b.MatchType, b.WildcardEnabled, f, phase) {
			continue
		}
		f.AIRuleHit = true
		return b
	}
	return nil
}

// ---------- 挂起与放行 ----------

// SetBreakpointPendingHook 注册新增断点挂起项时的通知回调（供桌面壳在后台直接置前/闪烁提醒）。
func (s *Server) SetBreakpointPendingHook(fn func(phase string, count int, flowID, ruleName string)) {
	s.pendMu.Lock()
	s.bpPendingHook = fn
	s.pendMu.Unlock()
}

// addPending 登记一条挂起项及其字节存储。
func (s *Server) addPending(p *PendingBreakpoint, pb *pendingBodies) {
	s.pendMu.Lock()
	if s.pendings == nil {
		s.pendings = make(map[string]*PendingBreakpoint)
	}
	s.pendSeq++
	p.Seq = int(s.pendSeq)
	p.ID = fmt.Sprintf("bp-%d-%d", time.Now().UnixMilli(), s.pendSeq)
	p.ch = make(chan *BreakpointAction, 1)
	p.extCh = make(chan struct{}, 1)
	p.CreatedMs = time.Now().UnixMilli()
	p.DeadlineMs = time.Now().Add(s.BreakpointTimeout()).UnixMilli()
	p.TimeoutSec = int(s.BreakpointTimeout() / time.Second)
	s.pendings[p.ID] = p
	if pb != nil {
		if s.pendBodies == nil {
			s.pendBodies = make(map[string]*pendingBodies)
		}
		s.pendBodies[p.ID] = pb
	}
	hook := s.bpPendingHook
	count := len(s.pendings)
	phase := p.Phase
	flowID := p.Flow
	ruleName := p.RuleName
	s.pendMu.Unlock()

	if hook != nil {
		go hook(phase, count, flowID, ruleName)
	}
}

// removePending 摘掉一条挂起项，并记录它的结局（供前端提示「已超时放行」）。
func (s *Server) removePending(id, action string) {
	s.pendMu.Lock()
	p, ok := s.pendings[id]
	if ok {
		delete(s.pendings, id)
		delete(s.pendBodies, id) // 字节存储随挂起项一起释放（大图不留内存）
	}
	s.pendMu.Unlock()
	if !ok || p == nil {
		return
	}

	res := &BreakpointResolution{
		ID: id, Action: action, AtMs: time.Now().UnixMilli(),
		FlowID: p.Flow, RuleName: p.RuleName,
	}
	s.pendMu.Lock()
	s.resolutions = append(s.resolutions, res)
	if over := len(s.resolutions) - 64; over > 0 { // 只留最近 64 条，避免无界增长（前端只看最近几条提示）
		n := copy(s.resolutions, s.resolutions[over:])
		clear(s.resolutions[n:])
		s.resolutions = s.resolutions[:n]
	}
	s.pendMu.Unlock()
}

// Pendings 返回当前所有挂起项的副本（按拦截顺序）。
//
// P2-f：原实现**持锁**做 O(n²) 冒泡排序，排序期间会挡住代理热路径上的
// addPending / removePending（三者共用同一把 pendMu）。改为「锁内只做拷贝、锁外排序」，
// 临界区长度与挂起项数量无关；排序本身也换成标准库的 O(n log n)。
func (s *Server) Pendings() []*PendingBreakpoint {
	s.pendMu.Lock()
	out := make([]*PendingBreakpoint, 0, len(s.pendings))
	for _, p := range s.pendings {
		cp := *p
		cp.ch = nil
		cp.extCh = nil
		// ：替换状态会随用户操作变化，每次拷贝时重算一遍（只碰标记，不重新解析 multipart）
		if pb := s.pendBodies[p.ID]; pb != nil {
			refreshPendingBodyState(&cp, bpSideReq, pb)
			refreshPendingBodyState(&cp, bpSideResp, pb)
		}
		out = append(out, &cp)
	}
	s.pendMu.Unlock()

	// 按序号排序，保证前端 tab 顺序稳定（与拦截先后一致）。
	sort.Slice(out, func(i, j int) bool { return out[i].Seq < out[j].Seq })
	return out
}

// Resolutions 返回最近的处置记录（供前端展示「已超时自动放行」这类提示）。
func (s *Server) Resolutions() []*BreakpointResolution {
	s.pendMu.Lock()
	defer s.pendMu.Unlock()
	out := make([]*BreakpointResolution, len(s.resolutions))
	copy(out, s.resolutions)
	return out
}

// ResolvePending 把用户指令投递给正在等待的那条挂起项。
// 返回 false 表示该 id 已不存在（例如刚好超时自动放行了）。
func (s *Server) ResolvePending(id string, act *BreakpointAction) bool {
	s.pendMu.Lock()
	p, ok := s.pendings[id]
	s.pendMu.Unlock()
	if !ok || p == nil || p.ch == nil {
		return false
	}
	select {
	case p.ch <- act:
		return true
	default:
		return false // 通道已满：同一时刻只允许一次处置
	}
}

// ExtendPending 延长一条挂起项的超时时间（每次 +60s，单条累计最多 +5min）。
//
// 返回 (新截止时间, 是否已达上限, 是否找到)。找不到表示该 id 已超时放行/已被处置。
//
// 为什么必须改 DeadlineMs 而不只是重置定时器：前端倒计时读的就是 DeadlineMs，
// 只重置后端定时器会让界面继续显示旧时间，用户会以为「点了没用」。
func (s *Server) ExtendPending(id string) (deadlineMs int64, capped bool, ok bool) {
	s.pendMu.Lock()
	p, ok := s.pendings[id]
	if !ok || p == nil || p.extCh == nil {
		s.pendMu.Unlock()
		return 0, false, false
	}
	// 上限锚在「创建时算出的原始截止时间」上：即使用户中途改了全局超时，
	// 这条待办的延长额度也不会跟着变。
	base := p.CreatedMs + int64(p.TimeoutSec)*1000
	maxMs := base + int64(breakpointExtendMax/time.Millisecond)
	old := p.DeadlineMs
	next := old + int64(breakpointExtendStep/time.Millisecond)
	if next >= maxMs {
		next = maxMs
		capped = true
	}
	advanced := next > old
	if advanced {
		p.DeadlineMs = next
	}
	deadlineMs = p.DeadlineMs
	ext := p.extCh
	s.pendMu.Unlock()

	if advanced {
		select {
		case ext <- struct{}{}:
		default: // 等待方刚被唤醒、尚未处理上一个信号：本次延长已写进 DeadlineMs，不必再排一个
		}
	}
	return deadlineMs, capped, true
}

// pendingDeadline 读一条挂起项的截止时间（锁内读，避免与 ExtendPending 数据竞争）。
func (s *Server) pendingDeadline(id string) int64 {
	s.pendMu.Lock()
	defer s.pendMu.Unlock()
	if p, ok := s.pendings[id]; ok && p != nil {
		return p.DeadlineMs
	}
	return 0
}

// waitPendingAction 等待用户处置；期间收到延长信号就按最新截止时间重置定时器。
// timedOut=true 表示等到了超时（调用方应按「原样放行」处理）。
//
// ⚠ 回退（用户实测：没点放行却在 15s 就自动放行）：
// 上一版曾在这里加 ctx.Done 与「连接存活探测」两个分支，理由是「客户端断开后
// 没必要白等到 60s」。实测证明这个取舍是**错的** —— App（okhttp）读超时 15s，
// 到点自己断流 ⇒ h2 的 r.Context 被取消 ⇒ 待办从执行器里瞬间消失，
// 用户根本来不及操作，看到的却是「没点放行就自动放行了」。
// 「客户端放弃」与「用户没操作」是两件事，不能共用 timedOut 这条路径。
// 现在只保留「用户处置」与「超时」两条真实信号；客户端断开就让它等满超时
// （代价是每条挂起最多占一个 goroutine 60s，这是改动前的既有状态，已定板接受）。
func (s *Server) waitPendingAction(p *PendingBreakpoint, timeout time.Duration) (act *BreakpointAction, timedOut bool) {
	timer := time.NewTimer(timeout)
	defer timer.Stop()

	for {
		select {
		case act := <-p.ch:
			return act, false
		case <-p.extCh:
			remain := time.Until(time.UnixMilli(s.pendingDeadline(p.ID)))
			if remain < 0 {
				remain = 0
			}
			// 先排空可能已触发的旧定时器，再重置；否则 Reset 会被旧信号立刻打回。
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			timer.Reset(remain)
		case <-timer.C:
			return nil, true
		}
	}
}

// newPendingFromFlow 依据流与阶段构造挂起项（把待编辑内容快照进去）。
// pb 是该挂起项的原始字节（可为 nil：老调用路径 / 无正文）。
func newPendingFromFlow(f *Flow, phase string, b *Breakpoint, pb *pendingBodies) *PendingBreakpoint {
	p := &PendingBreakpoint{
		Flow:     f.ID,
		Phase:    phase,
		RuleID:   b.ID,
		RuleName: b.Name,
		Method:   f.Method,
		URL:      f.URL,
		Host:     f.Host,
	}
	if phase == phaseRequest {
		p.ReqHeaders = headersToSlice(cloneHeaderFromSlice(f.ReqHeaders))
		p.ReqBody = f.ReqBody
		p.ReqBodyType = bodyTypeOf(f.ReqBody, headerValue(f.ReqHeaders, "Content-Type"))
		p.ReqTruncated = f.ReqTruncated
	} else {
		p.StatusCode = f.StatusCode
		p.StatusText = f.StatusText
		p.RespHeaders = append([][2]string(nil), f.RespHeaders...)
		p.RespBody = f.RespBody
		p.RespBodyType = bodyTypeOf(f.RespBody, headerValue(f.RespHeaders, "Content-Type"))
	}
	// ：用真实字节补元数据（大小/kind/multipart 段/是否内联），
	// 并把内联正文收敛成「可打印且 ≤64KB」——大正文/二进制不再进 pending JSON。
	side := bpSideResp
	if phase == phaseRequest {
		side = bpSideReq
	}
	fillPendingBodyMeta(p, side, pb)
	return p
}

// awaitRequestBreakpoint 在转发前处理请求断点：命中则挂起，等用户放行或超时。
//
// 返回 false 表示用户选择「中止」，调用方应直接把请求结束掉、不要转发。
//
// req/body 是**会被就地修改**的：用户在执行器里改过的方法/URL/头/体，
// 直接在放行前写回这两个对象，调用方随后按它们构造出站请求即可。
//
// editable=false 表示正文走了流式旁听（超过 64MB 或长度未知）——此时挂起也改不了正文，
// 直接放行并留一条提示，避免用户白等 60 秒后发现自己改的是空气。
func joinBpNotes(parts ...string) string {
	var out []string
	for _, p := range parts {
		if v := strings.TrimSpace(p); v != "" {
			out = append(out, v)
		}
	}
	return strings.Join(out, ",")
}

func (s *Server) updateBreakpointStatus(f *Flow, id, name, dir, status, note string) {
	if f == nil {
		return
	}
	s.mu.Lock()
	f.setBreakpointStatus(id, name, dir, status, note)
	s.mu.Unlock()
	s.publish(f)
}

func (s *Server) isFlowDraftDirty(f *Flow) bool {
	if f == nil {
		return false
	}
	s.mu.Lock()
	dirty := f.BreakpointDraftDirty
	s.mu.Unlock()
	return dirty
}

func (s *Server) awaitRequestBreakpoint(f *Flow, req *http.Request, body *[]byte, editable bool) bool {
	b := s.matchBreakpoint(f, phaseRequest)
	if b == nil {
		return true
	}
	ruleName := interceptorNameFallback(b.Name, b.Filter, b.URLPattern)
	if !editable {
		f.AddNote("请求体超过断点整读上限（64MB）或长度未知，本次未拦截；正文已原样转发")
		s.updateBreakpointStatus(f, b.ID, ruleName, HitDirRequest, BpStatusBypassed, BpNoteBodyLimit)
		return true
	}
	f.markInterceptor("breakpoint", b.ID, ruleName, HitDirRequest)

	pb := newPendingBodies(*body, req.Header.Get("Content-Encoding"), req.Header.Get("Content-Type"), nil, "", "")
	// 内存护栏：所有挂起项的总字节不得超过 256MB（同时挂起多条大上传时保护进程）
	if s.pendingBytesTotal()+pb.bytes > breakpointPendingBytesCap {
		f.AddNote("当前挂起的断点已占用过多内存，本次未拦截；正文已原样转发")
		s.updateBreakpointStatus(f, b.ID, ruleName, HitDirRequest, BpStatusBypassed, BpNoteMemLimit)
		return true
	}

	s.updateBreakpointStatus(f, b.ID, ruleName, HitDirRequest, BpStatusPending, "")
	p := newPendingFromFlow(f, phaseRequest, b, pb)
	s.addPending(p, pb)
	defer s.removePending(p.ID, "timeout")

	// P2-f：用 NewTimer + Stop 取代 time.After —— 用户一放行，
	// time.After 的定时器仍会活到超时点（默认 60s），每次断点都留下一个待触发定时器。
	// ：等待逻辑抽到 waitPendingAction，额外支持「延长」重置定时器。
	act, timedOut := s.waitPendingAction(p, s.BreakpointTimeout())
	if timedOut {
		// 超时：按原样放行（不修改任何内容），客户端至少能拿到结果
		note := ""
		if s.isFlowDraftDirty(f) {
			note = BpNoteDraftDirty
		}
		s.updateBreakpointStatus(f, b.ID, ruleName, HitDirRequest, BpStatusTimeout, note)
		return true
	}
	if act == nil || act.Action == "abort" {
		s.removePending(p.ID, "abort")
		s.updateBreakpointStatus(f, b.ID, ruleName, HitDirRequest, BpStatusAborted, "")
		return false
	}
	modified := s.applyRequestEdits(p.ID, f, req, body, act)
	if modified {
		s.updateBreakpointStatus(f, b.ID, ruleName, HitDirRequest, BpStatusModified, "")
	} else {
		s.updateBreakpointStatus(f, b.ID, ruleName, HitDirRequest, BpStatusPassthrough, "")
	}
	s.removePending(p.ID, "resume")
	return true
}

// awaitResponseBreakpoint 在收到响应后处理响应断点：命中则挂起，等用户放行或超时。
//
// resp/body 会被就地修改：用户改过的状态码/头/体在放行前写回。
// 挂起期间主视图响应字段会被暂存清空，仅保留 RespOrig 快照，确保主视图始终以客户端实际收到为准。
//
// 返回 false 表示用户选择「中止」——调用方必须据此丢弃这份响应、断开连接。
// 中止语义采用「模拟网络中断（直接关闭连接）」，而非返回 502。
func (s *Server) awaitResponseBreakpoint(f *Flow, resp *http.Response, body *[]byte) bool {
	b := s.matchBreakpoint(f, phaseResponse)
	if b == nil {
		return true
	}
	ruleName := interceptorNameFallback(b.Name, b.Filter, b.URLPattern)
	baseNote := ""
	if body == nil {
		// 流式转发分支（未整读响应体）下无法编辑响应体。
		// 有响应断点时应由响应体整读门控提前拦下整读，所以正常不会走到这里；
		// 真走到了就只断头/状态码，不阻断流程。
		log.Printf("断点：响应体未整读，本次仅处理状态码与响应头 (flow=%s)", f.ID)
		baseNote = BpNoteHeadersOnly
	}
	f.markInterceptor("breakpoint", b.ID, ruleName, HitDirResponse)

	var pb *pendingBodies
	if body != nil {
		pb = newPendingBodies(nil, "", "", *body, resp.Header.Get("Content-Encoding"), resp.Header.Get("Content-Type"))
		if s.pendingBytesTotal()+pb.bytes > breakpointPendingBytesCap {
			f.AddNote("当前挂起的断点已占用过多内存，本次响应体不可编辑；正文已原样转发")
			baseNote = joinBpNotes(BpNoteHeadersOnly, BpNoteMemLimit)
			pb = nil
		}
	}

	// 挂起前先完整捕获上游响应快照，并清空主视图响应字段，避免挂起期间主窗口提前显示为已完成响应。
	origSnap := s.captureRespSnapshot(f, resp, body)
	s.mu.Lock()
	f.RespOrig = origSnap
	f.RespDraft = nil
	clearFlowResponseFields(f)
	f.RespRev++
	s.mu.Unlock()

	s.updateBreakpointStatus(f, b.ID, ruleName, HitDirResponse, BpStatusPending, baseNote)
	p := newPendingFromFlow(f, phaseResponse, b, pb)
	// 主视图已暂存清空，执行器必须从 origSnap 获取真实的初始响应内容。
	if origSnap != nil {
		p.StatusCode = origSnap.StatusCode
		p.StatusText = origSnap.StatusText
		if len(origSnap.Headers) > 0 {
			p.RespHeaders = copyHeaderPairs(origSnap.Headers)
		}
		if pb == nil {
			p.RespBody = origSnap.Body
			p.RespBodyType = bodyTypeOf(origSnap.Body, origSnap.ContentType)
		}
	}
	if p.StatusCode == 0 && resp != nil {
		p.StatusCode = resp.StatusCode
	}
	if p.StatusText == "" && resp != nil {
		p.StatusText = cleanStatusText(resp.StatusCode, resp.Status)
	}
	s.addPending(p, pb)
	defer s.removePending(p.ID, "timeout")

	act, timedOut := s.waitPendingAction(p, s.BreakpointTimeout())
	if timedOut {
		// 超时：原样发给客户端，主视图恢复原始响应；未生效草稿保留在 RespDraft 供查看/复制。
		note := baseNote
		s.mu.Lock()
		restoreRespFromSnapshot(f, origSnap)
		f.RespOrig = nil
		if f.BreakpointDraftDirty {
			note = joinBpNotes(baseNote, BpNoteDraftDirty)
		} else {
			f.RespDraft = nil
		}
		f.RespRev++
		s.mu.Unlock()
		s.updateBreakpointStatus(f, b.ID, ruleName, HitDirResponse, BpStatusTimeout, note)
		return true
	}
	if act == nil || act.Action == "abort" {
		s.removePending(p.ID, "abort")
		// 中止响应：客户端未收到 HTTP 响应，主视图保持清空并标记中止，原始响应保留在 RespOrig 供排查。
		s.mu.Lock()
		clearFlowResponseFields(f)
		f.RespOrig = origSnap
		f.RespDraft = nil
		f.BreakpointDraftDirty = false
		f.Error = "断点中止"
		f.RespRev++
		s.mu.Unlock()
		s.updateBreakpointStatus(f, b.ID, ruleName, HitDirResponse, BpStatusAborted, baseNote)
		return false
	}
	// 先恢复原始响应到 f，使 applyResponseEdits 能正确比较字段是否发生变化。
	s.mu.Lock()
	restoreRespFromSnapshot(f, origSnap)
	s.mu.Unlock()
	modified := s.applyResponseEdits(p.ID, f, resp, body, act)
	s.mu.Lock()
	f.RespDraft = nil
	f.BreakpointDraftDirty = false
	if modified {
		f.RespOrig = origSnap
	} else {
		f.RespOrig = nil
	}
	f.RespRev++
	s.mu.Unlock()
	if modified {
		s.updateBreakpointStatus(f, b.ID, ruleName, HitDirResponse, BpStatusModified, baseNote)
	} else {
		s.updateBreakpointStatus(f, b.ID, ruleName, HitDirResponse, BpStatusPassthrough, baseNote)
	}
	s.removePending(p.ID, "resume")
	return true
}

func copyHeaderPairs(src [][2]string) [][2]string {
	if len(src) == 0 {
		return nil
	}
	out := make([][2]string, len(src))
	copy(out, src)
	return out
}

func clearFlowResponseFields(f *Flow) {
	if f == nil {
		return
	}
	f.StatusCode = 0
	f.StatusText = ""
	f.RespHeaders = nil
	f.RespBody = ""
	f.RespBodyBase64 = ""
	f.RespBodySize = 0
	f.RespSize = 0
	f.RespBodyKept = 0
	f.RespBodyOmitted = ""
	f.RespBodyFile = ""
	f.RespBodyFileSize = 0
	f.RespBodyFileCapped = false
	f.RespTruncated = false
}

func restoreRespFromSnapshot(f *Flow, snap *RespSnapshot) {
	if f == nil || snap == nil {
		return
	}
	f.StatusCode = snap.StatusCode
	f.StatusText = snap.StatusText
	f.RespHeaders = copyHeaderPairs(snap.Headers)
	f.RespBody = snap.Body
	f.RespBodyBase64 = snap.BodyBase64
	f.RespBodySize = snap.BodySize
	f.RespSize = snap.BodySize
	f.RespBodyKept = snap.BodyKept
	f.RespBodyOmitted = snap.BodyOmitted
	f.RespBodyFile = snap.BodyFile
	f.RespBodyFileSize = snap.BodyFileSize
	f.RespBodyFileCapped = snap.BodyFileCapped
	f.RespTruncated = snap.Truncated
	f.RespContentType = snap.ContentType
}

// captureRespSnapshot 完整捕获当前响应（大正文在 spool 启用时落盘，避免截断丢数据）。
func (s *Server) captureRespSnapshot(f *Flow, resp *http.Response, body *[]byte) *RespSnapshot {
	snap := &RespSnapshot{}
	if resp != nil {
		snap.StatusCode = resp.StatusCode
		snap.StatusText = cleanStatusText(resp.StatusCode, resp.Status)
		snap.Headers = headersToSlice(cloneHeader(resp.Header))
		snap.ContentType = resp.Header.Get("Content-Type")
	} else if f != nil {
		snap.StatusCode = f.StatusCode
		snap.StatusText = f.StatusText
		snap.Headers = copyHeaderPairs(f.RespHeaders)
		snap.ContentType = f.RespContentType
	}
	if body != nil {
		raw := *body
		snap.BodySize = len(raw)
		snap.BodyKept = int64(len(raw))
		if int64(len(raw)) > s.maxBodyCapture && s.spool != nil && s.spool.Enabled() && f != nil && f.ID != "" {
			if name, sz, capped, ok := s.storeRespSnapshotBody(f.ID, spoolRespOrigSuffix, raw); ok {
				snap.BodyFile = name
				snap.BodyFileSize = sz
				snap.BodyFileCapped = capped
			}
		}
		if snap.BodyFile == "" {
			snap.Body = printable(raw)
			if strings.Contains(strings.ToLower(snap.ContentType), "multipart/") ||
				!utf8.Valid(raw) || isBinaryProtoContentType(snap.ContentType) {
				snap.BodyBase64 = base64.StdEncoding.EncodeToString(raw)
			}
		}
	} else if f != nil {
		snap.Body = f.RespBody
		snap.BodyBase64 = f.RespBodyBase64
		snap.BodySize = f.RespBodySize
		snap.BodyKept = f.RespBodyKept
		snap.BodyOmitted = f.RespBodyOmitted
		snap.BodyFile = f.RespBodyFile
		snap.BodyFileSize = f.RespBodyFileSize
		snap.BodyFileCapped = f.RespBodyFileCapped
		snap.Truncated = f.RespTruncated
	}
	return snap
}

// ---------- 应用用户编辑 ----------

func headerPairsEqual(a, b [][2]string, skipContentLength bool) bool {
	norm := func(src [][2]string) [][2]string {
		out := make([][2]string, 0, len(src))
		for _, kv := range src {
			if strings.TrimSpace(kv[0]) == "" {
				continue
			}
			if skipContentLength && strings.EqualFold(kv[0], "Content-Length") {
				continue
			}
			out = append(out, kv)
		}
		return out
	}
	na, nb := norm(a), norm(b)
	if len(na) != len(nb) {
		return false
	}
	for i := range na {
		if na[i][0] != nb[i][0] || na[i][1] != nb[i][1] {
			return false
		}
	}
	return true
}

// applyRequestEdits 把用户在执行器里做的修改写回请求对象，并返回是否实际改写了任意字段。
//
// 起三处语义变化：
// 1. 改头同时写 req.Header —— 出站头是从 req.Header 复制来的，只写 f.ReqHeaders 等于没改；
// 2. 正文可以来自「换图/换文件」登记的替换字节（pendingBodies），不再只有文本一条通道；
// 3. 改过正文就重算 Content-Length（含 req.ContentLength），否则上游会一直等剩下的字节。
func (s *Server) applyRequestEdits(id string, f *Flow, req *http.Request, body *[]byte, act *BreakpointAction) bool {
	// ：真正放行（且带上了用户修改）时，清掉「草稿已改但未生效」标记 ——
	// 从这一刻起这些内容**就是**客户端收到的东西，不再是「仅供查看的草稿」。
	if act.NoEdits {
		return false // 「继续」= 原样放行：连换过的图片/文件也不应用
	}
	modified := false
	f.BreakpointDraftDirty = false
	if act.Method != "" && act.Method != f.Method {
		f.Method = act.Method
		req.Method = act.Method
		modified = true
	}
	if act.URL != "" && act.URL != f.URL {
		if u, err := url.Parse(act.URL); err == nil {
			f.URL = act.URL
			if u.Host != "" {
				f.Host = u.Host
			}
			f.Scheme = u.Scheme
			f.Path = u.Path
			modified = true
		} else {
			log.Printf("断点：用户填写的 URL 无法解析，已忽略 (%q)", act.URL)
		}
	}
	if len(act.ReqHeaders) > 0 && !headerPairsEqual(f.ReqHeaders, act.ReqHeaders, false) {
		nh := make(http.Header, len(act.ReqHeaders))
		for _, kv := range act.ReqHeaders {
			if strings.TrimSpace(kv[0]) == "" {
				continue
			}
			nh.Add(kv[0], kv[1])
		}
		f.ReqHeaders = headersToSlice(cloneHeader(nh))
		req.Header = nh // 出站头以 req.Header 为准（各转发路径都是 cloneHeader(r.Header)）
		modified = true
	}
	if body == nil {
		return modified
	}

	var next []byte
	changed := false
	if act.ReqBody != nil {
		cand := []byte(*act.ReqBody)
		if string(cand) != string(*body) {
			next = cand
			changed = true
		}
	} else if nb, newCT, ok, err := s.buildEditedBody(id, bpSideReq, *body); err != nil {
		log.Printf("断点：正文重组失败，已按原样放行 (%v)", err)
	} else if ok {
		next, changed = nb, true
		if newCT != "" {
			req.Header.Set("Content-Type", newCT)
		}
	}
	if !changed {
		return modified
	}
	modified = true
	// 文本编辑与替换字节都是「解码后」的内容：原报文若声明了 Content-Encoding 必须去掉，
	// 否则上游会拿它再解一次（表现为 400 / 乱码）。
	req.Header.Del("Content-Encoding")
	*body = next
	f.ReqBody = printable(next)
	f.ReqBodySize = len(next)
	f.ReqSize = len(next)
	if strings.Contains(strings.ToLower(req.Header.Get("Content-Type")), "multipart/") {
		// 详情页的 multipart 预览读的就是这个字段，不更新会继续显示改动前的图。
		f.ReqBodyBase64 = base64.StdEncoding.EncodeToString(next)
		f.ReqBodyRawB64 = ""
	} else if !utf8.Valid(next) || isBinaryProtoContentType(req.Header.Get("Content-Type")) {
		b64 := base64.StdEncoding.EncodeToString(next)
		f.ReqBodyRawB64 = b64
		f.ReqBodyBase64 = b64
	} else {
		// 正文已改写，清空旧的原始 base64，避免后续解码读回修改前的数据。
		f.ReqBodyRawB64 = ""
		f.ReqBodyBase64 = ""
	}
	setHeaderPair(&f.ReqHeaders, "Content-Length", strconv.Itoa(len(next)))
	req.Header.Set("Content-Length", strconv.Itoa(len(next)))
	req.ContentLength = int64(len(next))
	return modified
}

// applyResponseEdits 把用户在执行器里做的修改写回响应对象，并返回是否实际改写了任意字段。
func (s *Server) applyResponseEdits(id string, f *Flow, resp *http.Response, body *[]byte, act *BreakpointAction) bool {
	if resp == nil {
		return false
	}
	if act.NoEdits {
		return false // 「继续」= 原样放行（同 applyRequestEdits）
	}
	modified := false
	// 同 applyRequestEdits：真正改报文时清除草稿标记（见该处说明）
	f.BreakpointDraftDirty = false
	if act.StatusCode >= 100 && act.StatusCode <= 599 {
		text := act.StatusText
		if text == "" {
			text = http.StatusText(act.StatusCode)
		}
		clean := cleanStatusText(act.StatusCode, fmt.Sprintf("%d %s", act.StatusCode, text))
		if act.StatusCode != resp.StatusCode || (act.StatusText != "" && clean != f.StatusText) {
			modified = true
		}
		resp.StatusCode = act.StatusCode
		resp.Status = fmt.Sprintf("%d %s", act.StatusCode, text)
		f.StatusCode = act.StatusCode
		f.StatusText = clean
	}
	if len(act.RespHeaders) > 0 && !headerPairsEqual(f.RespHeaders, act.RespHeaders, true) {
		nh := make(http.Header, len(act.RespHeaders))
		for _, kv := range act.RespHeaders {
			if strings.TrimSpace(kv[0]) == "" {
				continue
			}
			// Content-Length 不采纳用户值：由调用方按实际 body 长度重算，
			// 否则长度与报文不符，客户端会读挂或截断（同「替换响应」的处理）。
			if strings.EqualFold(kv[0], "Content-Length") {
				continue
			}
			nh.Add(kv[0], kv[1])
		}
		for k := range resp.Header {
			delete(resp.Header, k)
		}
		for k, vs := range nh {
			for _, v := range vs {
				resp.Header.Add(k, v)
			}
		}
		f.RespHeaders = headersToSlice(cloneHeader(resp.Header))
		modified = true
	}
	if body == nil {
		return modified
	}

	var next []byte
	changed := false
	if act.RespBody != nil {
		cand := []byte(*act.RespBody)
		if string(cand) != string(*body) {
			next = cand
			changed = true
		}
	} else if nb, newCT, ok, err := s.buildEditedBody(id, bpSideResp, *body); err != nil {
		log.Printf("断点：响应正文重组失败，已按原样放行 (%v)", err)
	} else if ok {
		next, changed = nb, true
		if newCT != "" {
			resp.Header.Set("Content-Type", newCT)
		}
	}
	if !changed {
		return modified
	}
	modified = true
	// 正文已改写为明文或新字节，移除旧的编码头与落盘元数据，避免详情页读回修改前的内容。
	resp.Header.Del("Content-Encoding")
	f.RespHeaders = deleteHeader(f.RespHeaders, "Content-Encoding")
	f.RespBodyFile = ""
	f.RespBodyFileSize = 0
	f.RespBodyFileCapped = false
	f.RespBodyOmitted = ""
	f.RespTruncated = false
	*body = next
	f.RespBody = printable(next)
	f.RespBodySize = len(next)
	f.RespBodyKept = int64(len(next))
	f.RespSize = len(next)
	if strings.Contains(strings.ToLower(resp.Header.Get("Content-Type")), "multipart/") ||
		!utf8.Valid(next) || isBinaryProtoContentType(resp.Header.Get("Content-Type")) {
		f.RespBodyBase64 = base64.StdEncoding.EncodeToString(next)
	} else {
		// 正文已改写，清空旧的原始 base64，避免后续解码读回修改前的数据。
		f.RespBodyBase64 = ""
	}
	// Content-Length 由调用方（写回客户端之前）按最终字节重算，这里不动头。
	return modified
}

// ---------- 小工具 ----------

// hasBreakpointRule 判断是否有「命中当前流的断点」在指定阶段生效。
// 用于决定响应体是否必须整读（响应断点要能编辑体，就不能流式转发）。
func (s *Server) hasBreakpointRule(f *Flow, phase string) bool {
	return s.matchBreakpoint(f, phase) != nil
}

// headerValue 从 [][2]string 形式的头里取第一个值（不区分大小写）。
func headerValue(hs [][2]string, name string) string {
	for _, kv := range hs {
		if strings.EqualFold(kv[0], name) {
			return kv[1]
		}
	}
	return ""
}

// deleteHeader 从 [][2]string 形式的头里删掉指定名字的全部条目。
func deleteHeader(hs [][2]string, name string) [][2]string {
	out := hs[:0]
	for _, kv := range hs {
		if !strings.EqualFold(kv[0], name) {
			out = append(out, kv)
		}
	}
	return out
}

// setHeaderPair 把某个头设成唯一一条（先删同名再追加），用于 Content-Length 这类单值头。
func setHeaderPair(hs *[][2]string, name, value string) {
	if hs == nil {
		return
	}
	out := deleteHeader(*hs, name)
	*hs = append(out, [2]string{name, value})
}

// cloneHeaderFromSlice 把 [][2]string 还原成 http.Header（保留重复头）。
func cloneHeaderFromSlice(hs [][2]string) http.Header {
	h := make(http.Header, len(hs))
	for _, kv := range hs {
		if strings.TrimSpace(kv[0]) == "" {
			continue
		}
		h.Add(kv[0], kv[1])
	}
	return h
}

// bodyTypeOf 猜测体的展示类型，供执行器的类型下拉预选。
// 只看内容特征，不追求精确 —— 用户随时可以手动改下拉。
func bodyTypeOf(body, contentType string) string {
	if body == "" {
		return "none"
	}
	ct := strings.ToLower(contentType)
	if strings.Contains(ct, "json") || strings.HasPrefix(strings.TrimSpace(body), "{") ||
		strings.HasPrefix(strings.TrimSpace(body), "[") {
		return "json"
	}
	return "text"
}

// ParseBreakpointStore 解析前端提交的断点配置（供 uisrv 复用）。
func ParseBreakpointStore(data []byte) (*BreakpointStore, error) {
	var st BreakpointStore
	if err := json.Unmarshal(data, &st); err != nil {
		return nil, err
	}
	return &st, nil
}
