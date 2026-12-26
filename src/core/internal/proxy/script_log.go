package proxy

import (
	"sync"
	"time"
)

const (
	scriptLogCap      = 500
	scriptLogSubBuf   = 64
	scriptLogDefLimit = 200
)

// ScriptLogEntry records one script execution (live traffic or dry-run).
type ScriptLogEntry struct {
	ID         int64    `json:"id"`
	TimeMs     int64    `json:"timeMs"`
	RuleID     string   `json:"ruleId"`
	RuleName   string   `json:"ruleName,omitempty"`
	Script     string   `json:"script,omitempty"`
	FlowID     string   `json:"flowId,omitempty"`
	Phase      string   `json:"phase"` // "request" | "response" | "dryrun"
	Method     string   `json:"method,omitempty"`
	URL        string   `json:"url,omitempty"`
	DurationMs int64    `json:"durationMs"`
	Action     string   `json:"action"` // "modified" | "mock" | "killed" | "noop" | "error"
	Logs       []string `json:"logs,omitempty"`
	Error      string   `json:"error,omitempty"`
	DryRun     bool     `json:"dryRun,omitempty"`
}

type scriptLogHub struct {
	mu     sync.Mutex
	nextID int64
	buf    []ScriptLogEntry
	subs   map[chan ScriptLogEntry]struct{}
}

func newScriptLogHub() *scriptLogHub {
	return &scriptLogHub{
		buf:  make([]ScriptLogEntry, 0, 64),
		subs: make(map[chan ScriptLogEntry]struct{}),
	}
}

func cloneScriptLogEntry(e ScriptLogEntry) ScriptLogEntry {
	if len(e.Logs) > 0 {
		e.Logs = append([]string(nil), e.Logs...)
	}
	return e
}

func (h *scriptLogHub) append(e ScriptLogEntry) {
	if h == nil {
		return
	}
	if e.TimeMs == 0 {
		e.TimeMs = time.Now().UnixMilli()
	}
	e = cloneScriptLogEntry(e)

	h.mu.Lock()
	h.nextID++
	e.ID = h.nextID
	if len(h.buf) >= scriptLogCap {
		copy(h.buf, h.buf[1:])
		h.buf[len(h.buf)-1] = e
	} else {
		h.buf = append(h.buf, e)
	}
	for ch := range h.subs {
		cp := cloneScriptLogEntry(e)
		select {
		case ch <- cp:
		default:
			// Slow subscriber: drop oldest buffered item if possible, then enqueue newest.
			select {
			case <-ch:
			default:
			}
			select {
			case ch <- cp:
			default:
			}
		}
	}
	h.mu.Unlock()
}

func (h *scriptLogHub) list(ruleID string, limit int) []ScriptLogEntry {
	if h == nil {
		return []ScriptLogEntry{}
	}
	if limit <= 0 || limit > scriptLogCap {
		limit = scriptLogDefLimit
	}
	h.mu.Lock()
	defer h.mu.Unlock()

	var matched []ScriptLogEntry
	for _, e := range h.buf {
		if ruleID != "" && e.RuleID != ruleID {
			continue
		}
		matched = append(matched, cloneScriptLogEntry(e))
	}
	if len(matched) == 0 {
		return []ScriptLogEntry{}
	}
	if len(matched) > limit {
		matched = matched[len(matched)-limit:]
	}
	return matched
}

func (h *scriptLogHub) clear(ruleID string) {
	if h == nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if ruleID == "" {
		h.buf = h.buf[:0]
		return
	}
	dst := h.buf[:0]
	for _, e := range h.buf {
		if e.RuleID != ruleID {
			dst = append(dst, e)
		}
	}
	h.buf = dst
}

func (h *scriptLogHub) subscribe() (<-chan ScriptLogEntry, func()) {
	ch := make(chan ScriptLogEntry, scriptLogSubBuf)
	h.mu.Lock()
	h.subs[ch] = struct{}{}
	h.mu.Unlock()

	var once sync.Once
	unsub := func() {
		once.Do(func() {
			h.mu.Lock()
			if _, ok := h.subs[ch]; ok {
				delete(h.subs, ch)
				close(ch)
			}
			h.mu.Unlock()
		})
	}
	return ch, unsub
}

func (s *Server) ensureScriptLogHub() *scriptLogHub {
	s.scriptLogOnce.Do(func() {
		s.scriptLogs = newScriptLogHub()
	})
	return s.scriptLogs
}

func (s *Server) recordScriptLog(e ScriptLogEntry) {
	s.ensureScriptLogHub().append(e)
}

// ScriptLogs returns script execution logs (oldest to newest), optionally filtered by ruleID.
func (s *Server) ScriptLogs(ruleID string, limit int) []ScriptLogEntry {
	return s.ensureScriptLogHub().list(ruleID, limit)
}

// ClearScriptLogs clears script execution logs (all when ruleID is empty, or only that rule's).
func (s *Server) ClearScriptLogs(ruleID string) {
	s.ensureScriptLogHub().clear(ruleID)
}

// SubscribeScriptLogs subscribes to live script execution log entries.
func (s *Server) SubscribeScriptLogs() (<-chan ScriptLogEntry, func()) {
	return s.ensureScriptLogHub().subscribe()
}
