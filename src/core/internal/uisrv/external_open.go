package uisrv

import (
	"net/http"
	"strings"
	"sync"
)

// externalOpenEvent 是由桌面壳（CLI / Named Pipe / macOS OpenFile / Unix Socket）提交、
// 经 SSE 或冷启动首屏轮询消费的外部文件打开请求。
type externalOpenEvent struct {
	Paths []string `json:"paths"`
}

var (
	extOpenMu            sync.Mutex
	extOpenPending       []string
	extOpenSubs          map[chan externalOpenEvent]struct{}
	suppressAutoDebugRef int
)

// SuppressAutoDebugOnNextLaunch 标记本次冷启动由外部文件触发，抑制自动抓包。
func SuppressAutoDebugOnNextLaunch() {
	extOpenMu.Lock()
	suppressAutoDebugRef++
	extOpenMu.Unlock()
}

// ConsumeSuppressAutoDebug 消费并返回本次启动是否应抑制自动抓包。
func ConsumeSuppressAutoDebug() bool {
	extOpenMu.Lock()
	defer extOpenMu.Unlock()
	if suppressAutoDebugRef > 0 {
		suppressAutoDebugRef--
		return true
	}
	return false
}

// EnqueueExternalOpenFiles 把外部传入的文件路径送往前端：
// 若当前已有活跃 SSE 订阅者，直接推送 open-file 事件，不再重复写入待打开队列（防止重复消费）；
// 若尚无订阅者（冷启动或前端未建连），暂存进 pending 队列由 GET /api/import/open-pending 一次取走。
func EnqueueExternalOpenFiles(paths []string) {
	cleaned := make([]string, 0, len(paths))
	seen := make(map[string]struct{}, len(paths))
	for _, p := range paths {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		if _, dup := seen[p]; dup {
			continue
		}
		seen[p] = struct{}{}
		cleaned = append(cleaned, p)
	}
	if len(cleaned) == 0 {
		return
	}

	extOpenMu.Lock()
	subs := make([]chan externalOpenEvent, 0, len(extOpenSubs))
	for ch := range extOpenSubs {
		subs = append(subs, ch)
	}
	if len(subs) == 0 {
		extOpenPending = appendUniquePathsLocked(extOpenPending, cleaned)
		extOpenMu.Unlock()
		return
	}
	extOpenMu.Unlock()

	ev := externalOpenEvent{Paths: append([]string(nil), cleaned...)}
	delivered := false
	for _, ch := range subs {
		select {
		case ch <- ev:
			delivered = true
		default:
		}
	}
	if !delivered {
		extOpenMu.Lock()
		extOpenPending = appendUniquePathsLocked(extOpenPending, cleaned)
		extOpenMu.Unlock()
	}
}

func appendUniquePathsLocked(dst, add []string) []string {
	existing := make(map[string]struct{}, len(dst))
	for _, p := range dst {
		existing[p] = struct{}{}
	}
	for _, p := range add {
		if _, ok := existing[p]; ok {
			continue
		}
		existing[p] = struct{}{}
		dst = append(dst, p)
	}
	return dst
}

// DrainExternalOpenFiles 取出并清空当前待打开的外部文件路径队列。
func DrainExternalOpenFiles() []string {
	extOpenMu.Lock()
	defer extOpenMu.Unlock()
	if len(extOpenPending) == 0 {
		return nil
	}
	out := append([]string(nil), extOpenPending...)
	extOpenPending = nil
	return out
}

func subscribeExternalOpen() chan externalOpenEvent {
	ch := make(chan externalOpenEvent, 16)
	extOpenMu.Lock()
	if extOpenSubs == nil {
		extOpenSubs = make(map[chan externalOpenEvent]struct{})
	}
	extOpenSubs[ch] = struct{}{}
	extOpenMu.Unlock()
	return ch
}

func unsubscribeExternalOpen(ch chan externalOpenEvent) {
	extOpenMu.Lock()
	if extOpenSubs != nil {
		delete(extOpenSubs, ch)
	}
	extOpenMu.Unlock()
	close(ch)
}

func (a *Server) handleExternalOpenPending(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "method not allowed"})
		return
	}
	paths := DrainExternalOpenFiles()
	if paths == nil {
		paths = []string{}
	}
	suppressed := a.autoDebugSuppressed.Swap(false)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":                  true,
		"paths":               paths,
		"autoDebugSuppressed": suppressed,
	})
}
