package tunbridge

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// CollabPingResult 是 GET /qing/ping 的返回结构。
type CollabPingResult struct {
	Qing        bool     `json:"qing"`
	Version     int      `json:"version"`
	API         string   `json:"api"`
	Apps        int      `json:"apps"`
	DesktopID   string   `json:"desktopId,omitempty"`
	InstanceID  string   `json:"instanceId,omitempty"`
	Name        string   `json:"name,omitempty"`
	ProxyPort   int      `json:"proxyPort,omitempty"`
	ProxyType   string   `json:"proxyType,omitempty"`
	UIPort      int      `json:"uiPort,omitempty"`
	Capturing   bool     `json:"capturing"`
	CASha256    string   `json:"caSha256,omitempty"`
	CAHashFile  string   `json:"caHashFile,omitempty"`
	PairToken   string   `json:"pairToken,omitempty"`
	IPs         []string `json:"ips,omitempty"`
	ProxyAddr   string   `json:"proxyAddr,omitempty"`
	ControlAddr string   `json:"controlAddr,omitempty"`
}

// AppInfoItem 是单条安卓应用元数据，对应 POST /qing/appinfo。
type AppInfoItem struct {
	Pkg   string `json:"pkg"`
	Label string `json:"label"`
	Icon  string `json:"icon,omitempty"`
}

type appInfoPushBody struct {
	Version     int           `json:"version"`
	Device      string        `json:"device"`
	GeneratedAt int64         `json:"generatedAt"`
	Apps        []AppInfoItem `json:"apps"`
}

// CollabTransportError 表示桌面端代理通道本身不可达或建链中断（区别于桌面端正常返回 403/502 等业务拒绝状态）。
type CollabTransportError struct {
	Err error
}

func (e *CollabTransportError) Error() string { return e.Err.Error() }
func (e *CollabTransportError) Unwrap() error { return e.Err }

func isCollabTransportError(err error) bool {
	var te *CollabTransportError
	return errors.As(err, &te)
}

func tuneTCPConn(c net.Conn) {
	tc, ok := c.(*net.TCPConn)
	if !ok {
		return
	}
	_ = tc.SetNoDelay(true)
	_ = tc.SetKeepAlive(true)
	_ = tc.SetKeepAlivePeriod(15 * time.Second)
}

// CollabTarget 描述解析后的协同桌面端或外部代理转发目标。
// 兼容裸 host:port（默认按 Qing HTTP 代理）及带协议/认证/控制端口参数的 URI：
//   - qing://192.168.1.10:9000?ctrl=9001
//   - http://user:pass@192.168.1.10:8888?kind=generic
//   - socks5://user:pass@192.168.1.10:1080?kind=generic
type CollabTarget struct {
	Kind     string // "qing" | "generic"
	Scheme   string // "http" | "socks5"
	Host     string
	Port     int
	HostPort string
	CtrlPort int // 仅 Qing 桌面端有效（用于防自环），外部代理恒为 0
	Username string
	Password string
}

// IsGeneric 判断目标是否为外部通用代理（非 Qing 桌面端）。
func (t CollabTarget) IsGeneric() bool {
	return t.Kind == "generic" || t.Scheme == "socks5"
}

// DisplayAddr 返回不含任何凭据的安全展示地址（host:port），供状态接口与日志使用。
func (t CollabTarget) DisplayAddr() string {
	return t.HostPort
}

// ProxyAuthHeader 构造 HTTP 代理 Basic 认证头；未配置凭据时返回空串。
func (t CollabTarget) ProxyAuthHeader() string {
	if t.Username == "" && t.Password == "" {
		return ""
	}
	token := base64.StdEncoding.EncodeToString([]byte(t.Username + ":" + t.Password))
	return "Basic " + token
}

