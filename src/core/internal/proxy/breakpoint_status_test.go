package proxy

import (
	"net/http"
	"testing"
	"time"
)

func newTestBpServer(rule *Breakpoint) *Server {
	s := New(":0", nil)
	s.SetBreakpointTimeoutSec(5)
	s.SetBreakpoints(&BreakpointStore{
		Enabled: true,
		Items:   []*Breakpoint{rule},
	})
	return s
}

func TestBreakpointStatus_PendingHookAndModifiedVsPassthrough(t *testing.T) {
	rule := &Breakpoint{
		ID:         "bp-1",
		Name:       "测试断点",
		Enabled:    true,
		URLPattern: "example.com",
		OnRequest:  true,
		OnResponse: true,
	}
	s := newTestBpServer(rule)

	hookCh := make(chan struct {
		phase, flowID, ruleName string
		count                   int
	}, 4)
	s.SetBreakpointPendingHook(func(phase string, count int, flowID, ruleName string) {
		hookCh <- struct {
			phase, flowID, ruleName string
			count                   int
		}{phase, flowID, ruleName, count}
	})

	f := &Flow{
		ID:         "f-bp-1",
		Method:     "GET",
		URL:        "http://example.com/a",
		Host:       "example.com",
		ReqHeaders: [][2]string{{"X-A", "1"}},
	}
	req, _ := http.NewRequest("GET", f.URL, nil)
	req.Header.Set("X-A", "1")
	body := []byte("hello")

	done := make(chan bool, 1)
	go func() {
		done <- s.awaitRequestBreakpoint(f, req, &body, true)
	}()

	select {
	case ev := <-hookCh:
		if ev.phase != phaseRequest || ev.count != 1 || ev.flowID != f.ID {
			t.Fatalf("unexpected hook event: %+v", ev)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("pending hook not triggered")
	}

	pends := s.Pendings()
	if len(pends) != 1 {
		t.Fatalf("expected 1 pending, got %d", len(pends))
	}
	if got := f.InterceptorHits[0].ReqStatus; got != BpStatusPending {
		t.Fatalf("expected pending status, got %q", got)
	}

	// 提交未改动内容 → 应记为 passthrough
	sameBody := "hello"
	s.ResolvePending(pends[0].ID, &BreakpointAction{
		Action:     "resume",
		Method:     "GET",
		URL:        f.URL,
		ReqHeaders: [][2]string{{"X-A", "1"}},
		ReqBody:    &sameBody,
	})
	if ok := <-done; !ok {
		t.Fatal("expected request resumed")
	}
	if got := f.InterceptorHits[0].ReqStatus; got != BpStatusPassthrough {
		t.Fatalf("expected passthrough for unchanged resume, got %q", got)
	}

	// 同规则响应阶段：实际改写状态码 → modified
	resp := &http.Response{
		StatusCode: 200,
		Status:     "200 OK",
		Header:     http.Header{"Content-Type": {"text/plain"}},
	}
	respBody := []byte("ok")
	doneResp := make(chan bool, 1)
	go func() {
		doneResp <- s.awaitResponseBreakpoint(f, resp, &respBody)
	}()

	<-hookCh
	pends = s.Pendings()
	if len(pends) != 1 {
		t.Fatalf("expected 1 resp pending, got %d", len(pends))
	}
	s.ResolvePending(pends[0].ID, &BreakpointAction{
		Action:     "resume",
		StatusCode: 201,
	})
	if ok := <-doneResp; !ok {
		t.Fatal("expected response resumed")
	}
	if len(f.InterceptorHits) != 1 {
		t.Fatalf("expected single merged hit entry, got %d", len(f.InterceptorHits))
	}
	hit := f.InterceptorHits[0]
	if hit.ReqStatus != BpStatusPassthrough || hit.RespStatus != BpStatusModified {
		t.Fatalf("expected req=passthrough resp=modified, got req=%q resp=%q", hit.ReqStatus, hit.RespStatus)
	}

	cp := cloneFlow(f)
	if cp.InterceptorHits[0].RespStatus != BpStatusModified {
		t.Fatalf("cloneFlow did not copy RespStatus: %+v", cp.InterceptorHits[0])
	}
}

func TestBreakpointStatus_BypassedAndHeadersOnlyTimeoutDirty(t *testing.T) {
	rule := &Breakpoint{
		ID:         "bp-2",
		Name:       "复杂场景",
		Enabled:    true,
		URLPattern: "example.com",
		OnRequest:  true,
		OnResponse: true,
	}
	s := newTestBpServer(rule)
	s.bpTimeoutMs.Store(80)

	f := &Flow{
		ID:     "f-bp-2",
		Method: "POST",
		URL:    "http://example.com/upload",
		Host:   "example.com",
	}
	req, _ := http.NewRequest("POST", f.URL, nil)
	body := []byte("x")

	if !s.awaitRequestBreakpoint(f, req, &body, false) {
		t.Fatal("uneditable request should be bypassed and allowed")
	}
	hit := f.InterceptorHits[0]
	if hit.ReqStatus != BpStatusBypassed || hit.ReqStatusNote != BpNoteBodyLimit {
		t.Fatalf("expected req bypassed/body_limit, got %q/%q", hit.ReqStatus, hit.ReqStatusNote)
	}

	resp := &http.Response{
		StatusCode: 200,
		Status:     "200 OK",
		Header:     http.Header{},
	}
	f.BreakpointDraftDirty = true
	if !s.awaitResponseBreakpoint(f, resp, nil) {
		t.Fatal("timeout response should be forwarded")
	}
	hit = f.InterceptorHits[0]
	wantNote := BpNoteHeadersOnly + "," + BpNoteDraftDirty
	if hit.RespStatus != BpStatusTimeout || hit.RespStatusNote != wantNote {
		t.Fatalf("expected resp timeout/%q, got %q/%q", wantNote, hit.RespStatus, hit.RespStatusNote)
	}
}
