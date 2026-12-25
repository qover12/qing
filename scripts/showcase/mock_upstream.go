//go:build ignore

// 零外部依赖的本地脱敏 HTTPS (HTTP/2 + HTTP/1.1) / WSS / SSE 模拟上游服务。
// 仅监听 127.0.0.1 随机空闲端口，供 showcase 自动化采集使用，零外网依赖、零隐私数据。
package main

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"math/big"
	"net"
	"net/http"
	"strings"
	"time"
)

const heroSVG = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="420" viewBox="0 0 800 420">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#1c1d22"/>
      <stop offset="100%" stop-color="#2b261d"/>
    </linearGradient>
    <radialGradient id="glow" cx="72%" cy="28%" r="48%">
      <stop offset="0%" stop-color="#fcb334" stop-opacity="0.32"/>
      <stop offset="100%" stop-color="#fcb334" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="800" height="420" rx="24" fill="url(#bg)"/>
  <rect width="800" height="420" rx="24" fill="url(#glow)"/>
  <text x="56" y="196" fill="#f3f4f6" font-family="Segoe UI, sans-serif" font-size="44" font-weight="700">Aurora Cloud Console</text>
  <text x="56" y="246" fill="#fcb334" font-family="Consolas, monospace" font-size="20">HTTP/2 · TLS 1.3 · Global Edge Ready</text>