// ParseCollabTarget 解析协同目标或外部代理配置字符串（支持带认证的 http/socks5 URI 与裸 host:port）。
func ParseCollabTarget(raw string) CollabTarget {
	s := strings.TrimSpace(raw)
	if s == "" {
		return CollabTarget{}
	}
	hasScheme := strings.Contains(s, "://")
	parseInput := s
	if !hasScheme {
		parseInput = "http://" + s
	}
	u, err := url.Parse(parseInput)
	if err != nil || u.Hostname() == "" {
		norm := normalizeHostPort(s)
		h, pStr, splitErr := net.SplitHostPort(norm)
		p := 0
		if splitErr == nil {
			p, _ = strconv.Atoi(pStr)
		} else {
			h = strings.Trim(norm, "[]")
		}
		hp := norm
		if h != "" && p > 0 {
			hp = net.JoinHostPort(h, strconv.Itoa(p))
		}
		return CollabTarget{
			Kind:     "qing",
			Scheme:   "http",
			Host:     h,
			Port:     p,
			HostPort: hp,
			CtrlPort: 9001,
		}
	}

	rawScheme := strings.ToLower(strings.TrimSpace(u.Scheme))
	scheme := "http"
	kind := "qing"
	switch rawScheme {
	case "socks5", "socks5h":
		scheme = "socks5"
		kind = "generic"
	case "qing":
		scheme = "http"
		kind = "qing"
	case "http", "https":
		scheme = "http"
	default:
		scheme = "http"
	}

	q := u.Query()
	if qKind := strings.ToLower(strings.TrimSpace(q.Get("kind"))); qKind == "generic" {
		kind = "generic"
	} else if qKind == "qing" && scheme == "http" {
		kind = "qing"
	}

	var username, password string
	if u.User != nil {
		username = u.User.Username()
		password, _ = u.User.Password()
		if (username != "" || password != "") && strings.TrimSpace(q.Get("kind")) == "" {
			kind = "generic"
		}
	}

	host := strings.Trim(strings.TrimSpace(u.Hostname()), "[]")
	port := 0
	if ps := strings.TrimSpace(u.Port()); ps != "" {
		port, _ = strconv.Atoi(ps)
	}
	hostPort := host
	if host != "" && port > 0 {
		hostPort = net.JoinHostPort(host, strconv.Itoa(port))
	}

	ctrlPort := 0
	if kind != "generic" {
		ctrlPort = 9001
		for _, k := range []string{"ctrl", "ui"} {
			if cpStr := strings.TrimSpace(q.Get(k)); cpStr != "" {
				if cp, convErr := strconv.Atoi(cpStr); convErr == nil && cp > 0 && cp <= 65535 {
					ctrlPort = cp
					break
				}
			}
		}
	}

	return CollabTarget{
		Kind:     kind,
		Scheme:   scheme,
		Host:     host,
		Port:     port,
		HostPort: hostPort,
		CtrlPort: ctrlPort,
		Username: username,
		Password: password,
	}
}

func dialProxyWithRetry(addr string, dialer *net.Dialer) (net.Conn, error) {
	if dialer == nil {
		dialer = &net.Dialer{Timeout: 6 * time.Second, KeepAlive: 15 * time.Second}
	}
	// Wi-Fi 瞬时切换或桌面端短暂重载监听时，首次拨号偶发瞬断；做 1 次短退避重试避免单包丢流。
	var (
		proxyConn net.Conn
		err       error
	)
	for attempt := 0; attempt < 2; attempt++ {
		perTry := 4 * time.Second
		if attempt == 1 {
			perTry = 3 * time.Second
		}
		ctx, cancel := context.WithTimeout(context.Background(), perTry)
		proxyConn, err = dialer.DialContext(ctx, "tcp", addr)
		cancel()
		if err == nil {
			return proxyConn, nil
		}
		if attempt == 0 {
			time.Sleep(180 * time.Millisecond)
		}
	}
	return nil, err
}

// forwardViaCollab 将 TUN 截获的 TCP 连接经由协同/外部代理转发，
// Qing 桌面端自动附带 X-Qing-App-Package 请求头以便桌面端识别真实安卓应用。
func forwardViaCollab(clientConn net.Conn, collabAddr, targetHost, pkg string, dialer *net.Dialer) error {
	return forwardViaCollabWithHook(clientConn, collabAddr, targetHost, pkg, dialer, nil)
}

// forwardViaCollabWithHook 与 forwardViaCollab 等价，但在确认代理可达后立即回调 onConnected。
func forwardViaCollabWithHook(clientConn net.Conn, collabAddr, targetHost, pkg string, dialer *net.Dialer, onConnected func()) error {
	return forwardViaCollabTargetWithHook(clientConn, ParseCollabTarget(collabAddr), targetHost, pkg, false, dialer, onConnected)
}

// forwardViaCollabTargetWithHook 按目标类型（Qing / 外部 HTTP / 外部 SOCKS5）与明文 HTTP 标记执行转发。
func forwardViaCollabTargetWithHook(
	clientConn net.Conn,
	target CollabTarget,
	targetHost, pkg string,
	isPlainHTTP bool,
	dialer *net.Dialer,
	onConnected func(),
) error {
	if target.HostPort == "" {
		return &CollabTransportError{Err: fmt.Errorf("proxy target address is empty")}
	}
	if target.Scheme == "socks5" {
		return forwardViaSocks5(clientConn, target, targetHost, dialer, onConnected)
	}
	if target.IsGeneric() && isPlainHTTP {
		return forwardPlainHTTPViaProxy(clientConn, target, targetHost, dialer, onConnected)
	}
	return forwardViaHTTPConnect(clientConn, target, targetHost, pkg, dialer, onConnected)
}

