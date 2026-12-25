//go:build ignore

// 零外部依赖的脱敏流量发包器：信任沙箱 qingcore 的 ca.pem，通过代理发送真实
// HTTPS (HTTP/2 + HTTP/1.1)、WSS WebSocket、SSE 及断点响应修改演示流量。
package main

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

func httpsURL(host, path string) string {
	return "https" + "://" + host + path
}

func apiJSON(apiBase, method, path string, payload any) (map[string]any, error) {
	var body io.Reader
	if payload != nil {
		b, err := json.Marshal(payload)
		if err != nil {
			return nil, err
		}
		body = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, apiBase+path, body)
	if err != nil {
		return nil, err
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("%s %s -> %d: %s", method, path, resp.StatusCode, string(raw))
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return nil, nil
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		return map[string]any{"_raw": string(raw)}, nil
	}
	return out, nil
}

func makeProxyClient(proxyAddr string, pool *x509.CertPool, forceH2 bool) *http.Client {
	pu, _ := url.Parse("http" + "://" + proxyAddr)
	tr := &http.Transport{
		Proxy:             http.ProxyURL(pu),
		ForceAttemptHTTP2: forceH2,
		TLSClientConfig: &tls.Config{
			RootCAs: pool,
		},
	}
	if forceH2 {
		tr.TLSClientConfig.NextProtos = []string{"h2", "http/1.1"}
	} else {
		tr.TLSClientConfig.NextProtos = []string{"http/1.1"}
		tr.TLSNextProto = map[string]func(string, *tls.Conn) http.RoundTripper{}
	}
	return &http.Client{Transport: tr, Timeout: 20 * time.Second}
}

