package proxy

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"syscall"
	"testing"
)

func TestTUNBypassModeValidationAndNormalize(t *testing.T) {
	cases := []struct {
		in      string
		want    string
		wantErr bool
	}{
		{in: "", want: TUNBypassOff},
		{in: "off", want: TUNBypassOff},
		{in: "REMOTE", want: TUNBypassRemote},
		{in: " all ", want: TUNBypassAll},
		{in: "invalid", want: "invalid", wantErr: true},
	}
	for _, tc := range cases {
		if got := NormalizeTUNBypassMode(tc.in); got != tc.want {
			t.Fatalf("NormalizeTUNBypassMode(%q) = %q, want %q", tc.in, got, tc.want)
		}
		err := ValidateTUNBypassMode(tc.in)
		if (err != nil) != tc.wantErr {
			t.Fatalf("ValidateTUNBypassMode(%q) err=%v, wantErr=%v", tc.in, err, tc.wantErr)
		}
	}
}

func TestTUNBypassScopeAndPoolIsolation(t *testing.T) {
	srv := New(":0", nil)
	dummyCtl := func(string, string, syscall.RawConn) error { return nil }
	srv.SetTUNBypassOutbound(dummyCtl, nil, nil)

	localFlow := &Flow{ClientIP: "127.0.0.1"}
	remoteFlow := &Flow{ClientIP: "192.168.20.39"}

	// 默认 off：本机与远程均不绕过
	if srv.shouldBypassThirdPartyTUN(localFlow) || srv.shouldBypassThirdPartyTUN(remoteFlow) {
		t.Fatalf("mode=off should not bypass")
	}

	// remote 模式：仅远程设备绕过且启用独立连接池（保留长连接复用）
	if err := srv.SetTUNBypassMode(TUNBypassRemote); err != nil {
		t.Fatalf("SetTUNBypassMode(remote): %v", err)
	}
	if srv.shouldBypassThirdPartyTUN(localFlow) {
		t.Fatalf("mode=remote should not bypass local flow")
	}
	if !srv.shouldBypassThirdPartyTUN(remoteFlow) {
		t.Fatalf("mode=remote should bypass remote flow")
	}
	localTr := srv.throttleTransportFor(srv.transportH2, localFlow, "example.com")
	remoteTr := srv.throttleTransportFor(srv.transportH2, remoteFlow, "example.com")
	if localTr != srv.transportH2 {
		t.Fatalf("local flow should use default transportH2")
	}
	if remoteTr != srv.tunBypassH2 || remoteTr == localTr {
		t.Fatalf("remote flow should use isolated tunBypassH2 pool")
	}
	if remoteTr.DisableKeepAlives {
		t.Fatalf("tunBypassH2 should retain keep-alive pooling")
	}

	// all 模式：本机与远程均绕过
	if err := srv.SetTUNBypassMode(TUNBypassAll); err != nil {
		t.Fatalf("SetTUNBypassMode(all): %v", err)
	}
	if !srv.shouldBypassThirdPartyTUN(localFlow) || !srv.shouldBypassThirdPartyTUN(remoteFlow) {
		t.Fatalf("mode=all should bypass both local and remote flows")
	}

	// 内置 Wintun TUN 防环钩子优先于第三方 TUN 绕过
	srv.SetOutboundDialControl(dummyCtl)
	if srv.shouldBypassThirdPartyTUN(remoteFlow) {
		t.Fatalf("own outboundDialControl should take precedence over third-party TUN bypass")
	}
	srv.SetOutboundDialControl(nil)
}

