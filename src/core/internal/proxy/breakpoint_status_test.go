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

func TestBreakpointResponseClientFirstSemantics(t *testing.T) {
	s := newTestBpServer(&Breakpoint{
		ID:         "bp-resp-cf",
		Name:       "resp-cf",
		Enabled:    true,
		URLPattern: "example.com/cf",
		OnResponse: true,
	})
	s.SetBreakpointTimeoutSec(1)

	// 1. 修改并放行：保留原始响应快照、清理旧落盘元数据与编码头、RespRev 递增
	fMod := &Flow{
		ID:               "f-cf-mod",
		Method:           "GET",
		URL:              "http://example.com/cf/mod",
		Host:             "example.com",
		RespBodyFile:     "old.bin",
		RespBodyFileSize: 123,
		RespTruncated:    true,
		RespBodyOmitted:  "too_large",
	}
	s.publish(fMod)
	respMod := &http.Response{
		StatusCode: 200,
		Status:     "200 OK",
		Header:     http.Header{"Content-Type": {"application/json"}, "Content-Encoding": {"gzip"}},
	}
	bodyMod := []byte(`{"ok":1}`)
	doneMod := make(chan bool, 1)
	go func() {
		doneMod <- s.awaitResponseBreakpoint(fMod, respMod, &bodyMod)
	}()

	var pendID string
	for i := 0; i < 40; i++ {
		if ps := s.Pendings(); len(ps) > 0 {
			pendID = ps[0].ID
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if pendID == "" {
		t.Fatal("expected pending response breakpoint")
	}
	// 挂起期间主视图不应提前暴露已完成响应
	if fMod.StatusCode != 0 || fMod.RespBody != "" {
		t.Fatalf("pending flow should hide unfinished response, got status=%d body=%q", fMod.StatusCode, fMod.RespBody)
	}
	newBody := `{"ok":0}`
	if !s.ResolvePending(pendID, &BreakpointAction{Action: "resume", RespBody: &newBody}) {
		t.Fatal("resolve failed")
	}
	if !<-doneMod {
		t.Fatal("modified response should continue")
	}
	if fMod.RespBody != newBody || fMod.RespOrig == nil || fMod.RespOrig.Body != `{"ok":1}` {
		t.Fatalf("expected actual=%q orig=%q, got actual=%q orig=%+v", newBody, `{"ok":1}`, fMod.RespBody, fMod.RespOrig)
	}
	if fMod.RespBodyFile != "" || fMod.RespTruncated || fMod.RespBodyOmitted != "" {
		t.Fatalf("stale resp metadata should be cleared, file=%q trunc=%v omitted=%q", fMod.RespBodyFile, fMod.RespTruncated, fMod.RespBodyOmitted)
	}
	if respMod.Header.Get("Content-Encoding") != "" {
		t.Fatalf("expected Content-Encoding cleared, got %q", respMod.Header.Get("Content-Encoding"))
	}
	if fMod.RespRev == 0 {
		t.Fatal("expected RespRev incremented after modification")
	}

	// 2. 超时自动放行 + draft-sync：主视图恢复真实发出的原始响应，草稿独立保留在 RespDraft
	fTo := &Flow{
		ID:     "f-cf-timeout",
		Method: "GET",
		URL:    "http://example.com/cf/timeout",
		Host:   "example.com",
	}
	s.publish(fTo)
	respTo := &http.Response{
		StatusCode: 201,
		Status:     "201 Created",
		Header:     http.Header{"Content-Type": {"text/plain"}},
	}
	bodyTo := []byte("origin-body")
	doneTo := make(chan bool, 1)
	go func() {
		doneTo <- s.awaitResponseBreakpoint(fTo, respTo, &bodyTo)
	}()

	pendID = ""
	for i := 0; i < 40; i++ {
		if ps := s.Pendings(); len(ps) > 0 {
			pendID = ps[0].ID
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if pendID == "" {
		t.Fatal("expected pending timeout breakpoint")
	}
	draftBody := "unsent-draft"
	if !s.SyncPendingDraft(pendID, &BreakpointAction{StatusCode: 500, RespBody: &draftBody}) {
		t.Fatal("SyncPendingDraft failed")
	}
	if !<-doneTo {
		t.Fatal("timeout response should forward original")
	}
	if fTo.StatusCode != 201 || fTo.RespBody != "origin-body" {
		t.Fatalf("timeout main view should keep original response, got %d %q", fTo.StatusCode, fTo.RespBody)
	}
	if fTo.RespDraft == nil || fTo.RespDraft.StatusCode != 500 || fTo.RespDraft.Body != draftBody {
		t.Fatalf("expected unsent draft preserved in RespDraft, got %+v", fTo.RespDraft)
	}
	if fTo.RespOrig != nil {
		t.Fatalf("expected RespOrig cleared when main view already holds original response")
	}

	// 3. 中止（abort）：主视图清空并标记错误，原始响应保留在 RespOrig
	fAb := &Flow{
		ID:     "f-cf-abort",
		Method: "GET",
		URL:    "http://example.com/cf/abort",
		Host:   "example.com",
	}
	s.publish(fAb)
	respAb := &http.Response{
		StatusCode: 200,
		Status:     "200 OK",
		Header:     http.Header{"Content-Type": {"text/plain"}},
	}
	bodyAb := []byte("upstream-before-abort")
	doneAb := make(chan bool, 1)
	go func() {
		doneAb <- s.awaitResponseBreakpoint(fAb, respAb, &bodyAb)
	}()

	pendID = ""
	for i := 0; i < 40; i++ {
		if ps := s.Pendings(); len(ps) > 0 {
			pendID = ps[0].ID
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if pendID == "" {
		t.Fatal("expected pending abort breakpoint")
	}
	if !s.ResolvePending(pendID, &BreakpointAction{Action: "abort"}) {
		t.Fatal("abort resolve failed")
	}
	if <-doneAb {
		t.Fatal("abort should return false")
	}
	if fAb.StatusCode != 0 || fAb.RespBody != "" || fAb.Error != "断点中止" {
		t.Fatalf("abort main view should clear response, got status=%d body=%q err=%q", fAb.StatusCode, fAb.RespBody, fAb.Error)
	}
	if fAb.RespOrig == nil || fAb.RespOrig.Body != "upstream-before-abort" {
		t.Fatalf("expected upstream response preserved in RespOrig, got %+v", fAb.RespOrig)
	}
}