func sendReq(cli *http.Client, method, rawURL string, headers map[string]string, body []byte) (int, string, error) {
	var r io.Reader
	if body != nil {
		r = bytes.NewReader(body)
	}
	req, err := http.NewRequest(method, rawURL, r)
	if err != nil {
		return 0, "", err
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := cli.Do(req)
	if err != nil {
		return 0, "", err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, resp.Body)
	return resp.StatusCode, resp.Proto, nil
}

func writeClientWSFrame(w io.Writer, opcode byte, payload []byte) error {
	var mask [4]byte
	_, _ = rand.Read(mask[:])
	var hdr []byte
	hdr = append(hdr, 0x80|opcode)
	n := len(payload)
	switch {
	case n < 126:
		hdr = append(hdr, 0x80|byte(n))
	case n <= 65535:
		hdr = append(hdr, 0x80|126, byte(n>>8), byte(n))
	default:
		var b [8]byte
		binary.BigEndian.PutUint64(b[:], uint64(n))
		hdr = append(hdr, 0x80|127)
		hdr = append(hdr, b[:]...)
	}
	hdr = append(hdr, mask[:]...)
	masked := make([]byte, n)
	for i := range payload {
		masked[i] = payload[i] ^ mask[i%4]
	}
	if _, err := w.Write(hdr); err != nil {
		return err
	}
	_, err := w.Write(masked)
	return err
}

func readServerWSFrame(r *bufio.Reader) (byte, []byte, error) {
	b1, err := r.ReadByte()
	if err != nil {
		return 0, nil, err
	}
	b2, err := r.ReadByte()
	if err != nil {
		return 0, nil, err
	}
	opcode := b1 & 0x0f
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
	data := make([]byte, length)
	if _, err := io.ReadFull(r, data); err != nil {
		return 0, nil, err
	}
	return opcode, data, nil
}

func sendWSSViaProxy(proxyAddr string, pool *x509.CertPool, host, path string) error {
	rawConn, err := net.DialTimeout("tcp", proxyAddr, 5*time.Second)
	if err != nil {
		return err
	}
	defer rawConn.Close()
	_ = rawConn.SetDeadline(time.Now().Add(10 * time.Second))

	connectReq := fmt.Sprintf("CONNECT %s:443 HTTP/1.1\r\nHost: %s:443\r\n\r\n", host, host)
	if _, err := io.WriteString(rawConn, connectReq); err != nil {
		return err
	}
	br := bufio.NewReader(rawConn)
	statusLine, err := br.ReadString('\n')
	if err != nil || !strings.Contains(statusLine, "200") {
		return fmt.Errorf("CONNECT failed: %s (%v)", strings.TrimSpace(statusLine), err)
	}
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			return err
		}
		if line == "\r\n" || line == "\n" {
			break
		}
	}

	tconn := tls.Client(rawConn, &tls.Config{
		ServerName: host,
		RootCAs:    pool,
		NextProtos: []string{"http/1.1"},
	})
	if err := tconn.Handshake(); err != nil {
		return fmt.Errorf("tls handshake: %w", err)
	}
	defer tconn.Close()

	var nonce [16]byte
	_, _ = rand.Read(nonce[:])
	wsKey := base64.StdEncoding.EncodeToString(nonce[:])
	reqStr := fmt.Sprintf(
		"GET %s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\nUser-Agent: Mozilla/5.0 Chrome/134.0.0.0\r\n\r\n",
		path, host, wsKey,
	)
	if _, err := io.WriteString(tconn, reqStr); err != nil {
		return err
	}
	tbr := bufio.NewReader(tconn)
	wsStatus, err := tbr.ReadString('\n')
	if err != nil || !strings.Contains(wsStatus, "101") {
		return fmt.Errorf("ws upgrade failed: %s (%v)", strings.TrimSpace(wsStatus), err)
	}
	for {
		line, err := tbr.ReadString('\n')
		if err != nil {
			return err
		}
		if line == "\r\n" || line == "\n" {
			break
		}
	}

	_, _, _ = readServerWSFrame(tbr)
	_ = writeClientWSFrame(tconn, 0x1, []byte(`{"action":"subscribe","topic":"orders.live","region":"ap-east-1"}`))
	_, _, _ = readServerWSFrame(tbr)
	time.Sleep(40 * time.Millisecond)
	_ = writeClientWSFrame(tconn, 0x1, []byte(`{"action":"track","orderId":"ord_20261224_8842"}`))
	_, _, _ = readServerWSFrame(tbr)
	time.Sleep(40 * time.Millisecond)
	_ = writeClientWSFrame(tconn, 0x8, []byte{0x03, 0xe8})
	return nil
}

