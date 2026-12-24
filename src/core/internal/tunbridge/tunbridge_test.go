package tunbridge

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

func buildFakeClientHello(sni string) []byte {
	// server_name extension
	nameBytes := []byte(sni)
	var sniExt bytes.Buffer
	listLen := 1 + 2 + len(nameBytes)
	_ = binary.Write(&sniExt, binary.BigEndian, uint16(listLen))
	sniExt.WriteByte(0x00) // host_name
	_ = binary.Write(&sniExt, binary.BigEndian, uint16(len(nameBytes)))
	sniExt.Write(nameBytes)

	var exts bytes.Buffer
	_ = binary.Write(&exts, binary.BigEndian, uint16(0x0000))
	_ = binary.Write(&exts, binary.BigEndian, uint16(sniExt.Len()))
	exts.Write(sniExt.Bytes())

	var body bytes.Buffer
	body.Write([]byte{0x03, 0x03})             // TLS 1.2
	body.Write(make([]byte, 32))               // random
	body.WriteByte(0x00)                       // session_id len
	body.Write([]byte{0x00, 0x02, 0x13, 0x01}) // cipher suites
	body.Write([]byte{0x01, 0x00})             // compression
	_ = binary.Write(&body, binary.BigEndian, uint16(exts.Len()))
	body.Write(exts.Bytes())

	var hs bytes.Buffer
	hs.WriteByte(0x01) // ClientHello
	l := body.Len()
	hs.Write([]byte{byte(l >> 16), byte(l >> 8), byte(l)})
	hs.Write(body.Bytes())

	var rec bytes.Buffer
	rec.Write([]byte{0x16, 0x03, 0x01})
	_ = binary.Write(&rec, binary.BigEndian, uint16(hs.Len()))
	rec.Write(hs.Bytes())
	return rec.Bytes()
}

func TestExtractTLSClientHelloSNI(t *testing.T) {
	hello := buildFakeClientHello("api.qing-test.example.com")
	got := extractTLSClientHelloSNI(hello)
	if got != "api.qing-test.example.com" {
		t.Fatalf("expected SNI api.qing-test.example.com, got %q", got)
	}
}

func TestExtractHTTPHost(t *testing.T) {
	req := []byte("GET /v1/ping HTTP/1.1\r\nHost: demo.example.org:8080\r\nUser-Agent: test\r\n\r\n")
	got := extractHTTPHost(req)
	if got != "demo.example.org:8080" {
		t.Fatalf("expected Host demo.example.org:8080, got %q", got)
	}
}

func TestDNSCacheObserveResponse(t *testing.T) {
	// 构造一条最小 DNS A 记录响应: example.com -> 93.184.216.34
	var pkt bytes.Buffer
	pkt.Write([]byte{0x12, 0x34}) // ID
	pkt.Write([]byte{0x81, 0x80}) // Flags: QR=1
	pkt.Write([]byte{0x00, 0x01}) // QDCOUNT=1
	pkt.Write([]byte{0x00, 0x01}) // ANCOUNT=1
	pkt.Write([]byte{0x00, 0x00, 0x00, 0x00})
	// Question: example.com
	pkt.Write([]byte{7})
	pkt.WriteString("example")
	pkt.Write([]byte{3})
	pkt.WriteString("com")
	pkt.WriteByte(0)
	pkt.Write([]byte{0x00, 0x01, 0x00, 0x01}) // QTYPE=A, QCLASS=IN
	// Answer: pointer to offset 12 (0xc0, 0x0c)
	pkt.Write([]byte{0xc0, 0x0c})
	pkt.Write([]byte{0x00, 0x01, 0x00, 0x01}) // TYPE=A, CLASS=IN
	pkt.Write([]byte{0x00, 0x00, 0x00, 0x3c}) // TTL=60
	pkt.Write([]byte{0x00, 0x04})             // RDLENGTH=4
	pkt.Write([]byte{93, 184, 216, 34})

	cache := NewDNSCache()
	cache.ObserveDNSResponse(pkt.Bytes())
	if got := cache.Lookup("93.184.216.34"); got != "example.com" {
		t.Fatalf("expected example.com, got %q", got)
	}
}