func forwardViaHTTPConnect(
	clientConn net.Conn,
	target CollabTarget,
	targetHost, pkg string,
	dialer *net.Dialer,
	onConnected func(),
) error {
	proxyConn, err := dialProxyWithRetry(target.HostPort, dialer)
	if err != nil {
		return &CollabTransportError{Err: fmt.Errorf("dial proxy %s failed: %w", target.DisplayAddr(), err)}
	}
	defer proxyConn.Close()
	tuneTCPConn(proxyConn)

	var reqBuf strings.Builder
	reqBuf.WriteString("CONNECT ")
	reqBuf.WriteString(targetHost)
	reqBuf.WriteString(" HTTP/1.1\r\nHost: ")
	reqBuf.WriteString(targetHost)
	reqBuf.WriteString("\r\nProxy-Connection: keep-alive\r\n")
	if auth := target.ProxyAuthHeader(); auth != "" {
		reqBuf.WriteString("Proxy-Authorization: ")
		reqBuf.WriteString(auth)
		reqBuf.WriteString("\r\n")
	}
	if !target.IsGeneric() && pkg != "" {
		reqBuf.WriteString("X-Qing-App-Package: ")
		reqBuf.WriteString(pkg)
		reqBuf.WriteString("\r\n")
	}
	reqBuf.WriteString("\r\n")

	_ = proxyConn.SetWriteDeadline(time.Now().Add(6 * time.Second))
	if _, err := io.WriteString(proxyConn, reqBuf.String()); err != nil {
		return &CollabTransportError{Err: fmt.Errorf("write CONNECT request failed: %w", err)}
	}
	_ = proxyConn.SetWriteDeadline(time.Time{})

	_ = proxyConn.SetReadDeadline(time.Now().Add(8 * time.Second))
	br := bufio.NewReaderSize(proxyConn, 16*1024)
	statusLine, err := br.ReadString('\n')
	if err != nil {
		return &CollabTransportError{Err: fmt.Errorf("read CONNECT status failed: %w", err)}
	}
	trimmedStatus := strings.TrimSpace(statusLine)
	if !strings.HasPrefix(trimmedStatus, "HTTP/") {
		return &CollabTransportError{Err: fmt.Errorf("invalid proxy response: %s", trimmedStatus)}
	}
	if !strings.Contains(trimmedStatus, " 200") {
		// 407 认证失败属于代理配置异常，归类为传输/通道错误以触发异常提示。
		if strings.Contains(trimmedStatus, " 407") {
			return &CollabTransportError{Err: fmt.Errorf("proxy auth failed: %s", trimmedStatus)}
		}
		// 收到其他规范 HTTP 状态行（如 403 网关拦截 / 502 上游不可达）证明代理本身连通，
		// 必须回调 onConnected 避免业务拦截误触协同断流告警。
		if onConnected != nil {
			onConnected()
		}
		return fmt.Errorf("CONNECT rejected: %s", trimmedStatus)
	}
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			return &CollabTransportError{Err: fmt.Errorf("read CONNECT headers failed: %w", err)}
		}
		if line == "\r\n" || line == "\n" {
			break
		}
	}
	_ = proxyConn.SetReadDeadline(time.Time{})
	if onConnected != nil {
		onConnected()
	}

	relayBidirectional(clientConn, proxyConn, br)
	return nil
}

