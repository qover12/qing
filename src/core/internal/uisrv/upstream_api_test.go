package uisrv

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"qing/core/internal/certmgr"
	"qing/core/internal/proxy"
)

func TestUpstreamAPI_DefaultsPresetsToggleAndStatus(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("QING_CONFIG_DIR", dir)
	cm, err := certmgr.NewManager(dir)
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	httpSrv := proxy.New("127.0.0.1:19877", cm)
	srv := New(httpSrv, cm, Config{
		ProxyType: "http",
		ListenIP:  "127.0.0.1",
		Port:      19877,
		Theme:     "dark",
	})
	srv.cfg.Capturing = false

	// 1. 产品层默认策略：fallbackDirect=true，bypassLocal=true，初始 disabled
	if !httpSrv.UpstreamFallbackDirect() {
		t.Fatal("uisrv 默认应开启不可达自动回退直连")
	}
	if !httpSrv.UpstreamBypassLocal() {
		t.Fatal("uisrv 默认应开启本地回环绕行")
	}
	if st := httpSrv.UpstreamStatus(); st.State != proxy.UpstreamStateDisabled {
		t.Fatalf("初始状态应为 disabled，实际 %+v", st)
	}

	// 2. 通过 POST /api/proxy/config 保存多条预设并启用
	body := `{
		"upstreamProxy": "http://127.0.0.1:17890",
		"upstreamProxyEnabled": true,
		"upstreamProxyMode": "bypass",
		"upstreamProxyRules": "*.local",
		"upstreamFallbackDirect": true,
		"upstreamBypassLocal": true,
		"upstreamProxyActiveId": "p1",
		"upstreamProxyPresets": [
			{"id":"p1","name":"Clash","url":"http://127.0.0.1:17890","mode":"bypass","rules":"*.local"},
			{"id":"p2","name":"SOCKS5","url":"socks5://127.0.0.1:17891","mode":"allow","rules":""}
		]
	}`
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/proxy/config", bytes.NewBufferString(body))
	srv.handleProxyConfig(rec, req)
	if rec.Code != 200 {
		t.Fatalf("POST /api/proxy/config status=%d body=%s", rec.Code, rec.Body.String())
	}

	// 3. GET /api/upstream/status 应返回 ok 与两条预设
	rec2 := httptest.NewRecorder()
	srv.handleUpstreamStatus(rec2, httptest.NewRequest(http.MethodGet, "/api/upstream/status", nil))
	if rec2.Code != 200 {
		t.Fatalf("GET /api/upstream/status status=%d", rec2.Code)
	}
	var stResp struct {
		OK       bool                  `json:"ok"`
		State    string                `json:"state"`
		Enabled  bool                  `json:"enabled"`
		URL      string                `json:"url"`
		ActiveID string                `json:"activeId"`
		Presets  []UpstreamProxyPreset `json:"presets"`
	}
	if err := json.Unmarshal(rec2.Body.Bytes(), &stResp); err != nil {
		t.Fatalf("unmarshal status: %v", err)
	}
	if !stResp.OK || stResp.State != proxy.UpstreamStateOK || !stResp.Enabled || len(stResp.Presets) != 2 || stResp.ActiveID != "p1" {
		t.Fatalf("status 响应不符合预期: %+v", stResp)
	}

	// 4. 单独关闭开关，不应清空 upstreamProxy 地址与预设
	rec3 := httptest.NewRecorder()
	srv.handleProxyConfig(rec3, httptest.NewRequest(http.MethodPost, "/api/proxy/config", bytes.NewBufferString(`{"upstreamProxyEnabled":false}`)))
	if rec3.Code != 200 {
		t.Fatalf("关闭开关失败: %d %s", rec3.Code, rec3.Body.String())
	}
	if srv.cfg.UpstreamProxy != "http://127.0.0.1:17890" || len(srv.cfg.UpstreamProxyPresets) != 2 {
		t.Fatalf("关闭开关不应丢地址或预设: url=%q presets=%d", srv.cfg.UpstreamProxy, len(srv.cfg.UpstreamProxyPresets))
	}
	if httpSrv.UpstreamStatus().State != proxy.UpstreamStateDisabled {
		t.Fatalf("关闭后状态应为 disabled，实际 %+v", httpSrv.UpstreamStatus())
	}

	// 5. 自环地址必须返回 400 并回滚
	recLoop := httptest.NewRecorder()
	srv.handleProxyConfig(recLoop, httptest.NewRequest(http.MethodPost, "/api/proxy/config", bytes.NewBufferString(`{"upstreamProxy":"http://127.0.0.1:19877"}`)))
	if recLoop.Code != 400 {
		t.Fatalf("自环地址应返回 400，实际 %d %s", recLoop.Code, recLoop.Body.String())
	}
	if srv.cfg.UpstreamProxy != "http://127.0.0.1:17890" {
		t.Fatalf("400 回滚后原地址不应变化，实际 %q", srv.cfg.UpstreamProxy)
	}

	// 6. GET /api/upstream/detect 与 POST /api/upstream/test 应返回合法 JSON
	recDet := httptest.NewRecorder()
	srv.handleUpstreamDetect(recDet, httptest.NewRequest(http.MethodGet, "/api/upstream/detect", nil))
	if recDet.Code != 200 {
		t.Fatalf("GET /api/upstream/detect status=%d", recDet.Code)
	}
	recTest := httptest.NewRecorder()
	srv.handleUpstreamTest(recTest, httptest.NewRequest(http.MethodPost, "/api/upstream/test", bytes.NewBufferString(`{"url":"http://127.0.0.1:1"}`)))
	if recTest.Code != 200 {
		t.Fatalf("POST /api/upstream/test status=%d", recTest.Code)
	}

	// 7. GET /api/upstream/status 与 GET /api/proxy/config 必须禁止缓存，避免跨窗同步读到旧开关状态
	if cc := rec2.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("GET /api/upstream/status Cache-Control=%q, 期望 no-store", cc)
	}
	recCfgGet := httptest.NewRecorder()
	srv.handleProxyConfig(recCfgGet, httptest.NewRequest(http.MethodGet, "/api/proxy/config", nil))
	if recCfgGet.Code != 200 {
		t.Fatalf("GET /api/proxy/config status=%d", recCfgGet.Code)
	}
	if cc := recCfgGet.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("GET /api/proxy/config Cache-Control=%q, 期望 no-store", cc)
	}

	// 8. 变更二级代理开关时应推送 upstream 域 config_changed 事件，无关字段变更不应误发
	sub := srv.subscribeConfigChanged()
	defer srv.unsubscribeConfigChanged(sub)

	recTheme := httptest.NewRecorder()
	srv.handleProxyConfig(recTheme, httptest.NewRequest(http.MethodPost, "/api/proxy/config", bytes.NewBufferString(`{"theme":"light"}`)))
	if recTheme.Code != 200 {
		t.Fatalf("POST theme status=%d", recTheme.Code)
	}
	select {
	case ev := <-sub:
		t.Fatalf("修改 theme 不应触发 upstream 广播，收到 %+v", ev)
	default:
	}

	recOn := httptest.NewRecorder()
	srv.handleProxyConfig(recOn, httptest.NewRequest(http.MethodPost, "/api/proxy/config", bytes.NewBufferString(`{"upstreamProxyEnabled":true}`)))
	if recOn.Code != 200 {
		t.Fatalf("POST upstreamProxyEnabled=true status=%d body=%s", recOn.Code, recOn.Body.String())
	}
	select {
	case ev := <-sub:
		if ev.Type != "config_changed" || ev.Domain != "upstream" || ev.Rev <= 0 {
			t.Fatalf("收到异常广播事件: %+v", ev)
		}
	default:
		t.Fatal("POST upstreamProxyEnabled=true 未触发 upstream 域 config_changed 广播")
	}
}