func TestForwardViaCollabSendsAppPackageHeader(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	gotHeader := make(chan string, 1)
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		br := bufio.NewReader(conn)
		var hdrs strings.Builder
		for {
			line, err := br.ReadString('\n')
			if err != nil {
				return
			}
			hdrs.WriteString(line)
			if line == "\r\n" {
				break
			}
		}
		gotHeader <- hdrs.String()
		_, _ = io.WriteString(conn, "HTTP/1.1 200 Connection Established\r\n\r\n")
		// 回显测试数据
		buf := make([]byte, 16)
		n, _ := br.Read(buf)
		_, _ = conn.Write(buf[:n])
	}()

	c1, c2 := net.Pipe()
	defer c1.Close()

	done := make(chan error, 1)
	go func() {
		defer c2.Close()
		done <- forwardViaCollab(c2, ln.Addr().String(), "api.example.com:443", "com.demo.app", nil)
	}()

	if _, err := c1.Write([]byte("ping")); err != nil {
		t.Fatal(err)
	}
	resp := make([]byte, 4)
	if _, err := io.ReadFull(c1, resp); err != nil {
		t.Fatal(err)
	}
	if string(resp) != "ping" {
		t.Fatalf("expected ping echo, got %q", string(resp))
	}
	_ = c1.Close()

	h := <-gotHeader
	if !strings.Contains(h, "CONNECT api.example.com:443 HTTP/1.1") {
		t.Fatalf("missing CONNECT line: %q", h)
	}
	if !strings.Contains(h, "X-Qing-App-Package: com.demo.app") {
		t.Fatalf("missing X-Qing-App-Package header: %q", h)
	}
	if err := <-done; err != nil {
		t.Fatalf("forwardViaCollab error: %v", err)
	}
}

type closeWriteTrackerConn struct {
	net.Conn
	closedWrite bool
}

func (c *closeWriteTrackerConn) CloseWrite() error {
	c.closedWrite = true
	return nil
}

func TestPrefixConnForwardsCloseWriteAndFragmentedSNI(t *testing.T) {
	hello := buildFakeClientHello("split.sni.example.com")
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()

	// 分两段发送 TLS ClientHello，验证 peekConnectionMeta 能补读并提取完整 SNI。
	go func() {
		_, _ = c1.Write(hello[:12])
		_, _ = c1.Write(hello[12:])
	}()

	tracker := &closeWriteTrackerConn{Conn: c2}
	target, replay := peekConnectionMeta(tracker, "1.2.3.4", 443, nil)
	if target != "split.sni.example.com:443" {
		t.Fatalf("expected split.sni.example.com:443, got %q", target)
	}
	cw, ok := replay.(interface{ CloseWrite() error })
	if !ok {
		t.Fatalf("replay conn must implement CloseWrite")
	}
	if err := cw.CloseWrite(); err != nil || !tracker.closedWrite {
		t.Fatalf("CloseWrite not forwarded to underlying conn: err=%v flag=%v", err, tracker.closedWrite)
	}
	// 验证重放的字节与原始 ClientHello 完全一致
	got := make([]byte, len(hello))
	if _, err := io.ReadFull(replay, got); err != nil {
		t.Fatalf("replay read error: %v", err)
	}
	if !bytes.Equal(got, hello) {
		t.Fatalf("replayed ClientHello mismatch")
	}
}

func TestForwardViaCollabHTTP403IsNotTransportError(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		br := bufio.NewReader(conn)
		for {
			line, err := br.ReadString('\n')
			if err != nil || line == "\r\n" {
				break
			}
		}
		_, _ = io.WriteString(conn, "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
	}()

	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()

	connectedCalled := false
	err = forwardViaCollabWithHook(c2, ln.Addr().String(), "blocked.example.com:443", "com.demo.app", nil, func() {
		connectedCalled = true
	})
	if err == nil {
		t.Fatalf("expected 403 rejection error")
	}
	if !connectedCalled {
		t.Fatalf("expected onConnected callback when desktop proxy replied with valid HTTP status")
	}
	if isCollabTransportError(err) {
		t.Fatalf("HTTP 403 from desktop gateway must not be classified as CollabTransportError: %v", err)
	}
}

