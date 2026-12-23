package uisrv

import (
	"bytes"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"

	"qing/core/internal/certmgr"
	"qing/core/internal/proxy"
)

func TestOutboundTunBypassConfigAPI(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("QING_CONFIG_DIR", dir)

	cm, err := certmgr.NewManager(dir)
	if err != nil {
		t.Fatal(err)
	}
	probeLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("分配空闲端口失败: %v", err)
	}
	port := probeLn.Addr().(*net.TCPAddr).Port
	_ = probeLn.Close()

	srv := proxy.New("127.0.0.1:0", cm)
	defer srv.Stop()
	app := New(srv, cm, Config{ProxyType: "http", ListenIP: "127.0.0.1", Port: port, AutoDecrypt: true})

	// 1. 默认关闭（与主流抓包工具一致）
	if srv.TUNBypassMode() != proxy.TUNBypassOff {
		t.Fatalf("default TUNBypassMode = %q, want %q", srv.TUNBypassMode(), proxy.TUNBypassOff)
	}

	// 2. 切换为 remote 并持久化
	req := httptest.NewRequest(http.MethodPost, "/api/proxy/config", bytes.NewBufferString(`{"outboundTunBypass":"remote"}`))
	req.RemoteAddr = "127.0.0.1:12345"
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	app.Handler().ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("POST remote status=%d body=%s", w.Code, w.Body.String())
	}
	if srv.TUNBypassMode() != proxy.TUNBypassRemote {
		t.Fatalf("after POST remote got %q", srv.TUNBypassMode())
	}

	// 3. 非法值必须返回 400 且回滚保留 remote
	badReq := httptest.NewRequest(http.MethodPost, "/api/proxy/config", bytes.NewBufferString(`{"outboundTunBypass":"bogus"}`))
	badReq.RemoteAddr = "127.0.0.1:12345"
	badReq.Header.Set("Content-Type", "application/json")
	wBad := httptest.NewRecorder()
	app.Handler().ServeHTTP(wBad, badReq)
	if wBad.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid outboundTunBypass, got %d", wBad.Code)
	}
	if srv.TUNBypassMode() != proxy.TUNBypassRemote {
		t.Fatalf("rollback should preserve remote, got %q", srv.TUNBypassMode())
	}

	// 4. GET 回读与重启恢复一致性
	getReq := httptest.NewRequest(http.MethodGet, "/api/proxy/config", nil)
	getReq.RemoteAddr = "127.0.0.1:12345"
	wGet := httptest.NewRecorder()
	app.Handler().ServeHTTP(wGet, getReq)
	if wGet.Code != http.StatusOK {
		t.Fatalf("GET config status=%d", wGet.Code)
	}
	var got struct {
		OutboundTunBypass string `json:"outboundTunBypass"`
	}
	if err := json.Unmarshal(wGet.Body.Bytes(), &got); err != nil {
		t.Fatalf("unmarshal GET config: %v", err)
	}
	if got.OutboundTunBypass != proxy.TUNBypassRemote {
		t.Fatalf("GET outboundTunBypass = %q, want remote", got.OutboundTunBypass)
	}

	srv2 := proxy.New("127.0.0.1:0", cm)
	defer srv2.Stop()
	_ = New(srv2, cm, Config{ProxyType: "http", ListenIP: "127.0.0.1", Port: port, AutoDecrypt: true})
	if srv2.TUNBypassMode() != proxy.TUNBypassRemote {
		t.Fatalf("reloaded TUNBypassMode = %q, want remote", srv2.TUNBypassMode())
	}

	// 5. upstreamBypassRemote 默认关闭，开启后通过 /api/upstream/status 与重启恢复校验
	if srv2.UpstreamBypassRemote() {
		t.Fatalf("default UpstreamBypassRemote = true, want false")
	}
	brReq := httptest.NewRequest(http.MethodPost, "/api/proxy/config", bytes.NewBufferString(`{"upstreamBypassRemote":true}`))
	brReq.RemoteAddr = "127.0.0.1:12345"
	brReq.Header.Set("Content-Type", "application/json")
	wBr := httptest.NewRecorder()
	app.Handler().ServeHTTP(wBr, brReq)
	if wBr.Code != http.StatusOK {
		t.Fatalf("POST upstreamBypassRemote status=%d body=%s", wBr.Code, wBr.Body.String())
	}
	if !srv.UpstreamBypassRemote() {
		t.Fatalf("expected srv.UpstreamBypassRemote() = true")
	}
	stReq := httptest.NewRequest(http.MethodGet, "/api/upstream/status", nil)
	stReq.RemoteAddr = "127.0.0.1:12345"
	wSt := httptest.NewRecorder()
	app.Handler().ServeHTTP(wSt, stReq)
	if wSt.Code != http.StatusOK {
		t.Fatalf("GET /api/upstream/status status=%d", wSt.Code)
	}
	var stBody struct {
		BypassRemote bool `json:"bypassRemote"`
	}
	if err := json.Unmarshal(wSt.Body.Bytes(), &stBody); err != nil {
		t.Fatalf("unmarshal upstream status: %v", err)
	}
	if !stBody.BypassRemote {
		t.Fatalf("GET /api/upstream/status bypassRemote = false, want true")
	}

	srv3 := proxy.New("127.0.0.1:0", cm)
	defer srv3.Stop()
	_ = New(srv3, cm, Config{ProxyType: "http", ListenIP: "127.0.0.1", Port: port, AutoDecrypt: true})
	if !srv3.UpstreamBypassRemote() {
		t.Fatalf("reloaded UpstreamBypassRemote = false, want true")
	}
}
