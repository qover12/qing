package uisrv

import (
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestQingPingIncludesNameAndPort(t *testing.T) {
	srv := &Server{
		cfg: Config{
			Port:      9000,
			ProxyType: "http",
		},
		appMetaPushed: map[string]struct{}{"com.demo.app": {}},
	}
	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:9000/qing/ping", nil)
	req.RemoteAddr = "127.0.0.1:54321"
	rec := httptest.NewRecorder()
	srv.handleQingPing(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
	var body map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode json: %v", err)
	}
	if body["qing"] != true {
		t.Fatalf("expected qing=true, got %v", body["qing"])
	}
	if int(body["proxyPort"].(float64)) != 9000 {
		t.Fatalf("expected proxyPort=9000, got %v", body["proxyPort"])
	}
	if name, _ := body["name"].(string); name == "" {
		t.Fatalf("expected non-empty name in ping response")
	}
	if did, _ := body["desktopId"].(string); did == "" {
		t.Fatalf("expected non-empty desktopId in ping response")
	}
}

func TestLANDiscoveryResponder(t *testing.T) {
	srv := &Server{
		cfg: Config{
			Port:      9000,
			ProxyType: "http",
		},
	}
	ln, err := srv.startLANDiscoveryOn(net.IPv4(127, 0, 0, 1), 0)
	if err != nil {
		t.Fatalf("startLANDiscoveryOn: %v", err)
	}
	defer ln.Close()

	cli, err := net.DialUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 0}, ln.LocalAddr().(*net.UDPAddr))
	if err != nil {
		t.Fatalf("dial udp: %v", err)
	}
	defer cli.Close()

	if _, err := cli.Write([]byte(`{"qing_discover":1}`)); err != nil {
		t.Fatalf("write probe: %v", err)
	}
	_ = cli.SetReadDeadline(time.Now().Add(2 * time.Second))
	buf := make([]byte, 1024)
	n, err := cli.Read(buf)
	if err != nil {
		t.Fatalf("read discovery reply: %v", err)
	}
	var rep lanDiscoverReply
	if err := json.Unmarshal(buf[:n], &rep); err != nil {
		t.Fatalf("unmarshal reply: %v", err)
	}
	if !rep.Qing || rep.ProxyPort != 9000 || rep.Name == "" || rep.DesktopID == "" {
		t.Fatalf("unexpected reply: %+v", rep)
	}
}

func TestDesktopID_PersistenceAndCrossMachineRegeneration(t *testing.T) {
	dir := t.TempDir()

	// 1. 首次在机器 A 启动，生成持久化 desktopId
	s1 := newConfigServerIn(t, dir)
	s1.machineFingerprintFn = func() string { return "hash-machine-a" }
	id1 := s1.desktopID()
	if id1 == "" {
		t.Fatal("desktopID should not be empty")
	}

	// 2. 同一台机器 A 重启，必须保持同一个 desktopId
	s2 := newConfigServerIn(t, dir)
	s2.machineFingerprintFn = func() string { return "hash-machine-a" }
	id2 := s2.desktopID()
	if id2 != id1 {
		t.Fatalf("same machine restart desktopId = %q, want %q", id2, id1)
	}

	// 3. 机器指纹不可读时（返回空串）安全降级，不得误重置 desktopId
	sFallback := newConfigServerIn(t, dir)
	sFallback.machineFingerprintFn = func() string { return "" }
	idFallback := sFallback.desktopID()
	if idFallback != id1 {
		t.Fatalf("empty fingerprint fallback desktopId = %q, want %q", idFallback, id1)
	}

	// 4. 模拟 config.json 被整包拷贝到机器 B（机器指纹变化），自动重生成新 desktopId
	s3 := newConfigServerIn(t, dir)
	s3.machineFingerprintFn = func() string { return "hash-machine-b" }
	id3 := s3.desktopID()
	if id3 == "" || id3 == id1 {
		t.Fatalf("copied config on machine B must regenerate desktopId, got %q (old %q)", id3, id1)
	}

	// 5. 机器 B 再次重启，应稳定使用新生成的 id3
	s4 := newConfigServerIn(t, dir)
	s4.machineFingerprintFn = func() string { return "hash-machine-b" }
	id4 := s4.desktopID()
	if id4 != id3 {
		t.Fatalf("machine B restart desktopId = %q, want %q", id4, id3)
	}
}

func TestQingPingAllowsShortBurstBeforeRateLimit(t *testing.T) {
	srv := &Server{
		cfg: Config{
			Port:      9000,
			ProxyType: "http",
		},
	}
	for i := 0; i < 6; i++ {
		req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:9001/qing/ping", nil)
		req.RemoteAddr = "192.168.1.66:54321"
		rec := httptest.NewRecorder()
		srv.handleQingPing(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("burst ping #%d got %d, want 200", i+1, rec.Code)
		}
	}
}