func TestNormalizeDNSListAndCollabSelfBypass(t *testing.T) {
	list := normalizeDNSList("127.0.0.1,10.215.0.1,192.168.1.1", []string{"192.168.1.1", "8.8.8.8:53"})
	if len(list) < 3 {
		t.Fatalf("unexpected dns list: %v", list)
	}
	if list[0] != "192.168.1.1:53" || list[1] != "8.8.8.8:53" {
		t.Fatalf("dns ordering/filtering wrong: %v", list)
	}
	for _, ep := range list {
		if strings.HasPrefix(ep, "127.") || strings.HasPrefix(ep, "10.215.0.") {
			t.Fatalf("loopback or tun gateway leaked into DNS upstreams: %v", list)
		}
	}

	b := &Bridge{
		mode:         ModeCollaborative,
		collabAddr:   "192.168.1.10:9000",
		collabHost:   "192.168.1.10",
		collabPort:   9000,
		collabCtrlPt: 9001,
	}
	if !b.isCollabSelfTarget("192.168.1.10", 9000) {
		t.Fatalf("desktop proxy port must be exempted from collab loop")
	}
	if !b.isCollabSelfTarget("192.168.1.10", 9001) {
		t.Fatalf("desktop control port must be exempted from collab loop")
	}
	if b.isCollabSelfTarget("192.168.1.10", 8080) {
		t.Fatalf("other local dev service port on desktop must still be captured")
	}
}

func TestWindowsTUNLoopPreventionAndBypassCIDRs(t *testing.T) {
	list := normalizeDNSList("198.18.0.1,fd18:7169:6e67::1,223.5.5.5", nil)
	for _, ep := range list {
		if strings.HasPrefix(ep, "198.18.") || strings.Contains(ep, "fd18:7169:6e67") {
			t.Fatalf("Windows TUN gateway IP leaked into DNS upstreams: %v", list)
		}
	}

	b := &Bridge{
		bypassNets: compileBypassCIDRs([]string{"10.0.0.0/8", "192.168.0.0/16", "fe80::/10"}),
	}
	if !b.shouldBypassIP("192.168.31.100") {
		t.Fatalf("expected private LAN IPv4 to match BypassCIDRs")
	}
	if !b.shouldBypassIP("fe80::1") {
		t.Fatalf("expected link-local IPv6 to match BypassCIDRs")
	}
	if b.shouldBypassIP("1.1.1.1") {
		t.Fatalf("expected public IPv4 NOT to match BypassCIDRs")
	}
}

func TestResolvePackageBoundedTimeoutAndBusySlot(t *testing.T) {
	release := make(chan struct{})
	defer close(release)

	var (
		mu   sync.Mutex
		logs []string
	)
	b := &Bridge{
		cfg: Config{
			ResolvePackage: func(proto int, srcIP string, srcPort int, dstIP string, dstPort int) string {
				<-release
				return "com.example.slow"
			},
			Logf: func(format string, args ...any) {
				mu.Lock()
				logs = append(logs, strings.TrimSpace(format))
				mu.Unlock()
			},
		},
		resolveTimeout: 35 * time.Millisecond,
		resolveSem:     make(chan struct{}, 1),
	}

	start := time.Now()
	if got := b.resolvePackageBounded(6, "10.215.0.1", 37426, "101.37.127.207", 80); got != "" {
		t.Fatalf("expected empty package on timeout, got %q", got)
	}
	if elapsed := time.Since(start); elapsed > 250*time.Millisecond {
		t.Fatalf("resolvePackageBounded took too long on timeout: %v", elapsed)
	}

	// 槽位仍被上一条慢查询占用时，后续连接必须 0 等待直接放行握手，防止级联雪崩。
	startBusy := time.Now()
	if got := b.resolvePackageBounded(6, "10.215.0.1", 37427, "101.37.127.207", 80); got != "" {
		t.Fatalf("expected empty package when slots busy, got %q", got)
	}
	if elapsed := time.Since(startBusy); elapsed > 20*time.Millisecond {
		t.Fatalf("busy slot should fast-path immediately, took %v", elapsed)
	}

	mu.Lock()
	logCount := len(logs)
	mu.Unlock()
	if logCount < 2 {
		t.Fatalf("expected timeout and busy-slot diagnostic logs, got %d", logCount)
	}
}

