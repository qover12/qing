package proxy

import (
	"crypto/tls"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"qing/core/internal/certmgr"
)

func newDirectTestProxy(t *testing.T) *Server {
	t.Helper()
	dir := t.TempDir()
	cm, err := certmgr.NewManager(dir)
	if err != nil {
		t.Fatalf("new certmgr: %v", err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen free port: %v", err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()

	s := New(addr, cm)
	s.SetAutoDecrypt(true)
	go func() { _ = s.StartAt(addr) }()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		c, derr := net.DialTimeout("tcp", addr, 50*time.Millisecond)
		if derr == nil {
			_ = c.Close()
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Cleanup(func() { s.Stop() })
	return s
}

func newDirectTestClient(t *testing.T, proxyAddr string) *http.Client {
	t.Helper()
	pu, err := url.Parse("http://" + proxyAddr)
	if err != nil {
		t.Fatalf("parse proxy url: %v", err)
	}
	return &http.Client{
		Timeout: 5 * time.Second,
		Transport: &http.Transport{
			Proxy:           http.ProxyURL(pu),
			TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
		},
	}
}

func waitForDirectFlow(t *testing.T, s *Server, pred func(*Flow) bool, timeout time.Duration) *Flow {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		for _, f := range s.Flows() {
			if pred(f) {
				if full := s.FlowByID(f.ID); full != nil {
					return full
				}
				return f
			}
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("timeout waiting for matching flow (total=%d)", len(s.Flows()))
	return nil
}

func TestFilterNeedsResponse(t *testing.T) {
	cases := []struct {
		expr string
		want bool
	}{
		{expr: "", want: false},
		{expr: "~m GET && ~u /api/", want: false},
		{expr: "~d example.com && ~h req:Authorization", want: false},
		{expr: "~s 200", want: true},
		{expr: "~m GET && ~s 2xx", want: true},
		{expr: "~h X-Trace", want: true},
		{expr: "~h resp:X-Trace", want: true},
		{expr: "~c application/json", want: true},
		{expr: "!(~s 404)", want: true},
		{expr: "~m GET || ~h resp:Set-Cookie", want: true},
	}
	for _, tc := range cases {
		t.Run(tc.expr, func(t *testing.T) {
			if got := filterNeedsResponse(tc.expr); got != tc.want {
				t.Fatalf("filterNeedsResponse(%q) = %v, want %v", tc.expr, got, tc.want)
			}
		})
	}
}

func TestInferDirectContentType(t *testing.T) {
	cases := []struct {
		name      string
		body      string
		bodyType  string
		bodyValue string
		want      string
	}{
		{name: "empty", body: "", bodyType: "empty", want: ""},
		{name: "dynamic", body: `{"ok":true}`, bodyType: "dynamic", want: "application/json; charset=utf-8"},
		{name: "json", body: `  {"a": 1} `, bodyType: "text", want: "application/json; charset=utf-8"},
		{name: "html", body: "<!doctype html><html><body>hi</body></html>", bodyType: "text", want: "text/html; charset=utf-8"},
		{name: "xml", body: "<?xml version=\"1.0\"?><r/>", bodyType: "text", want: "application/xml; charset=utf-8"},
		{name: "plain", body: "hello world", bodyType: "text", want: "text/plain; charset=utf-8"},
		{name: "file_json", body: `{}`, bodyType: "file", bodyValue: "mock.json", want: "application/json"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := inferDirectContentType([]byte(tc.body), tc.bodyType, tc.bodyValue)
			if tc.want == "" {
				if got != "" {
					t.Fatalf("got %q, want empty", got)
				}
				return
			}
			if !strings.Contains(got, tc.want) {
				t.Fatalf("got %q, want substring %q", got, tc.want)
			}
		})
	}
}

func TestDirectResponse_LocalOnly_SkipsUpstreamAndThrottle(t *testing.T) {
	var hits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		time.Sleep(500 * time.Millisecond)
		w.WriteHeader(200)
		_, _ = w.Write([]byte("from-upstream"))
	}))
	defer upstream.Close()

	s := newDirectTestProxy(t)
	s.SetThrottleConfig(&ThrottleConfig{
		Enabled: true,
		Index:   0,
		Profiles: []ThrottleProfile{{
			ID:        "slow",
			Name:      "slow",
			Host:      "*",
			Mode:      "delay",
			ReqDelay:  DelayRange{MinMs: 2000, MaxMs: 2000},
			RespDelay: DelayRange{MinMs: 2000, MaxMs: 2000},
		}},
	})
	s.SetRules([]*Rule{{
		ID:                 "dr-local",
		Enabled:            true,
		Kind:               "response",
		Type:               typeReplaceResponse,
		URLPattern:         "/direct-local",
		BodyOn:             boolPtr(true),
		BodyValue:          `{"fast":true}`,
		DirectResponse:     true,
		DirectSendUpstream: boolPtr(false),
	}})

	cli := newDirectTestClient(t, s.Addr)
	start := time.Now()
	resp, err := cli.Get(upstream.URL + "/direct-local")
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("client GET failed: %v", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)

	if elapsed > 400*time.Millisecond {
		t.Fatalf("expected instant reply, got %v", elapsed)
	}
	if resp.StatusCode != 200 {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	if got := string(body); got != `{"fast":true}` {
		t.Fatalf("body = %q", got)
	}
	if ct := resp.Header.Get("Content-Type"); !strings.Contains(ct, "application/json") {
		t.Fatalf("Content-Type = %q, want application/json", ct)
	}
	if hits.Load() != 0 {
		t.Fatalf("upstream should not be hit, got %d", hits.Load())
	}

	fl := waitForDirectFlow(t, s, func(f *Flow) bool { return strings.Contains(f.URL, "/direct-local") }, time.Second)
	if !fl.DirectResponse || fl.DirectUpstream != "local" {
		t.Fatalf("unexpected direct fields: direct=%v up=%q", fl.DirectResponse, fl.DirectUpstream)
	}
	found := false
	for _, h := range fl.InterceptorHits {
		if h.Kind == "rewrite" && h.ID == "dr-local" && h.RespStatus == RwStatusDirectLocal {
			found = true
		}
	}
	if !found {
		t.Fatalf("missing direct_local status in InterceptorHits: %+v", fl.InterceptorHits)
	}
}

func TestDirectResponse_AsyncUpstream_InstantClientAndCapturesRespOrig(t *testing.T) {
	var hits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		time.Sleep(350 * time.Millisecond)
		w.Header().Set("Content-Type", "text/plain")
		w.WriteHeader(201)
		_, _ = w.Write([]byte("real-upstream-body"))
	}))
	defer upstream.Close()

	s := newDirectTestProxy(t)
	s.SetThrottleConfig(&ThrottleConfig{
		Enabled: true,
		Index:   0,
		Profiles: []ThrottleProfile{{
			ID:        "slow",
			Name:      "slow",
			Host:      "*",
			Mode:      "delay",
			ReqDelay:  DelayRange{MinMs: 2000, MaxMs: 2000},
			RespDelay: DelayRange{MinMs: 2000, MaxMs: 2000},
		}},
	})
	s.SetRules([]*Rule{{
		ID:                 "dr-async",
		Enabled:            true,
		Kind:               "response",
		Type:               typeReplaceResponse,
		URLPattern:         "/direct-async",
		BodyOn:             boolPtr(true),
		BodyValue:          `{"instant":true}`,
		DirectResponse:     true,
		DirectSendUpstream: boolPtr(true),
	}})

	cli := newDirectTestClient(t, s.Addr)
	start := time.Now()
	resp, err := cli.Get(upstream.URL + "/direct-async")
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("client GET failed: %v", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)

	if elapsed > 250*time.Millisecond {
		t.Fatalf("expected instant reply before upstream, got %v", elapsed)
	}
	if string(body) != `{"instant":true}` {
		t.Fatalf("body = %q", string(body))
	}

	fl := waitForDirectFlow(t, s, func(f *Flow) bool {
		return strings.Contains(f.URL, "/direct-async") && f.DirectUpstream == "sent"
	}, 3*time.Second)

	if hits.Load() != 1 {
		t.Fatalf("upstream hits = %d, want 1", hits.Load())
	}
	if fl.DirectUpstreamStatus != 201 {
		t.Fatalf("DirectUpstreamStatus = %d, want 201", fl.DirectUpstreamStatus)
	}
	if fl.RespOrig == nil || fl.RespOrig.StatusCode != 201 || fl.RespOrig.Body != "real-upstream-body" {
		t.Fatalf("unexpected RespOrig: %+v", fl.RespOrig)
	}
	found := false
	for _, h := range fl.InterceptorHits {
		if h.Kind == "rewrite" && h.ID == "dr-async" && h.RespStatus == RwStatusDirectSent && h.RespStatusNote == "201" {
			found = true
		}
	}
	if !found {
		t.Fatalf("missing direct_sent hit in InterceptorHits: %+v", fl.InterceptorHits)
	}
}