// forwardPlainHTTPViaProxy 将明文 HTTP 请求改写为标准 HTTP 代理 absolute-form（GET http://host/path HTTP/1.1）
// 发往外部 HTTP 代理，解决部分外部代理拒绝或无法解析明文 80 端口 CONNECT 的问题。
func forwardPlainHTTPViaProxy(
	clientConn net.Conn,
	target CollabTarget,
	targetHost string,
	dialer *net.Dialer,
	onConnected func(),
) error {
	cr := bufio.NewReaderSize(clientConn, 16*1024)
	_ = clientConn.SetReadDeadline(time.Now().Add(8 * time.Second))
	reqLine, err := cr.ReadString('\n')
	if err != nil {
		_ = clientConn.SetReadDeadline(time.Time{})
		return err
	}
	var hdrLines []string
	totalBytes := len(reqLine)
	const maxHeaderBytes = 64 * 1024
	for {
		line, rerr := cr.ReadString('\n')
		if rerr != nil {
			_ = clientConn.SetReadDeadline(time.Time{})
			return rerr
		}
		totalBytes += len(line)
		if totalBytes > maxHeaderBytes {
			_ = clientConn.SetReadDeadline(time.Time{})
			return fmt.Errorf("HTTP request headers too large")
		}
		if line == "\r\n" || line == "\n" {
			break
		}
		hdrLines = append(hdrLines, line)
	}
	_ = clientConn.SetReadDeadline(time.Time{})

	parts := strings.SplitN(strings.TrimRight(reqLine, "\r\n"), " ", 3)
	if len(parts) != 3 || !strings.HasPrefix(parts[2], "HTTP/") {
		// 畸形首包：无损回放并退回 HTTP CONNECT
		var raw bytes.Buffer
		raw.WriteString(reqLine)
		for _, l := range hdrLines {
			raw.WriteString(l)
		}
		raw.WriteString("\r\n")
		replay := &bufferedClientConn{Conn: clientConn, r: io.MultiReader(bytes.NewReader(raw.Bytes()), cr)}
		return forwardViaHTTPConnect(replay, target, targetHost, "", dialer, onConnected)
	}

	method, reqTarget, proto := parts[0], parts[1], parts[2]
	hostHeader := ""
	isUpgrade := false
	for _, l := range hdrLines {
		colon := strings.IndexByte(l, ':')
		if colon <= 0 {
			continue
		}
		k := strings.TrimSpace(l[:colon])
		v := strings.TrimSpace(l[colon+1:])
		if strings.EqualFold(k, "Host") && hostHeader == "" {
			hostHeader = v
		} else if strings.EqualFold(k, "Upgrade") && v != "" {
			isUpgrade = true
		}
	}

	effHost := hostHeader
	if effHost == "" {
		effHost = targetHost
		if strings.HasSuffix(effHost, ":80") {
			effHost = strings.TrimSuffix(effHost, ":80")
		}
	}

	absTarget := reqTarget
	if !strings.HasPrefix(strings.ToLower(reqTarget), "http://") &&
		!strings.HasPrefix(strings.ToLower(reqTarget), "https://") &&
		reqTarget != "*" {
		if !strings.HasPrefix(reqTarget, "/") {
			reqTarget = "/" + reqTarget
		}
		absTarget = "http://" + effHost + reqTarget
	}

	var out bytes.Buffer
	out.WriteString(method)
	out.WriteByte(' ')
	out.WriteString(absTarget)
	out.WriteByte(' ')
	out.WriteString(proto)
	out.WriteString("\r\n")

	hasHost := false
	for _, l := range hdrLines {
		colon := strings.IndexByte(l, ':')
		if colon > 0 {
			k := strings.TrimSpace(l[:colon])
			if strings.EqualFold(k, "Proxy-Connection") || strings.EqualFold(k, "Proxy-Authorization") {
				continue
			}
			if !isUpgrade && strings.EqualFold(k, "Connection") {
				continue
			}
			if strings.EqualFold(k, "Host") {
				hasHost = true
			}
		}
		out.WriteString(l)
	}
	if !hasHost && effHost != "" {
		out.WriteString("Host: ")
		out.WriteString(effHost)
		out.WriteString("\r\n")
	}
	if auth := target.ProxyAuthHeader(); auth != "" {
		out.WriteString("Proxy-Authorization: ")
		out.WriteString(auth)
		out.WriteString("\r\n")
	}
	if !isUpgrade {
		out.WriteString("Connection: close\r\nProxy-Connection: close\r\n")
	}
	out.WriteString("\r\n")

	proxyConn, err := dialProxyWithRetry(target.HostPort, dialer)
	if err != nil {
		return &CollabTransportError{Err: fmt.Errorf("dial HTTP proxy %s failed: %w", target.DisplayAddr(), err)}
	}
	defer proxyConn.Close()
	tuneTCPConn(proxyConn)

	_ = proxyConn.SetWriteDeadline(time.Now().Add(6 * time.Second))
	if _, err := proxyConn.Write(out.Bytes()); err != nil {
		return &CollabTransportError{Err: fmt.Errorf("write HTTP proxy request failed: %w", err)}
	}
	_ = proxyConn.SetWriteDeadline(time.Time{})

	if onConnected != nil {
		onConnected()
	}

	relayClient := &bufferedClientConn{Conn: clientConn, r: cr}
	relayBidirectional(relayClient, proxyConn, proxyConn)
	return nil
}

type bufferedClientConn struct {
	net.Conn
	r io.Reader
}

func (c *bufferedClientConn) Read(p []byte) (int, error) {
	return c.r.Read(p)
}

func (c *bufferedClientConn) CloseWrite() error {
	if cw, ok := c.Conn.(interface{ CloseWrite() error }); ok {
		return cw.CloseWrite()
	}
	return errors.New("underlying conn does not support CloseWrite")
}