func TestLogRateLimitedSuppressesBurst(t *testing.T) {
	var (
		mu   sync.Mutex
		msgs []string
	)
	b := &Bridge{
		cfg: Config{
			Logf: func(format string, args ...any) {
				mu.Lock()
				msgs = append(msgs, strings.TrimSpace(format))
				mu.Unlock()
			},
		},
	}

	for i := 0; i < 10; i++ {
		b.logRateLimited("burst", "err-%d", i)
	}
	mu.Lock()
	got := len(msgs)
	mu.Unlock()
	if got != 1 {
		t.Fatalf("expected burst logs to be rate-limited to 1 message, got %d", got)
	}
	b.diagLogMu.Lock()
	suppressed := b.diagLogState["burst"].suppressed
	b.diagLogMu.Unlock()
	if suppressed != 9 {
		t.Fatalf("expected 9 suppressed messages, got %d", suppressed)
	}
}

func TestBuildPingCandidatesPrefersControlPort(t *testing.T) {
	cands, host, port := buildPingCandidates("192.168.1.10:9000")
	if host != "192.168.1.10" || port != 9000 {
		t.Fatalf("unexpected host/port: %s / %d", host, port)
	}
	if len(cands) < 2 || cands[0] != "192.168.1.10:9001" || cands[1] != "192.168.1.10:9000" {
		t.Fatalf("expected control port 9001 ahead of proxy port 9000, got %v", cands)
	}

	candsUI, _, _ := buildPingCandidates("http://192.168.1.10:9000/?ui=19001")
	if len(candsUI) == 0 || candsUI[0] != "192.168.1.10:19001" {
		t.Fatalf("expected explicit ui query port first, got %v", candsUI)
	}
}

func TestPingCollabRacesCandidatesConcurrently(t *testing.T) {
	// 启动一个真实在线的 /qing/ping 服务模拟常驻控制端口，
	// 再传入一个挂起不响应的端口作为代理端口参数，验证并发竞速不会被挂起端口串行阻塞。
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/qing/ping" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"qing":true,"version":1,"desktopId":"dt-race-test","name":"PC-Race","proxyPort":9000,"uiPort":9001,"capturing":true}`)
	}))
	defer srv.Close()

	u, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	okPort, _ := strconv.Atoi(u.Port())

	hungLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer hungLn.Close()
	hungPort := hungLn.Addr().(*net.TCPAddr).Port
	go func() {
		conn, err := hungLn.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		time.Sleep(3 * time.Second)
	}()

	start := time.Now()
	target := "http://127.0.0.1:" + strconv.Itoa(hungPort) + "/?ui=" + strconv.Itoa(okPort)
	res, err := PingCollabWithContext(context.Background(), target, 1500*time.Millisecond, nil)
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("expected concurrent ping success, got err=%v", err)
	}
	if res.DesktopID != "dt-race-test" {
		t.Fatalf("unexpected desktopId: %q", res.DesktopID)
	}
	if elapsed > 600*time.Millisecond {
		t.Fatalf("concurrent ping took too long: %v", elapsed)
	}
}