func TestDNSLookupFallbackSkipsFakeIP(t *testing.T) {
	c := NewDNSCache()
	primaryRes := &net.Resolver{}
	fallbackRes := &net.Resolver{}

	calls := 0
	c.lookupFn = func(_ context.Context, r *net.Resolver, host string) ([]net.IPAddr, error) {
		calls++
		if r == primaryRes {
			return []net.IPAddr{{IP: net.ParseIP("198.18.0.78")}}, nil
		}
		if r == fallbackRes {
			return []net.IPAddr{{IP: net.ParseIP("14.215.177.39")}}, nil
		}
		return nil, errors.New("unexpected resolver")
	}

	addrs, fromCache, err := c.LookupIPAddrWithFallback(context.Background(), primaryRes, fallbackRes, "sdk.e.qq.com")
	if err != nil {
		t.Fatalf("LookupIPAddrWithFallback err: %v", err)
	}
	if fromCache {
		t.Fatalf("first lookup should not come from cache")
	}
	if len(addrs) != 1 || addrs[0].IP.String() != "14.215.177.39" {
		t.Fatalf("got addrs=%v, want 14.215.177.39", addrs)
	}
	if calls != 2 {
		t.Fatalf("expected primary + fallback calls=2, got %d", calls)
	}

	// 物理网卡 DNS 返回真实内网/公网 IP 时应直接采纳，不回退公共 DNS
	calls = 0
	c.lookupFn = func(_ context.Context, r *net.Resolver, host string) ([]net.IPAddr, error) {
		calls++
		if r == primaryRes {
			return []net.IPAddr{{IP: net.ParseIP("10.20.30.40")}}, nil
		}
		return nil, errors.New("fallback should not be invoked")
	}
	addrs2, _, err := c.LookupIPAddrWithFallback(context.Background(), primaryRes, fallbackRes, "intra.corp.local")
	if err != nil {
		t.Fatalf("LookupIPAddrWithFallback corp err: %v", err)
	}
	if len(addrs2) != 1 || addrs2[0].IP.String() != "10.20.30.40" || calls != 1 {
		t.Fatalf("expected primary corp IP with 1 call, got addrs=%v calls=%d", addrs2, calls)
	}
}

func TestNoteUpstreamNetworkHint_FakeIP(t *testing.T) {
	f := &Flow{ServerIP: "198.18.0.78"}
	noteUpstreamNetworkHint(f, io.EOF)
	if len(f.Notes) != 1 || !strings.Contains(f.Notes[0], "198.18.0.78") || !strings.Contains(f.Notes[0], "Fake-IP") {
		t.Fatalf("expected Fake-IP diagnostic note, got %#v", f.Notes)
	}

	// 去重检查
	noteUpstreamNetworkHint(f, io.EOF)
	if len(f.Notes) != 1 {
		t.Fatalf("duplicate note should be suppressed, got %#v", f.Notes)
	}

	// 198.19.x.x 同样落入 198.18.0.0/15
	f2 := &Flow{ServerIP: "198.19.2.10"}
	noteUpstreamNetworkHint(f2, context.Canceled)
	if len(f2.Notes) != 1 || !strings.Contains(f2.Notes[0], "198.19.2.10") {
		t.Fatalf("expected 198.19 Fake-IP note, got %#v", f2.Notes)
	}

	// 普通公网 IP 遇 EOF 不应误报 Fake-IP
	f3 := &Flow{ServerIP: "14.215.177.39"}
	noteUpstreamNetworkHint(f3, io.EOF)
	if len(f3.Notes) != 0 {
		t.Fatalf("public IP EOF should not emit Fake-IP note, got %#v", f3.Notes)
	}
}

type failingReadCloser struct{ err error }

func (f failingReadCloser) Read([]byte) (int, error) { return 0, f.err }
func (f failingReadCloser) Close() error             { return nil }

func TestHandlersRecordErrorOn502ReqBodyFailure(t *testing.T) {
	srv := New(":0", nil)
	req := httptest.NewRequest(http.MethodPost, "http://example.com/upload", failingReadCloser{err: errors.New("stream reset by peer")})
	req.ContentLength = 128
	rec := httptest.NewRecorder()
	srv.handlePlainHTTP(rec, req)
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("expected 502, got %d", rec.Code)
	}
	flows := srv.Flows()
	if len(flows) != 1 {
		t.Fatalf("expected 1 flow, got %d", len(flows))
	}
	if !strings.Contains(flows[0].Error, "stream reset by peer") {
		t.Fatalf("expected f.Error to capture req body read failure, got %q", flows[0].Error)
	}

	srvH2 := New(":0", nil)
	reqH2 := httptest.NewRequest(http.MethodPost, "https://example.com/h2upload", failingReadCloser{err: errors.New("h2 body reset")})
	reqH2.Proto = "HTTP/2.0"
	reqH2.ProtoMajor = 2
	reqH2.ContentLength = 64
	recH2 := httptest.NewRecorder()
	srvH2.handleH2Request(recH2, reqH2, "example.com:443", "https", "192.168.20.39:55555", tunnelOpt{})
	if recH2.Code != http.StatusBadGateway {
		t.Fatalf("expected h2 502, got %d", recH2.Code)
	}
	flowsH2 := srvH2.Flows()
	if len(flowsH2) != 1 {
		t.Fatalf("expected 1 h2 flow, got %d", len(flowsH2))
	}
	if !strings.Contains(flowsH2[0].Error, "h2 body reset") {
		t.Fatalf("expected h2 f.Error to capture req body read failure, got %q", flowsH2[0].Error)
	}
}