// socks5Handshake 执行 RFC 1928 握手与 RFC 1929 用户名密码认证。
func socks5Handshake(proxyConn net.Conn, target CollabTarget) error {
	hasAuth := target.Username != "" || target.Password != ""
	var greeting []byte
	if hasAuth {
		greeting = []byte{0x05, 0x02, 0x00, 0x02}
	} else {
		greeting = []byte{0x05, 0x01, 0x00}
	}
	if _, err := proxyConn.Write(greeting); err != nil {
		return &CollabTransportError{Err: fmt.Errorf("SOCKS5 greeting write failed: %w", err)}
	}
	var methodResp [2]byte
	if _, err := io.ReadFull(proxyConn, methodResp[:]); err != nil {
		return &CollabTransportError{Err: fmt.Errorf("SOCKS5 greeting read failed: %w", err)}
	}
	if methodResp[0] != 0x05 {
		return &CollabTransportError{Err: fmt.Errorf("target is not a SOCKS5 proxy (ver=0x%02x)", methodResp[0])}
	}
	switch methodResp[1] {
	case 0x00:
		return nil
	case 0x02:
		if !hasAuth {
			return &CollabTransportError{Err: fmt.Errorf("SOCKS5 proxy requires auth")}
		}
		if len(target.Username) > 255 || len(target.Password) > 255 {
			return &CollabTransportError{Err: fmt.Errorf("SOCKS5 credentials exceed 255 bytes")}
		}
		authReq := make([]byte, 0, 3+len(target.Username)+len(target.Password))
		authReq = append(authReq, 0x01, byte(len(target.Username)))
		authReq = append(authReq, target.Username...)
		authReq = append(authReq, byte(len(target.Password)))
		authReq = append(authReq, target.Password...)
		if _, err := proxyConn.Write(authReq); err != nil {
			return &CollabTransportError{Err: fmt.Errorf("SOCKS5 auth write failed: %w", err)}
		}
		var authResp [2]byte
		if _, err := io.ReadFull(proxyConn, authResp[:]); err != nil {
			return &CollabTransportError{Err: fmt.Errorf("SOCKS5 auth read failed: %w", err)}
		}
		if authResp[1] != 0x00 {
			return &CollabTransportError{Err: fmt.Errorf("SOCKS5 auth failed (invalid username or password)")}
		}
		return nil
	case 0xFF:
		if hasAuth {
			return &CollabTransportError{Err: fmt.Errorf("SOCKS5 proxy rejected auth methods")}
		}
		return &CollabTransportError{Err: fmt.Errorf("SOCKS5 proxy requires username/password auth")}
	default:
		return &CollabTransportError{Err: fmt.Errorf("SOCKS5 unsupported auth method: 0x%02x", methodResp[1])}
	}
}

func forwardViaSocks5(
	clientConn net.Conn,
	target CollabTarget,
	targetHost string,
	dialer *net.Dialer,
	onConnected func(),
) error {
	proxyConn, err := dialProxyWithRetry(target.HostPort, dialer)
	if err != nil {
		return &CollabTransportError{Err: fmt.Errorf("dial SOCKS5 proxy %s failed: %w", target.DisplayAddr(), err)}
	}
	defer proxyConn.Close()
	tuneTCPConn(proxyConn)

	_ = proxyConn.SetDeadline(time.Now().Add(8 * time.Second))
	if err := socks5Handshake(proxyConn, target); err != nil {
		return err
	}

	dstHost, dstPortStr, err := net.SplitHostPort(targetHost)
	if err != nil {
		return fmt.Errorf("invalid target host %q: %w", targetHost, err)
	}
	dstPort, err := strconv.Atoi(dstPortStr)
	if err != nil || dstPort <= 0 || dstPort > 65535 {
		return fmt.Errorf("invalid target port %q", dstPortStr)
	}

	req := make([]byte, 0, 7+len(dstHost))
	req = append(req, 0x05, 0x01, 0x00) // VER=5, CMD=CONNECT, RSV=0
	if ip := net.ParseIP(strings.Trim(dstHost, "[]")); ip != nil {
		if ip4 := ip.To4(); ip4 != nil {
			req = append(req, 0x01)
			req = append(req, ip4...)
		} else {
			req = append(req, 0x04)
			req = append(req, ip.To16()...)
		}
	} else {
		if len(dstHost) > 255 {
			return fmt.Errorf("target hostname exceeds 255 bytes")
		}
		req = append(req, 0x03, byte(len(dstHost)))
		req = append(req, dstHost...)
	}
	var portBuf [2]byte
	binary.BigEndian.PutUint16(portBuf[:], uint16(dstPort))
	req = append(req, portBuf[:]...)

	if _, err := proxyConn.Write(req); err != nil {
		return &CollabTransportError{Err: fmt.Errorf("SOCKS5 CONNECT write failed: %w", err)}
	}

	var hdr [4]byte
	if _, err := io.ReadFull(proxyConn, hdr[:]); err != nil {
		return &CollabTransportError{Err: fmt.Errorf("SOCKS5 CONNECT read failed: %w", err)}
	}
	if hdr[0] != 0x05 {
		return &CollabTransportError{Err: fmt.Errorf("SOCKS5 invalid reply version: 0x%02x", hdr[0])}
	}
	// 消费 BND.ADDR + BND.PORT
	switch hdr[3] {
	case 0x01:
		var skip [4 + 2]byte
		if _, err := io.ReadFull(proxyConn, skip[:]); err != nil {
			return &CollabTransportError{Err: fmt.Errorf("SOCKS5 read IPv4 bind failed: %w", err)}
		}
	case 0x04:
		var skip [16 + 2]byte
		if _, err := io.ReadFull(proxyConn, skip[:]); err != nil {
			return &CollabTransportError{Err: fmt.Errorf("SOCKS5 read IPv6 bind failed: %w", err)}
		}
	case 0x03:
		var l [1]byte
		if _, err := io.ReadFull(proxyConn, l[:]); err != nil {
			return &CollabTransportError{Err: fmt.Errorf("SOCKS5 read domain len failed: %w", err)}
		}
		skip := make([]byte, int(l[0])+2)
		if _, err := io.ReadFull(proxyConn, skip); err != nil {
			return &CollabTransportError{Err: fmt.Errorf("SOCKS5 read domain bind failed: %w", err)}
		}
	default:
		return &CollabTransportError{Err: fmt.Errorf("SOCKS5 unknown address type: 0x%02x", hdr[3])}
	}
	_ = proxyConn.SetDeadline(time.Time{})

	if hdr[1] != 0x00 {
		// 收到规范 SOCKS5 业务错误（如上游不可达 / 规则拒绝）说明代理本身可达。
		if onConnected != nil {
			onConnected()
		}
		return fmt.Errorf("SOCKS5 CONNECT rejected (rep=0x%02x)", hdr[1])
	}
	if onConnected != nil {
		onConnected()
	}
	relayBidirectional(clientConn, proxyConn, proxyConn)
	return nil
}