func TestParseCollabTargetSchemesAuthAndSelfLoop(t *testing.T) {
	qing := ParseCollabTarget("qing://192.168.1.10:9000?ctrl=19001")
	if qing.IsGeneric() || qing.Scheme != "http" || qing.HostPort != "192.168.1.10:9000" || qing.CtrlPort != 19001 {
		t.Fatalf("unexpected qing target: %+v", qing)
	}
	b := &Bridge{mode: ModeCollaborative, collabHost: qing.Host, collabPort: qing.Port, collabCtrlPt: qing.CtrlPort}
	if !b.isCollabSelfTarget("192.168.1.10", 19001) || b.isCollabSelfTarget("192.168.1.10", 9001) {
		t.Fatalf("custom ctrl port self-target check failed")
	}

	extHttp := ParseCollabTarget("http://alice:s%40cret@192.168.1.20:8888?kind=generic")
	if !extHttp.IsGeneric() || extHttp.Scheme != "http" || extHttp.CtrlPort != 0 || extHttp.Username != "alice" || extHttp.Password != "s@cret" {
		t.Fatalf("unexpected external http target: %+v", extHttp)
	}
	if extHttp.DisplayAddr() != "192.168.1.20:8888" {
		t.Fatalf("DisplayAddr leaked credentials: %q", extHttp.DisplayAddr())
	}

	extS5 := ParseCollabTarget("socks5://bob:pw123@192.168.1.30:1080")
	if !extS5.IsGeneric() || extS5.Scheme != "socks5" || extS5.CtrlPort != 0 || extS5.Username != "bob" || extS5.Password != "pw123" {
		t.Fatalf("unexpected external socks5 target: %+v", extS5)
	}
	bExt := &Bridge{mode: ModeCollaborative, collabHost: extS5.Host, collabPort: extS5.Port, collabCtrlPt: extS5.CtrlPort}
	if !bExt.isCollabSelfTarget("192.168.1.30", 1080) || bExt.isCollabSelfTarget("192.168.1.30", 9001) {
		t.Fatalf("generic proxy must not exempt port 9001")
	}
}

func TestForwardGenericPlainHTTPAndAuth(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	gotReq := make(chan string, 1)
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		br := bufio.NewReader(conn)
		var sb strings.Builder
		for {
			line, err := br.ReadString('\n')
			if err != nil {
				return
			}
			sb.WriteString(line)
			if line == "\r\n" {
				break
			}
		}
		gotReq <- sb.String()
		_, _ = io.WriteString(conn, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
	}()

	c1, c2 := net.Pipe()
	defer c1.Close()

	target := ParseCollabTarget("http://user1:pass1@" + ln.Addr().String() + "?kind=generic")
	done := make(chan error, 1)
	go func() {
		defer c2.Close()
		done <- forwardViaCollabTargetWithHook(c2, target, "example.com:80", "com.demo.app", true, nil, nil)
	}()

	_, _ = io.WriteString(c1, "GET /hello?a=1 HTTP/1.1\r\nHost: example.com\r\nConnection: keep-alive\r\n\r\n")
	resp, err := io.ReadAll(c1)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(resp), "200 OK") || !strings.HasSuffix(string(resp), "ok") {
		t.Fatalf("unexpected response: %q", string(resp))
	}
	if err := <-done; err != nil {
		t.Fatalf("forward plain http error: %v", err)
	}
	reqText := <-gotReq
	if !strings.HasPrefix(reqText, "GET http://example.com/hello?a=1 HTTP/1.1\r\n") {
		t.Fatalf("expected absolute-form request line, got: %q", reqText)
	}
	if !strings.Contains(reqText, "Proxy-Authorization: Basic ") {
		t.Fatalf("missing Proxy-Authorization header: %q", reqText)
	}
	if strings.Contains(reqText, "X-Qing-App-Package") {
		t.Fatalf("generic external proxy must not receive X-Qing-App-Package: %q", reqText)
	}
}