func TestDirectResponse_AsyncUpstreamFailure_StillInstant(t *testing.T) {
	dead := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	deadURL := dead.URL
	dead.Close()

	s := newDirectTestProxy(t)
	s.SetRules([]*Rule{{
		ID:                 "dr-fail",
		Enabled:            true,
		Kind:               "response",
		Type:               typeReplaceResponse,
		URLPattern:         "/direct-fail",
		DirectResponse:     true,
		DirectSendUpstream: boolPtr(true),
	}})

	cli := newDirectTestClient(t, s.Addr)
	resp, err := cli.Get(deadURL + "/direct-fail")
	if err != nil {
		t.Fatalf("client GET failed: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatalf("status = %d, want default 200", resp.StatusCode)
	}

	fl := waitForDirectFlow(t, s, func(f *Flow) bool {
		return strings.Contains(f.URL, "/direct-fail") && f.DirectUpstream == "failed"
	}, 3*time.Second)
	if fl.DirectUpstreamError == "" {
		t.Fatalf("expected non-empty DirectUpstreamError")
	}
}

func TestDirectResponse_StacksModifyResponse(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(200)
		_, _ = w.Write([]byte("upstream"))
	}))
	defer upstream.Close()

	s := newDirectTestProxy(t)
	s.SetRules([]*Rule{
		{
			ID:                 "dr-base",
			Enabled:            true,
			Kind:               "response",
			Type:               typeReplaceResponse,
			URLPattern:         "/direct-stack",
			BodyOn:             boolPtr(true),
			BodyValue:          `{"code":0,"msg":"orig"}`,
			DirectResponse:     true,
			DirectSendUpstream: boolPtr(false),
		},
		{
			ID:         "dr-mod",
			Enabled:    true,
			Kind:       "response",
			Type:       typeModifyResponse,
			URLPattern: "/direct-stack",
			BodyOn:     boolPtr(true),
			Mods: []ModifyOp{{
				Scope:     modScopeBody,
				Action:    modActJSONSet,
				Key:       "msg",
				Value:     "patched",
				ValueType: modValString,
			}},
		},
	})

	cli := newDirectTestClient(t, s.Addr)
	resp, err := cli.Get(upstream.URL + "/direct-stack")
	if err != nil {
		t.Fatalf("client GET failed: %v", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if !strings.Contains(string(body), `"msg":"patched"`) && !strings.Contains(string(body), `"msg": "patched"`) {
		t.Fatalf("body = %q, expected patched json", string(body))
	}
}

func TestDirectResponse_ResponseFilterFallsBackToUpstream(t *testing.T) {
	var hits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(200)
		_, _ = w.Write([]byte("upstream-ok"))
	}))
	defer upstream.Close()

	s := newDirectTestProxy(t)
	s.SetRules([]*Rule{{
		ID:                 "dr-filter",
		Enabled:            true,
		Kind:               "response",
		Type:               typeReplaceResponse,
		Filter:             "~u /direct-fallback && ~s 200",
		BodyOn:             boolPtr(true),
		BodyValue:          "replaced-after-upstream",
		DirectResponse:     true,
		DirectSendUpstream: boolPtr(false),
	}})

	cli := newDirectTestClient(t, s.Addr)
	resp, err := cli.Get(upstream.URL + "/direct-fallback")
	if err != nil {
		t.Fatalf("client GET failed: %v", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if hits.Load() != 1 {
		t.Fatalf("expected upstream to be called for ~s filter, hits=%d", hits.Load())
	}
	if string(body) != "replaced-after-upstream" {
		t.Fatalf("body = %q, want replaced-after-upstream", string(body))
	}
	fl := waitForDirectFlow(t, s, func(f *Flow) bool { return strings.Contains(f.URL, "/direct-fallback") }, time.Second)
	if fl.DirectResponse {
		t.Fatalf("flow should not be marked DirectResponse when falling back to upstream")
	}
}

func TestDirectResponse_HTTPS_MITM_AsyncUpstream(t *testing.T) {
	var hits atomic.Int32
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		time.Sleep(300 * time.Millisecond)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(200)
		_, _ = w.Write([]byte(`{"src":"https-upstream"}`))
	}))
	defer upstream.Close()

	s := newDirectTestProxy(t)
	s.SetUpstreamTLS(UpstreamTLSConfig{Insecure: true})
	s.SetRules([]*Rule{{
		ID:                 "dr-https",
		Enabled:            true,
		Kind:               "response",
		Type:               typeReplaceResponse,
		URLPattern:         "/direct-https",
		BodyOn:             boolPtr(true),
		BodyValue:          `{"src":"direct-https"}`,
		DirectResponse:     true,
		DirectSendUpstream: boolPtr(true),
	}})

	cli := newDirectTestClient(t, s.Addr)
	start := time.Now()
	resp, err := cli.Get(upstream.URL + "/direct-https")
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("client HTTPS GET failed: %v", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if elapsed > 280*time.Millisecond {
		t.Fatalf("expected instant HTTPS reply, got %v", elapsed)
	}
	if string(body) != `{"src":"direct-https"}` {
		t.Fatalf("body = %q", string(body))
	}
	fl := waitForDirectFlow(t, s, func(f *Flow) bool {
		return strings.Contains(f.URL, "/direct-https") && f.DirectUpstream == "sent"
	}, 3*time.Second)
	if hits.Load() != 1 || fl.RespOrig == nil || !strings.Contains(fl.RespOrig.Body, "https-upstream") {
		t.Fatalf("unexpected HTTPS async result: hits=%d orig=%+v", hits.Load(), fl.RespOrig)
	}
}