// ProbeExternalProxy 对外部 HTTP / SOCKS5 代理执行轻量协议握手探测（绝不探测 9001 端口）：
//   - SOCKS5：执行 RFC 1928/1929 握手与账号密码校验；
//   - HTTP：建连后发送轻量本地探测，校验确为 HTTP 代理并识别 407 认证失败。
func ProbeExternalProxy(rawSpec string, timeout time.Duration, dialer *net.Dialer) (int64, error) {
	target := ParseCollabTarget(rawSpec)
	if target.Host == "" || target.Port <= 0 || target.Port > 65535 {
		return 0, fmt.Errorf("invalid proxy address (host:port required)")
	}
	if timeout <= 0 {
		timeout = 3 * time.Second
	}
	effDialer := dialer
	if effDialer == nil {
		effDialer = &net.Dialer{Timeout: timeout}
	}
	start := time.Now()
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	conn, err := effDialer.DialContext(ctx, "tcp", target.HostPort)
	cancel()
	if err != nil {
		return 0, fmt.Errorf("connect %s failed: %w", target.DisplayAddr(), err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(timeout))

	if target.Scheme == "socks5" {
		if err := socks5Handshake(conn, target); err != nil {
			return 0, err
		}
		return time.Since(start).Milliseconds(), nil
	}

	var req strings.Builder
	req.WriteString("CONNECT 127.0.0.1:0 HTTP/1.1\r\nHost: 127.0.0.1:0\r\n")
	if auth := target.ProxyAuthHeader(); auth != "" {
		req.WriteString("Proxy-Authorization: ")
		req.WriteString(auth)
		req.WriteString("\r\n")
	}
	req.WriteString("Connection: close\r\n\r\n")
	if _, err := io.WriteString(conn, req.String()); err != nil {
		return 0, fmt.Errorf("HTTP proxy handshake write failed: %w", err)
	}
	br := bufio.NewReaderSize(conn, 2048)
	statusLine, err := br.ReadString('\n')
	if err != nil {
		return 0, fmt.Errorf("no HTTP proxy response (check if SOCKS5): %w", err)
	}
	trimmed := strings.TrimSpace(statusLine)
	if !strings.HasPrefix(trimmed, "HTTP/") {
		return 0, fmt.Errorf("invalid HTTP proxy response: %s", trimmed)
	}
	if strings.Contains(trimmed, " 407") {
		return 0, fmt.Errorf("HTTP 407 proxy auth failed")
	}
	return time.Since(start).Milliseconds(), nil
}

// halfCloseIdleReader 在对端发送 EOF 半关闭后，为剩余单向流提供滚动空闲超时（每次成功读到数据刷新超时），
// 既避免 15 秒固定墙钟超时误杀慢响应/大文件下载/SSE，又能回收真正假死的半开连接。
type halfCloseIdleReader struct {
	r       io.Reader
	conn    net.Conn
	armed   *atomic.Bool
	idleDur time.Duration
}

func (h *halfCloseIdleReader) Read(p []byte) (int, error) {
	if h.armed.Load() {
		_ = h.conn.SetReadDeadline(time.Now().Add(h.idleDur))
	}
	n, err := h.r.Read(p)
	if n > 0 && h.armed.Load() {
		_ = h.conn.SetReadDeadline(time.Now().Add(h.idleDur))
	}
	return n, err
}

// relayBidirectional 执行双向流转发：一侧正常 EOF 时执行半关闭并启动滚动空闲超时，
// 防止某侧意外丢包后另一侧 goroutine 永久挂起，同时不截断仍在传输的慢响应或大文件。
func relayBidirectional(clientConn, proxyConn net.Conn, proxyReader io.Reader) {
	const halfCloseIdle = 90 * time.Second
	var (
		wg          sync.WaitGroup
		proxyArmed  atomic.Bool
		clientArmed atomic.Bool
	)
	guardedProxyR := &halfCloseIdleReader{r: proxyReader, conn: proxyConn, armed: &proxyArmed, idleDur: halfCloseIdle}
	guardedClientR := &halfCloseIdleReader{r: clientConn, conn: clientConn, armed: &clientArmed, idleDur: halfCloseIdle}

	wg.Add(2)
	go func() {
		defer wg.Done()
		_, copyErr := io.Copy(proxyConn, guardedClientR)
		if cw, ok := proxyConn.(interface{ CloseWrite() error }); ok {
			_ = cw.CloseWrite()
		}
		if copyErr != nil {
			_ = proxyConn.SetReadDeadline(time.Now().Add(3 * time.Second))
		} else {
			proxyArmed.Store(true)
			_ = proxyConn.SetReadDeadline(time.Now().Add(halfCloseIdle))
		}
	}()
	go func() {
		defer wg.Done()
		_, copyErr := io.Copy(clientConn, guardedProxyR)
		if cw, ok := clientConn.(interface{ CloseWrite() error }); ok {
			_ = cw.CloseWrite()
		}
		if copyErr != nil {
			_ = clientConn.SetReadDeadline(time.Now().Add(3 * time.Second))
		} else {
			clientArmed.Store(true)
			_ = clientConn.SetReadDeadline(time.Now().Add(halfCloseIdle))
		}
	}()
	wg.Wait()
}

// PingCollab 探测目标地址是否为 qing 桌面端。
func PingCollab(rawAddr string, timeout time.Duration) (*CollabPingResult, error) {
	return PingCollabWithDialer(rawAddr, timeout, nil)
}

// PingCollabWithDialer 使用自定义受保护拨号器探测目标地址是否为 qing 桌面端：
//   - 支持完整 URL（如扫码得到的 http://192.168.1.10:9000/?ui=9001）或纯 host:port；
//   - 桌面端停抓时代理端口（9000）已停止监听，并行竞速探测常驻控制端口（ui 参数或 9001）与代理端口；
//   - VPN 运行中通过受保护且优先绑定物理局域网网卡的 dialer 发包，杜绝双网走错网卡或回环。
func PingCollabWithDialer(rawAddr string, timeout time.Duration, dialer *net.Dialer) (*CollabPingResult, error) {
	return PingCollabWithContext(context.Background(), rawAddr, timeout, dialer)
}

// PingCollabWithContext 在支持外部取消的上下文下并行竞速探测候选端口，任一有效命中即立即返回并取消其余请求。
func PingCollabWithContext(parentCtx context.Context, rawAddr string, timeout time.Duration, dialer *net.Dialer) (*CollabPingResult, error) {
	candidates, host, givenPort := buildPingCandidates(rawAddr)
	if len(candidates) == 0 {
		return nil, fmt.Errorf("代理地址为空")
	}
	if timeout <= 0 {
		timeout = 1500 * time.Millisecond
	}
	if parentCtx == nil {
		parentCtx = context.Background()
	}

	raceCtx, cancel := context.WithTimeout(parentCtx, timeout)
	defer cancel()

	effDialer := dialer
	if effDialer == nil {
		effDialer = &net.Dialer{Timeout: timeout, KeepAlive: 15 * time.Second}
	}
	tr := &http.Transport{
		Proxy:             nil,
		DisableKeepAlives: true,
		DialContext:       effDialer.DialContext,
	}
	defer tr.CloseIdleConnections()

	client := &http.Client{
		Transport: tr,
	}

	type attemptRes struct {
		ep  string
		res *CollabPingResult
		err error
	}
	ch := make(chan attemptRes, len(candidates))

	// 主候选（常驻控制端口）零延迟发出；其余候选延后 40ms 并发竞速，
	// 正常连接通常仅产生 1 次请求，同时避免停抓/防火墙丢包端口串行拖慢超时。
	const secondaryStagger = 40 * time.Millisecond
	for idx, ep := range candidates {
		go func(i int, target string) {
			if i > 0 {
				timer := time.NewTimer(secondaryStagger)
				select {
				case <-timer.C:
				case <-raceCtx.Done():
					timer.Stop()
					ch <- attemptRes{ep: target, err: raceCtx.Err()}
					return
				}
			}
			res, err := pingSingleEndpoint(raceCtx, client, target)
			ch <- attemptRes{ep: target, res: res, err: err}
		}(idx, ep)
	}

	var lastErr error
	for range candidates {
		a := <-ch
		if a.err == nil && a.res != nil && a.res.Qing {
			cancel()
			res := a.res
			pPort := res.ProxyPort
			if pPort <= 0 {
				pPort = givenPort
			}
			if pPort <= 0 {
				pPort = 9000
			}
			uiPort := res.UIPort
			if uiPort <= 0 {
				uiPort = 9001
			}
			if host != "" {
				res.ProxyAddr = net.JoinHostPort(host, strconv.Itoa(pPort))
				res.ControlAddr = net.JoinHostPort(host, strconv.Itoa(uiPort))
			} else {
				res.ProxyAddr = a.ep
				res.ControlAddr = a.ep
			}
			return res, nil
		}
		if a.err != nil && !errors.Is(a.err, context.Canceled) {
			lastErr = a.err
		}
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("无法连接桌面端 qing")
	}
	return nil, lastErr
}

func pingSingleEndpoint(ctx context.Context, client *http.Client, addr string) (*CollabPingResult, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+addr+"/qing/ping", nil)
	if err != nil {
		return nil, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	var out CollabPingResult
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64*1024)).Decode(&out); err != nil {
		return nil, err
	}
	if !out.Qing {
		return nil, fmt.Errorf("目标不是 qing 抓包代理")
	}
	return &out, nil
}