func TestForwardViaSocks5WithAuthAndProbe(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	serveOne := func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		var hdr [2]byte
		if _, err := io.ReadFull(conn, hdr[:]); err != nil || hdr[0] != 0x05 {
			return
		}
		methods := make([]byte, int(hdr[1]))
		if _, err := io.ReadFull(conn, methods); err != nil {
			return
		}
		hasUserPass := false
		for _, m := range methods {
			if m == 0x02 {
				hasUserPass = true
			}
		}
		if !hasUserPass {
			_, _ = conn.Write([]byte{0x05, 0xFF})
			return
		}
		_, _ = conn.Write([]byte{0x05, 0x02})
		var verLen [2]byte
		if _, err := io.ReadFull(conn, verLen[:]); err != nil {
			return
		}
		u := make([]byte, int(verLen[1]))
		if _, err := io.ReadFull(conn, u); err != nil {
			return
		}
		var plen [1]byte
		if _, err := io.ReadFull(conn, plen[:]); err != nil {
			return
		}
		p := make([]byte, int(plen[0]))
		if _, err := io.ReadFull(conn, p); err != nil {
			return
		}
		if string(u) != "alice" || string(p) != "secret" {
			_, _ = conn.Write([]byte{0x01, 0x01})
			return
		}
		_, _ = conn.Write([]byte{0x01, 0x00})
		// 可选读取 CONNECT
		var chdr [4]byte
		if _, err := io.ReadFull(conn, chdr[:]); err != nil {
			return
		}
		switch chdr[3] {
		case 0x03:
			var dl [1]byte
			_, _ = io.ReadFull(conn, dl[:])
			tmp := make([]byte, int(dl[0])+2)
			_, _ = io.ReadFull(conn, tmp)
		case 0x01:
			var tmp [6]byte
			_, _ = io.ReadFull(conn, tmp[:])
		}
		_, _ = conn.Write([]byte{0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0})
		buf := make([]byte, 8)
		n, _ := conn.Read(buf)
		_, _ = conn.Write(buf[:n])
	}

	// 1. 探测正确凭据 -> 成功
	go serveOne()
	specOK := "socks5://alice:secret@" + ln.Addr().String() + "?kind=generic"
	if _, err := ProbeExternalProxy(specOK, 2*time.Second, nil); err != nil {
		t.Fatalf("ProbeExternalProxy valid socks5 failed: %v", err)
	}

	// 2. 探测错误凭据 -> 失败
	go serveOne()
	specBad := "socks5://alice:wrong@" + ln.Addr().String() + "?kind=generic"
	if _, err := ProbeExternalProxy(specBad, 2*time.Second, nil); err == nil {
		t.Fatalf("expected auth error for wrong socks5 password")
	}

	// 3. 转发数据 -> 正常回显
	go serveOne()
	c1, c2 := net.Pipe()
	defer c1.Close()
	done := make(chan error, 1)
	go func() {
		defer c2.Close()
		done <- forwardViaCollabTargetWithHook(c2, ParseCollabTarget(specOK), "api.example.com:443", "", false, nil, nil)
	}()
	_, _ = c1.Write([]byte("pong"))
	echo := make([]byte, 4)
	if _, err := io.ReadFull(c1, echo); err != nil || string(echo) != "pong" {
		t.Fatalf("socks5 echo failed: %q err=%v", string(echo), err)
	}
	_ = c1.Close()
	if err := <-done; err != nil {
		t.Fatalf("forwardViaSocks5 error: %v", err)
	}
}

func TestProbeExternalProxyHTTP407AndOK(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	go func() {
		for i := 0; i < 2; i++ {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			br := bufio.NewReader(conn)
			hasAuth := false
			for {
				line, err := br.ReadString('\n')
				if err != nil || line == "\r\n" {
					break
				}
				if strings.HasPrefix(line, "Proxy-Authorization: Basic ") {
					hasAuth = true
				}
			}
			if hasAuth {
				_, _ = io.WriteString(conn, "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
			} else {
				_, _ = io.WriteString(conn, "HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n")
			}
			_ = conn.Close()
		}
	}()

	if _, err := ProbeExternalProxy("http://"+ln.Addr().String()+"?kind=generic", 2*time.Second, nil); err == nil {
		t.Fatalf("expected 407 error without credentials")
	}
	if _, err := ProbeExternalProxy("http://u:p@"+ln.Addr().String()+"?kind=generic", 2*time.Second, nil); err != nil {
		t.Fatalf("expected authenticated HTTP probe to pass, got: %v", err)
	}
}