</svg>`

func generateSelfSignedCert() (tls.Certificate, error) {
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return tls.Certificate{}, err
	}
	tmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject: pkix.Name{
			CommonName:   "aurora-showcase.local",
			Organization: []string{"qing Showcase Mock"},
		},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(48 * time.Hour),
		KeyUsage:              x509.KeyUsageKeyEncipherment | x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		DNSNames: []string{
			"api.aurora-cloud.dev",
			"stream.aurora-ai.dev",
			"mobile.flutter-shop.dev",
			"cdn.aurora-static.dev",
			"ws.aurora-realtime.dev",
			"localhost",
		},
		IPAddresses: []net.IP{net.ParseIP("127.0.0.1")},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		return tls.Certificate{}, err
	}
	return tls.Certificate{
		Certificate: [][]byte{der},
		PrivateKey:  priv,
	}, nil
}

func jsonBytes(v any) []byte {
	b, _ := json.MarshalIndent(v, "", "  ")
	return b
}

func writeResp(w http.ResponseWriter, status int, contentType string, body []byte, delay time.Duration, gz bool, extra map[string]string) {
	if delay > 0 {
		time.Sleep(delay)
	}
	payload := body
	if gz {
		var buf bytes.Buffer
		zw := gzip.NewWriter(&buf)
		_, _ = zw.Write(body)
		_ = zw.Close()
		payload = buf.Bytes()
		w.Header().Set("Content-Encoding", "gzip")
		w.Header().Set("Vary", "Accept-Encoding")
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("X-Request-Id", fmt.Sprintf("req_%06d", time.Now().UnixMilli()%1000000))
	w.Header().Set("X-Aurora-Edge", "ap-east-03")
	if strings.Contains(contentType, "json") {
		w.Header().Set("Cache-Control", "no-store")
	} else {
		w.Header().Set("Cache-Control", "public, max-age=3600")
	}
	for k, v := range extra {
		w.Header().Set(k, v)
	}
	w.Header().Set("Content-Length", fmt.Sprintf("%d", len(payload)))
	w.WriteHeader(status)
	_, _ = w.Write(payload)
}

func writeWSFrame(w io.Writer, opcode byte, payload []byte) error {
	var hdr []byte
	hdr = append(hdr, 0x80|opcode)
	n := len(payload)
	switch {
	case n < 126:
		hdr = append(hdr, byte(n))
	case n <= 65535:
		hdr = append(hdr, 126, byte(n>>8), byte(n))
	default:
		var b [8]byte
		binary.BigEndian.PutUint64(b[:], uint64(n))
		hdr = append(hdr, 127)
		hdr = append(hdr, b[:]...)
	}
	if _, err := w.Write(hdr); err != nil {
		return err
	}
	_, err := w.Write(payload)
	return err
}

func readWSFrame(r *bufio.Reader) (byte, []byte, error) {
	b1, err := r.ReadByte()
	if err != nil {
		return 0, nil, err
	}
	b2, err := r.ReadByte()
	if err != nil {
		return 0, nil, err
	}
	opcode := b1 & 0x0f
	masked := (b2 & 0x80) != 0
	length := int64(b2 & 0x7f)
	if length == 126 {
		var ext [2]byte
		if _, err := io.ReadFull(r, ext[:]); err != nil {
			return 0, nil, err
		}
		length = int64(binary.BigEndian.Uint16(ext[:]))
	} else if length == 127 {
		var ext [8]byte
		if _, err := io.ReadFull(r, ext[:]); err != nil {
			return 0, nil, err
		}
		length = int64(binary.BigEndian.Uint64(ext[:]))
	}
	var mask [4]byte
	if masked {
		if _, err := io.ReadFull(r, mask[:]); err != nil {
			return 0, nil, err
		}
	}
	data := make([]byte, length)
	if _, err := io.ReadFull(r, data); err != nil {
		return 0, nil, err
	}
	if masked {
		for i := range data {
			data[i] ^= mask[i%4]
		}
	}
	return opcode, data, nil
}

func handleWebSocket(w http.ResponseWriter, r *http.Request) {
	key := strings.TrimSpace(r.Header.Get("Sec-WebSocket-Key"))
	if key == "" {
		http.Error(w, "missing Sec-WebSocket-Key", http.StatusBadRequest)
		return
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "hijack unsupported", http.StatusInternalServerError)
		return
	}
	conn, rw, err := hj.Hijack()
	if err != nil {
		return
	}
	defer conn.Close()

	h := sha1.Sum([]byte(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
	accept := base64.StdEncoding.EncodeToString(h[:])
	resp := "HTTP/1.1 101 Switching Protocols\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Accept: " + accept + "\r\n" +
		"X-Aurora-Realtime: ws-edge-01\r\n\r\n"
	if _, err := rw.WriteString(resp); err != nil {
		return
	}
	_ = rw.Flush()

	_ = conn.SetDeadline(time.Now().Add(8 * time.Second))
	// 推送欢迎帧
	_ = writeWSFrame(conn, 0x1, []byte(`{"type":"connected","channel":"orders.live","node":"ap-east-03","protocol":"ws/json"}`))
	time.Sleep(40 * time.Millisecond)

	// 读 2 帧客户端消息并回复对应推送帧
	for i := 0; i < 2; i++ {
		op, payload, err := readWSFrame(rw.Reader)
		if err != nil || op == 0x8 {
			break
		}
		if i == 0 {
			_ = writeWSFrame(conn, 0x1, []byte(`{"type":"subscribed","topic":"orders.live","activeStreams":128,"echo":`+fmt.Sprintf("%q", string(payload))+`}`))
		} else {
			_ = writeWSFrame(conn, 0x1, []byte(`{"type":"order.updated","orderId":"ord_20261224_8842","status":"shipped","latencyMs":18,"carrier":"AuroraExpress"}`))
		}
		time.Sleep(35 * time.Millisecond)
	}
	_ = writeWSFrame(conn, 0x8, []byte{0x03, 0xe8})
}

func handler(w http.ResponseWriter, r *http.Request) {
	if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		handleWebSocket(w, r)
		return
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(r.Body, 1<<20))
	host := strings.ToLower(strings.Split(r.Host, ":")[0])
	path := r.URL.Path
	q := r.URL.Query()

	// SSE: stream.aurora-ai.dev
	if strings.Contains(host, "aurora-ai") || strings.HasPrefix(path, "/v1/chat/") {
		time.Sleep(45 * time.Millisecond)
		chunks := []string{
			`data: {"id":"chatcmpl_9f2a","model":"aurora-fast-3","delta":{"role":"assistant","content":"Detected "}}` + "\n\n",
			`data: {"id":"chatcmpl_9f2a","model":"aurora-fast-3","delta":{"content":"GET /v2/billing/quota returned HTTP 429; "}}` + "\n\n",
			`data: {"id":"chatcmpl_9f2a","model":"aurora-fast-3","delta":{"content":"enable exponential backoff and check burst quota."}}` + "\n\n",
			"data: [DONE]\n\n",
		}
		w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("X-Aurora-Edge", "ap-east-03")
		w.WriteHeader(http.StatusOK)
		fl, _ := w.(http.Flusher)
		for _, c := range chunks {
			_, _ = io.WriteString(w, c)
			if fl != nil {
				fl.Flush()
			}
			time.Sleep(25 * time.Millisecond)
		}
		return
	}

	// Android Flutter: mobile.flutter-shop.dev
	if strings.Contains(host, "flutter-shop") || strings.HasPrefix(path, "/api/v3/") {
		if path == "/api/v3/feed/discover" {
			writeResp(w, 200, "application/json; charset=utf-8", jsonBytes(map[string]any{
				"ok": true,
				"client": map[string]any{
					"runtime":   "Flutter 3.29 / Dart 3.7",
					"platform":  "android-15",
					"tls":       "BoringSSL (libflutter.so)",
					"proxyMode": "VPN + qing-cert-magisk",
				},
				"feed": []map[string]any{
					{"id": "sku_2041", "title": "Mechanical Keyboard · Amber Switch", "price": 599, "stock": 42},
					{"id": "sku_2088", "title": "USB4 10-in-1 Docking Station", "price": 329, "stock": 18},
					{"id": "sku_2104", "title": "4K Portable Monitor 15.6\"", "price": 1299, "stock": 9},
				},
				"cursor": "eyJwYWdlIjoyLCJ0cyI6MTc2NjE0MzIwMH0=",
			}), 38*time.Millisecond, true, map[string]string{"X-Flutter-Trace": "fl_88421c"})
			return
		}
		if path == "/api/v3/cart/sync" {
			writeResp(w, 200, "application/json; charset=utf-8", jsonBytes(map[string]any{
				"ok":         true,
				"cartId":     "cart_demo_0921",
				"itemsCount": 3,
				"subtotal":   2227,
				"currency":   "USD",
				"syncedAt":   "2026-12-24T14:18:22Z",
			}), 30*time.Millisecond, true, nil)
			return
		}
	}

	// Static CDN: cdn.aurora-static.dev
	if strings.Contains(host, "aurora-static") || strings.HasPrefix(path, "/assets/") {
		switch {
		case strings.HasSuffix(path, ".svg"):
			writeResp(w, 200, "image/svg+xml; charset=utf-8", []byte(heroSVG), 16*time.Millisecond, false, nil)
			return
		case strings.HasSuffix(path, ".js"):
			js := "/* Aurora Cloud Console Runtime */\nexport const bootstrap = (cfg) => ({ region: cfg.region || 'ap-east-1', h2: true, version: '3.2.0' });\n" + strings.Repeat("// chunk verified\n", 40)
			writeResp(w, 200, "application/javascript; charset=utf-8", []byte(js), 24*time.Millisecond, true, nil)
			return
		case strings.HasSuffix(path, ".css"):
			css := ":root { --aurora-accent: #fcb334; --aurora-bg: #1c1c1c; }\n" + strings.Repeat(".aurora-grid { display: grid; gap: 12px; }\n", 20)
			writeResp(w, 200, "text/css; charset=utf-8", []byte(css), 15*time.Millisecond, true, nil)
			return
		}
	}

	// Core API: api.aurora-cloud.dev
	switch path {
	case "/v2/workspace/overview":
		env := q.Get("env")
		if env == "staging" {
			writeResp(w, 200, "application/json; charset=utf-8", jsonBytes(map[string]any{
				"ok": true,
				"workspace": map[string]any{
					"id":     "ws_aurora_stage",
					"name":   "Aurora Core Staging",
					"region": "ap-east-1",
					"plan":   "pro-canary",
				},
				"metrics": map[string]any{
					"requestsPerMin": 4120,
					"p95LatencyMs":   52.8,
					"errorRate":      0.0115,
					"activeNodes":    6,
				},
				"features": map[string]any{
					"http2ExtendedConnect": true,
					"grpcReflection":       false,
					"smartTunBypass":       true,
					"canaryRolloutPct":     25,
				},
			}), 34*time.Millisecond, true, map[string]string{"X-Env": "staging", "X-Config-Rev": "rev-1041"})
			return
		}
		writeResp(w, 200, "application/json; charset=utf-8", jsonBytes(map[string]any{
			"ok": true,
			"workspace": map[string]any{
				"id":     "ws_aurora_prod",
				"name":   "Aurora Core Production",
				"region": "ap-east-1",
				"plan":   "enterprise",
			},
			"metrics": map[string]any{
				"requestsPerMin": 14820,
				"p95LatencyMs":   31.4,
				"errorRate":      0.0021,
				"activeNodes":    18,
			},
			"features": map[string]any{
				"http2ExtendedConnect": true,
				"grpcReflection":       true,
				"smartTunBypass":       true,
				"canaryRolloutPct":     100,
			},
		}), 29*time.Millisecond, true, map[string]string{"X-Env": "production", "X-Config-Rev": "rev-1048"})
		return

	case "/v2/orders/checkout":
		writeResp(w, 200, "application/json; charset=utf-8", jsonBytes(map[string]any{
			"ok":      true,
			"orderId": "ord_20261224_8842",
			"status":  "pending_review",
			"pricing": map[string]any{
				"subtotal": 599,
				"discount": 0,
				"total":    599,
				"currency": "USD",
			},
			"riskCheck": map[string]any{
				"score":  42,
				"action": "manual_review",
			},
		}), 35*time.Millisecond, false, map[string]string{"X-Checkout-Version": "v2.4"})
		return

	case "/v2/billing/quota":
		writeResp(w, 429, "application/json; charset=utf-8", jsonBytes(map[string]any{
			"ok": false,
			"error": map[string]any{
				"code":        "RATE_LIMIT_EXCEEDED",
				"message":     "API burst quota exceeded (120 req/min). Retry after 15s.",
				"retryAfterS": 15,
			},
		}), 20*time.Millisecond, false, map[string]string{"Retry-After": "15"})
		return

	case "/v2/webhooks/dispatch":
		writeResp(w, 502, "application/json; charset=utf-8", jsonBytes(map[string]any{
			"ok": false,
			"error": map[string]any{
				"code":     "UPSTREAM_BAD_GATEWAY",
				"upstream": "webhook-relay-02.internal",
				"message":  "Upstream TLS handshake timed out after 3000ms",
			},
		}), 85*time.Millisecond, false, nil)
		return

	case "/v2/auth/session":
		writeResp(w, 200, "application/json; charset=utf-8", jsonBytes(map[string]any{
			"authenticated": true,
			"user": map[string]any{
				"id":     "usr_dev_01",
				"handle": "dev-demo",
				"role":   "maintainer",
			},
			"scopes": []string{"flows:read", "rules:write", "mcp:connect"},
		}), 24*time.Millisecond, false, nil)
		return

	case "/v2/users/profile":
		writeResp(w, 200, "application/json; charset=utf-8", jsonBytes(map[string]any{
			"ok":       true,
			"handle":   "dev-demo",
			"locale":   "en",
			"timezone": "UTC",
			"devices":  []string{"Windows 11", "macOS arm64", "Android 15"},
		}), 22*time.Millisecond, false, nil)
		return

	case "/v2/catalog/products":
		writeResp(w, 200, "application/json; charset=utf-8", jsonBytes(map[string]any{
			"ok":   true,
			"page": 1,
			"items": []map[string]any{
				{"id": "p_01", "name": "Aurora Gateway", "tier": "edge"},
				{"id": "p_02", "name": "Aurora Trace", "tier": "pro"},
			},
		}), 28*time.Millisecond, true, nil)
		return

	case "/v2/feature-flags/canary":
		writeResp(w, 200, "application/json; charset=utf-8", jsonBytes(map[string]any{
			"ok":      true,
			"flag":    "http2-extended-connect",
			"enabled": true,
			"updated": "2026-12-24T14:20:00Z",
		}), 26*time.Millisecond, false, nil)
		return

	default:
		writeResp(w, 200, "application/json; charset=utf-8", jsonBytes(map[string]any{
			"ok":   true,
			"host": host,
			"path": path,
		}), 15*time.Millisecond, false, nil)
	}
}

func main() {
	port := flag.Int("port", 0, "HTTPS/WSS listen port (0=auto)")
	h1Port := flag.Int("h1port", 0, "HTTP/1.1+TLS listen port for WS (0=auto)")
	flag.Parse()

	cert, err := generateSelfSignedCert()
	if err != nil {
		log.Fatalf("cert: %v", err)
	}

	// 1) 主 HTTPS + HTTP/2 监听端口
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", *port))
	if err != nil {
		log.Fatalf("listen: %v", err)
	}
	actualPort := ln.Addr().(*net.TCPAddr).Port

	var protos http.Protocols
	protos.SetHTTP1(true)
	protos.SetHTTP2(true)

	srv := &http.Server{
		Handler:   http.HandlerFunc(handler),
		Protocols: &protos,
		TLSConfig: &tls.Config{
			Certificates: []tls.Certificate{cert},
			NextProtos:   []string{"h2", "http/1.1"},
		},
	}

	// 2) 专用 HTTPS/1.1 监听端口（供 RFC 6455 WSS Hijack 使用）
	lnWS, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", *h1Port))
	if err != nil {
		log.Fatalf("listen ws: %v", err)
	}
	actualWSPort := lnWS.Addr().(*net.TCPAddr).Port
	srvWS := &http.Server{
		Handler: http.HandlerFunc(handler),
		TLSConfig: &tls.Config{
			Certificates: []tls.Certificate{cert},
			NextProtos:   []string{"http/1.1"},
		},
	}

	go func() {
		if err := srvWS.Serve(tls.NewListener(lnWS, srvWS.TLSConfig)); err != nil && err != http.ErrServerClosed {
			log.Printf("ws server err: %v", err)
		}
	}()

	fmt.Printf("READY %d %d\n", actualPort, actualWSPort)
	if err := srv.Serve(tls.NewListener(ln, srv.TLSConfig)); err != nil && err != http.ErrServerClosed {
		log.Fatalf("serve: %v", err)
	}
}