func buildPingCandidates(raw string) ([]string, string, int) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil, "", 0
	}
	parseTarget := s
	if !strings.Contains(parseTarget, "://") {
		parseTarget = "http://" + parseTarget
	}
	var host string
	var port int
	var uiPort int
	if u, err := url.Parse(parseTarget); err == nil && u.Hostname() != "" {
		host = u.Hostname()
		if ps := u.Port(); ps != "" {
			port, _ = strconv.Atoi(ps)
		}
		if qs := strings.TrimSpace(u.Query().Get("ui")); qs != "" {
			uiPort, _ = strconv.Atoi(qs)
		}
	}
	if host == "" {
		norm := normalizeHostPort(s)
		if norm == "" {
			return nil, "", 0
		}
		h, ps, err := net.SplitHostPort(norm)
		if err == nil {
			host = h
			port, _ = strconv.Atoi(ps)
		} else {
			host = norm
		}
	}

	var out []string
	seen := map[string]struct{}{}
	add := func(p int) {
		if p <= 0 || host == "" {
			return
		}
		ep := net.JoinHostPort(host, strconv.Itoa(p))
		if _, ok := seen[ep]; !ok {
			seen[ep] = struct{}{}
			out = append(out, ep)
		}
	}
	// 优先探测常驻控制端口（停抓与抓包状态下始终在线），再回退代理端口，减少无谓拒绝往返。
	if uiPort > 0 {
		add(uiPort)
	}
	add(9001)
	if port > 0 {
		add(port)
	}
	if port == 0 {
		add(9000)
	}
	return out, host, port
}