func main() {
	apiBase := flag.String("api", "", "qingcore API base URL")
	proxyAddr := flag.String("proxy", "", "qingcore proxy host:port")
	caPath := flag.String("ca", "", "qingcore sandbox ca.pem path")
	mockPort := flag.Int("mock", 0, "mock HTTPS/H2 port")
	mockWSPort := flag.Int("mockws", 0, "mock WSS port")
	flag.Parse()

	caPEM, err := os.ReadFile(*caPath)
	if err != nil {
		log.Fatalf("read ca: %v", err)
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(caPEM) {
		log.Fatalf("invalid ca pem")
	}

	rules := strings.Join([]string{
		fmt.Sprintf("127.0.0.1:%d api.aurora-cloud.dev", *mockPort),
		fmt.Sprintf("127.0.0.1:%d stream.aurora-ai.dev", *mockPort),
		fmt.Sprintf("127.0.0.1:%d mobile.flutter-shop.dev", *mockPort),
		fmt.Sprintf("127.0.0.1:%d cdn.aurora-static.dev", *mockPort),
		fmt.Sprintf("127.0.0.1:%d ws.aurora-realtime.dev", *mockWSPort),
	}, "\n")
	if _, err := apiJSON(*apiBase, "PUT", "/api/hosts", map[string]any{
		"enabled":     true,
		"deviceScope": "all",
		"profiles": []map[string]any{
			{
				"id":          "showcase-mock",
				"name":        "Showcase Demo Hosts",
				"enabled":     true,
				"deviceScope": "inherit",
				"rules":       rules,
			},
		},
	}); err != nil {
		log.Fatalf("set hosts: %v", err)
	}
	_, _ = apiJSON(*apiBase, "POST", "/api/capturing", map[string]any{"enable": true})
	time.Sleep(250 * time.Millisecond)

	cliH2 := makeProxyClient(*proxyAddr, pool, true)
	cliH1 := makeProxyClient(*proxyAddr, pool, false)

	uaWeb := "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/134.0.0.0"
	uaFlutter := "Dart/3.7 (dart:io) FlutterShop/2.4.1 Android/15"
	jsonHdr := map[string]string{"Content-Type": "application/json", "Accept": "application/json", "User-Agent": uaWeb}

	type reqItem struct {
		cli    *http.Client
		method string
		url    string
		hdr    map[string]string
		body   []byte
	}
	plan := []reqItem{
		{cliH2, "GET", httpsURL("cdn.aurora-static.dev", "/assets/theme.css"), map[string]string{"User-Agent": uaWeb, "Accept": "text/css"}, nil},
		{cliH2, "GET", httpsURL("cdn.aurora-static.dev", "/assets/app.bundle.js"), map[string]string{"User-Agent": uaWeb, "Accept": "*/*"}, nil},
		{cliH2, "GET", httpsURL("cdn.aurora-static.dev", "/assets/hero-banner.svg"), map[string]string{"User-Agent": uaWeb, "Accept": "image/svg+xml"}, nil},
		{cliH2, "GET", httpsURL("api.aurora-cloud.dev", "/v2/auth/session"), map[string]string{"Accept": "application/json", "User-Agent": uaWeb, "Authorization": "Bearer qing_demo_token_redacted"}, nil},
		{cliH2, "GET", httpsURL("api.aurora-cloud.dev", "/v2/users/profile"), jsonHdr, nil},
		{cliH2, "GET", httpsURL("api.aurora-cloud.dev", "/v2/catalog/products?category=devtools&page=1"), jsonHdr, nil},
		{cliH2, "PUT", httpsURL("api.aurora-cloud.dev", "/v2/feature-flags/canary"), jsonHdr, []byte(`{"flag":"http2-extended-connect","enabled":true}`)},
		{cliH2, "POST", httpsURL("mobile.flutter-shop.dev", "/api/v3/cart/sync"), map[string]string{"Content-Type": "application/json", "User-Agent": uaFlutter}, []byte(`{"items":3,"coupon":"DEV2026"}`)},
		{cliH2, "GET", httpsURL("mobile.flutter-shop.dev", "/api/v3/feed/discover?tab=featured"), map[string]string{"Accept": "application/json", "User-Agent": uaFlutter}, nil},
		{cliH2, "GET", httpsURL("api.aurora-cloud.dev", "/v2/billing/quota"), jsonHdr, nil},
		{cliH2, "POST", httpsURL("api.aurora-cloud.dev", "/v2/webhooks/dispatch"), jsonHdr, []byte(`{"event":"order.paid","target":"partner_demo"}`)},
		{cliH1, "POST", httpsURL("stream.aurora-ai.dev", "/v1/chat/completions"), map[string]string{"Content-Type": "application/json", "Accept": "text/event-stream", "User-Agent": uaWeb}, []byte(`{"model":"aurora-fast-3","stream":true,"messages":[{"role":"user","content":"Diagnose 429 rate limit"}]}`)},
		{cliH2, "GET", httpsURL("api.aurora-cloud.dev", "/v2/workspace/overview?env=staging"), map[string]string{"Accept": "application/json", "User-Agent": uaWeb, "X-Client-Version": "v1.3.1"}, nil},
		{cliH2, "GET", httpsURL("api.aurora-cloud.dev", "/v2/workspace/overview?env=prod"), map[string]string{"Accept": "application/json", "User-Agent": uaWeb, "X-Client-Version": "v1.3.2"}, nil},
	}

	for _, it := range plan {
		code, proto, err := sendReq(it.cli, it.method, it.url, it.hdr, it.body)
		if err != nil {
			fmt.Printf("  ERR  %s %s: %v\n", it.method, it.url, err)
		} else {
			fmt.Printf("  %3d  %-8s %s %s\n", code, proto, it.method, it.url)
		}
	}

	if err := sendWSSViaProxy(*proxyAddr, pool, "ws.aurora-realtime.dev", "/v1/live"); err != nil {
		fmt.Printf("  WSS ERR: %v\n", err)
	} else {
		fmt.Println("  101  WSS      GET " + httpsURL("ws.aurora-realtime.dev", "/v1/live"))
	}

	checkoutURL := httpsURL("api.aurora-cloud.dev", "/v2/orders/checkout")
	if _, err := apiJSON(*apiBase, "PUT", "/api/breakpoints", map[string]any{
		"enabled": true,
		"folders": []string{"Checkout QA"},
		"items": []map[string]any{
			{
				"id":         "bp-checkout-demo",
				"name":       "Mock VIP Discount",
				"enabled":    true,
				"method":     "POST",
				"urlPattern": checkoutURL,
				"matchType":  "contains",
				"onRequest":  false,
				"onResponse": true,
				"folder":     "Checkout QA",
			},
		},
	}); err != nil {
		fmt.Printf("  BP setup ERR: %v\n", err)
	} else {
		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			code, proto, err := sendReq(cliH2, "POST", checkoutURL, jsonHdr, []byte(`{"sku":"qing-pro-demo","qty":1,"coupon":"VIP2026"}`))
			fmt.Printf("  BP   %3d %-8s POST %s (err=%v)\n", code, proto, checkoutURL, err)
		}()

		resolved := false
		for i := 0; i < 40; i++ {
			time.Sleep(120 * time.Millisecond)
			pend, err := apiJSON(*apiBase, "GET", "/api/breakpoints/pending?lite=1", nil)
			if err != nil {
				continue
			}
			arr, _ := pend["pending"].([]any)
			if len(arr) > 0 {
				item, _ := arr[0].(map[string]any)
				pid, _ := item["id"].(string)
				modBody := "{\n  \"ok\": true,\n  \"orderId\": \"ord_20261224_8842\",\n  \"status\": \"approved\",\n  \"pricing\": {\n    \"subtotal\": 599,\n    \"discount\": 120,\n    \"total\": 479,\n    \"couponApplied\": \"VIP2026\",\n    \"currency\": \"USD\"\n  },\n  \"riskCheck\": {\n    \"score\": 12,\n    \"action\": \"auto_approved\"\n  }\n}"
				_, err := apiJSON(*apiBase, "POST", "/api/breakpoints/resolve?id="+url.QueryEscape(pid), map[string]any{
					"action":     "forward",
					"statusCode": 200,
					"headers": [][]string{
						{"Content-Type", "application/json; charset=utf-8"},
						{"X-Checkout-Version", "v2.4"},
						{"X-Breakpoint-Edited", "true"},
					},
					"body": modBody,
				})
				if err != nil {
					fmt.Printf("  BP resolve ERR: %v\n", err)
				} else {
					fmt.Printf("  BP resolved %s with VIP discount edit\n", pid)
					resolved = true
				}
				break
			}
		}
		wg.Wait()
		if !resolved {
			fmt.Println("  BP warning: pending item not captured in time")
		}
		_, _ = apiJSON(*apiBase, "PUT", "/api/breakpoints", map[string]any{
			"enabled": false,
			"folders": []string{"Checkout QA"},
			"items": []map[string]any{
				{
					"id":         "bp-checkout-demo",
					"name":       "Mock VIP Discount",
					"enabled":    true,
					"method":     "POST",
					"urlPattern": checkoutURL,
					"matchType":  "contains",
					"onRequest":  false,
					"onResponse": true,
					"folder":     "Checkout QA",
				},
			},
		})
	}

	time.Sleep(400 * time.Millisecond)
	fmt.Println("SEED_DONE")
}
