package uisrv

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"qing/core/internal/certmgr"
	"qing/core/internal/proxy"
)

func newTestUISrvForDNSCache(t *testing.T, cfgDir string) *Server {
	t.Helper()
	t.Setenv("QING_CONFIG_DIR", cfgDir)
	cm, err := certmgr.NewManager(filepath.Join(cfgDir, "certs"))
	if err != nil {
		t.Fatalf("certmgr.NewManager failed: %v", err)
	}
	p := proxy.New("127.0.0.1:0", cm)
	t.Cleanup(func() { p.Shutdown() })
	srv := New(p, cm, Config{
		ProxyType: "http",
		ListenIP:  "127.0.0.1",
		Port:      0,
	})
	return srv
}

func TestDNSCacheConfigDefaultsPersistenceAndAPI(t *testing.T) {
	dir := t.TempDir()

	// 1. 模拟旧版本 config.json（不含 dnsCacheEnabled / dnsCacheTtlSec）：启动后默认开启
	oldCfg := `{"proxyType":"http","listenIP":"127.0.0.1","port":9000,"autoDebug":false}`
	if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(oldCfg), 0o644); err != nil {
		t.Fatalf("write old config failed: %v", err)
	}
	s1 := newTestUISrvForDNSCache(t, dir)
	if !s1.CurrentConfig().DNSCacheEnabled || !s1.srv.DNSCacheEnabled() {
		t.Fatalf("legacy config without dnsCacheEnabled must default to true")
	}
	if snap := s1.MenuKernelSnapshot(); !snap.DNSCacheEnabled {
		t.Fatalf("MenuKernelSnapshot.DNSCacheEnabled = false, want true")
	}

	// 2. POST 非法 TTL（<5）应返回 400 且回滚不落盘
	recBad := httptest.NewRecorder()
	reqBad := httptest.NewRequest(http.MethodPost, "/api/proxy/config", bytes.NewBufferString(`{"dnsCacheTtlSec":2}`))
	reqBad.Header.Set("Content-Type", "application/json")
	s1.mux.ServeHTTP(recBad, reqBad)
	if recBad.Code != http.StatusBadRequest {
		t.Fatalf("invalid TTL status = %d, want 400; body=%s", recBad.Code, recBad.Body.String())
	}
	if s1.CurrentConfig().DNSCacheTTLSec != 0 {
		t.Fatalf("invalid TTL should be rolled back, got %d", s1.CurrentConfig().DNSCacheTTLSec)
	}

	// 3. POST 关闭开关并设置合法 TTL 120s
	recOff := httptest.NewRecorder()
	reqOff := httptest.NewRequest(http.MethodPost, "/api/proxy/config", bytes.NewBufferString(`{"dnsCacheEnabled":false,"dnsCacheTtlSec":120}`))
	reqOff.Header.Set("Content-Type", "application/json")
	s1.mux.ServeHTTP(recOff, reqOff)
	if recOff.Code != http.StatusOK {
		t.Fatalf("update dns cache config status = %d, body=%s", recOff.Code, recOff.Body.String())
	}
	if s1.CurrentConfig().DNSCacheEnabled || s1.srv.DNSCacheEnabled() {
		t.Fatalf("expected dnsCacheEnabled=false after POST")
	}
	if s1.srv.DNSCacheTTLSec() != 120 {
		t.Fatalf("expected dnsCacheTtlSec=120, got %d", s1.srv.DNSCacheTTLSec())
	}
	if snap := s1.MenuKernelSnapshot(); snap.DNSCacheEnabled {
		t.Fatalf("MenuKernelSnapshot.DNSCacheEnabled = true, want false")
	}

	// 4. 重启后从 config.json 完整回读显式 false 与 120s
	s2 := newTestUISrvForDNSCache(t, dir)
	if s2.CurrentConfig().DNSCacheEnabled || s2.srv.DNSCacheEnabled() {
		t.Fatalf("persisted dnsCacheEnabled=false lost after restart")
	}
	if s2.CurrentConfig().DNSCacheTTLSec != 120 || s2.srv.DNSCacheTTLSec() != 120 {
		t.Fatalf("persisted dnsCacheTtlSec=120 lost after restart: cfg=%d srv=%d",
			s2.CurrentConfig().DNSCacheTTLSec, s2.srv.DNSCacheTTLSec())
	}

	// 5. 测试 /api/proxy/dns-cache/clear 接口（方法/Content-Type 校验 + 正常清空）
	recGet := httptest.NewRecorder()
	s2.mux.ServeHTTP(recGet, httptest.NewRequest(http.MethodGet, "/api/proxy/dns-cache/clear", nil))
	if recGet.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET clear status = %d, want 405", recGet.Code)
	}

	recNoCT := httptest.NewRecorder()
	s2.mux.ServeHTTP(recNoCT, httptest.NewRequest(http.MethodPost, "/api/proxy/dns-cache/clear", nil))
	if recNoCT.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("POST clear without json content-type status = %d, want 415", recNoCT.Code)
	}

	recOK := httptest.NewRecorder()
	reqOK := httptest.NewRequest(http.MethodPost, "/api/proxy/dns-cache/clear", bytes.NewBufferString(`{}`))
	reqOK.Header.Set("Content-Type", "application/json")
	s2.mux.ServeHTTP(recOK, reqOK)
	if recOK.Code != http.StatusOK {
		t.Fatalf("POST clear status = %d, want 200; body=%s", recOK.Code, recOK.Body.String())
	}
	var resp map[string]any
	if err := json.Unmarshal(recOK.Body.Bytes(), &resp); err != nil || resp["ok"] != true {
		t.Fatalf("unexpected clear response: %s", recOK.Body.String())
	}
}