// PushAppInfo 向目标 qing（桌面端或本机单体内核）推送应用名称与图标全量表。
func PushAppInfo(addr, device string, apps []AppInfoItem) (int, int, error) {
	return PushAppInfoWithDialer(addr, device, apps, nil)
}

// PushAppInfoWithDialer 使用受保护拨号器向目标 qing 推送应用名称与图标表。
func PushAppInfoWithDialer(addr, device string, apps []AppInfoItem, dialer *net.Dialer) (int, int, error) {
	addr = normalizeHostPort(addr)
	if addr == "" {
		return 0, 0, fmt.Errorf("代理地址为空")
	}
	payload := appInfoPushBody{
		Version:     1,
		Device:      device,
		GeneratedAt: time.Now().UnixMilli(),
		Apps:        apps,
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return 0, 0, err
	}
	tr := &http.Transport{
		Proxy:             nil,
		DisableKeepAlives: true,
	}
	if dialer != nil {
		tr.DialContext = dialer.DialContext
	}
	defer tr.CloseIdleConnections()

	client := &http.Client{
		Timeout:   15 * time.Second,
		Transport: tr,
	}
	resp, err := client.Post("http://"+addr+"/qing/appinfo", "application/json", bytes.NewReader(body))
	if err != nil {
		return 0, 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return 0, 0, fmt.Errorf("HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(b)))
	}
	var res struct {
		OK    bool `json:"ok"`
		Count int  `json:"count"`
		Icons int  `json:"icons"`
	}
	_ = json.NewDecoder(io.LimitReader(resp.Body, 8*1024)).Decode(&res)
	return res.Count, res.Icons, nil
}

func normalizeHostPort(addr string) string {
	addr = strings.TrimSpace(addr)
	addr = strings.TrimPrefix(addr, "http://")
	addr = strings.TrimPrefix(addr, "https://")
	if idx := strings.IndexByte(addr, '/'); idx >= 0 {
		addr = addr[:idx]
	}
	if idx := strings.IndexByte(addr, '?'); idx >= 0 {
		addr = addr[:idx]
	}
	return strings.TrimSpace(addr)
}