func TestUpstreamBypassRemoteAndLoopbackResetHint(t *testing.T) {
	srv := New(":0", nil)
	if err := srv.SetUpstreamProxy("http://127.0.0.1:7890"); err != nil {
		t.Fatalf("SetUpstreamProxy: %v", err)
	}
	srv.SetUpstreamProxyEnabled(true)

	localCtx := withDialFlow(context.Background(), &Flow{ClientIP: "127.0.0.1"})
	remoteCtx := withDialFlow(context.Background(), &Flow{ClientIP: "192.168.20.39"})
	remoteAddrCtx := withDialClientAddr(context.Background(), "192.168.20.39:55565")

	// 默认关闭 bypassRemote：本机与远程设备都走二级代理
	if srv.UpstreamBypassRemote() {
		t.Fatalf("default UpstreamBypassRemote should be false")
	}
	if pu, _ := srv.shouldRouteViaUpstream(localCtx, "example.com:443"); pu == nil {
		t.Fatalf("local flow should route via upstream")
	}
	if pu, _ := srv.shouldRouteViaUpstream(remoteCtx, "example.com:443"); pu == nil {
		t.Fatalf("remote flow should route via upstream when bypassRemote=false")
	}

	// 开启 bypassRemote：本机继续走二级代理，远程设备自动绕过（HTTP/SOCKS/H3 均一致）
	srv.SetUpstreamBypassRemote(true)
	if !srv.UpstreamStatus().BypassRemote {
		t.Fatalf("UpstreamStatus.BypassRemote should be true")
	}
	if pu, _ := srv.shouldRouteViaUpstream(localCtx, "example.com:443"); pu == nil {
		t.Fatalf("local flow should still route via upstream when bypassRemote=true")
	}
	if pu, _ := srv.shouldRouteViaUpstream(remoteCtx, "example.com:443"); pu != nil {
		t.Fatalf("remote flow should bypass upstream, got %v", pu)
	}
	if pu, _ := srv.shouldRouteViaUpstream(remoteAddrCtx, "example.com:443"); pu != nil {
		t.Fatalf("remote dialClientAddr should bypass upstream, got %v", pu)
	}
	if srv.shouldBypassDirectProtoForUpstream(remoteCtx, "example.com:443") {
		t.Fatalf("remote flow should not force bypass of direct proto when bypassRemote=true")
	}
	if !srv.shouldBypassDirectProtoForUpstream(localCtx, "example.com:443") {
		t.Fatalf("local flow should still route direct proto through upstream")
	}

	// 经本机回环二级代理遭遇 EOF 时追加温和排障备注；非回环代理不误报
	remoteFlow := &Flow{ClientIP: "192.168.20.39"}
	noteLoopbackUpstreamResetHint(remoteFlow, "http://127.0.0.1:7890", io.EOF)
	if len(remoteFlow.Notes) != 1 || !strings.Contains(remoteFlow.Notes[0], "绕行远程设备") {
		t.Fatalf("expected remote loopback upstream reset hint, got %#v", remoteFlow.Notes)
	}

	localFlow := &Flow{ClientIP: "127.0.0.1"}
	noteLoopbackUpstreamResetHint(localFlow, "http://127.0.0.1:7890", io.ErrUnexpectedEOF)
	if len(localFlow.Notes) != 1 || !strings.Contains(localFlow.Notes[0], "127.0.0.1:7890") {
		t.Fatalf("expected local loopback upstream reset hint, got %#v", localFlow.Notes)
	}

	nonLoopback := &Flow{ClientIP: "192.168.20.39"}
	noteLoopbackUpstreamResetHint(nonLoopback, "http://10.10.0.2:8080", io.EOF)
	if len(nonLoopback.Notes) != 0 {
		t.Fatalf("non-loopback proxy should not emit loopback reset hint, got %#v", nonLoopback.Notes)
	}
}
