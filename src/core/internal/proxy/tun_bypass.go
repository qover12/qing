package proxy

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"strings"
	"syscall"
)

const (
	// TUNBypassOff 关闭第三方 TUN 绕过，所有出站请求遵循系统路由（出厂默认）。
	TUNBypassOff = "off"
	// TUNBypassRemote 仅远程设备（手机/局域网其他主机）的直连出站流量绕过第三方 TUN，本机流量仍跟随系统路由。
	TUNBypassRemote = "remote"
	// TUNBypassAll 所有直连出站流量均绕过第三方 TUN（通过物理出口网卡直连）。
	TUNBypassAll = "all"
)

// NormalizeTUNBypassMode 规范化第三方 TUN 绕过模式字符串；空值回落为 TUNBypassOff。
func NormalizeTUNBypassMode(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", TUNBypassOff:
		return TUNBypassOff
	case TUNBypassRemote:
		return TUNBypassRemote
	case TUNBypassAll:
		return TUNBypassAll
	default:
		return strings.ToLower(strings.TrimSpace(raw))
	}
}

// ValidateTUNBypassMode 校验第三方 TUN 绕过模式取值。
func ValidateTUNBypassMode(raw string) error {
	switch NormalizeTUNBypassMode(raw) {
	case TUNBypassOff, TUNBypassRemote, TUNBypassAll:
		return nil
	default:
		return fmt.Errorf("无效的第三方 TUN 绕过模式 %q（允许值：off / remote / all）", raw)
	}
}

// SetTUNBypassMode 设置第三方 TUN 绕过模式，切换时自动清缓存并作废旧空闲连接。
func (s *Server) SetTUNBypassMode(mode string) error {
	if err := ValidateTUNBypassMode(mode); err != nil {
		return err
	}
	norm := NormalizeTUNBypassMode(mode)
	prev := s.TUNBypassMode()
	s.tunBypassMode.Store(norm)
	if prev != norm {
		s.ClearDNSCache()
	}
	return nil
}

// TUNBypassMode 返回当前生效的第三方 TUN 绕过模式。
func (s *Server) TUNBypassMode() string {
	if s == nil {
		return TUNBypassOff
	}
	if v, ok := s.tunBypassMode.Load().(string); ok && v != "" {
		return v
	}
	return TUNBypassOff
}

// SetTUNBypassOutbound 注入绕过第三方 TUN 所用的物理出口绑卡控制与主/备 DNS 解析器。
// 与 SetOutboundDialControl（内置 Wintun TUN 防环）相互独立，避免内置 TUN 启停覆盖本配置。
func (s *Server) SetTUNBypassOutbound(
	ctl func(network, address string, c syscall.RawConn) error,
	primaryRes, fallbackRes *net.Resolver,
) {
	if s == nil {
		return
	}
	if ctl == nil {
		s.tunBypassCtl.Store((func(string, string, syscall.RawConn) error)(nil))
	} else {
		s.tunBypassCtl.Store(ctl)
	}
	s.tunBypassPrimaryRes.Store(primaryRes)
	s.tunBypassFallbackRes.Store(fallbackRes)
	if s.bypassDNSCache != nil {
		s.bypassDNSCache.Clear()
	}
	s.closeIdleUpstreams()
}

func (s *Server) tunBypassControl() func(network, address string, c syscall.RawConn) error {
	if s == nil {
		return nil
	}
	if v, ok := s.tunBypassCtl.Load().(func(string, string, syscall.RawConn) error); ok {
		return v
	}
	return nil
}

func (s *Server) tunBypassResolvers() (primary, fallback *net.Resolver) {
	if s == nil {
		return nil, nil
	}
	if v, ok := s.tunBypassPrimaryRes.Load().(*net.Resolver); ok {
		primary = v
	}
	if v, ok := s.tunBypassFallbackRes.Load().(*net.Resolver); ok {
		fallback = v
	}
	return primary, fallback
}

// SetOnNetChange 注册本机网卡/IP 变化回调（由 hostswatch 触发），供上层重新探测物理出口网卡。
func (s *Server) SetOnNetChange(fn func()) {
	if s == nil {
		return
	}
	if fn == nil {
		s.onNetChange.Store((func())(nil))
		return
	}
	s.onNetChange.Store(fn)
}

func (s *Server) notifyNetChange() {
	if s == nil {
		return
	}
	if fn, ok := s.onNetChange.Load().(func()); ok && fn != nil {
		fn()
	}
}

// isLocalClientIP 判断客户端地址是否属于本机（回环或当前本机网卡地址）。
func isLocalClientIP(clientAddr string) bool {
	h := strings.TrimSpace(clientAddr)
	if h == "" {
		return true
	}
	if host, _, err := net.SplitHostPort(h); err == nil && host != "" {
		h = host
	}
	h = strings.Trim(h, "[]")
	if h == "" {
		return true
	}
	if ip := net.ParseIP(h); ip != nil && ip.IsLoopback() {
		return true
	}
	return isLocalIPv4(h)
}

// shouldBypassThirdPartyTUN 判断某次会话是否应绕过本机第三方 TUN。
func (s *Server) shouldBypassThirdPartyTUN(f *Flow) bool {
	if s == nil || s.outboundDialControl() != nil {
		return false
	}
	mode := s.TUNBypassMode()
	if mode == TUNBypassOff {
		return false
	}
	if s.tunBypassControl() == nil && s.tunBypassPrimaryResVal() == nil && s.tunBypassFallbackResVal() == nil {
		return false
	}
	if mode == TUNBypassAll {
		return true
	}
	if mode == TUNBypassRemote {
		if f == nil {
			return false
		}
		client := f.ClientIP
		if client == "" {
			client = f.ClientAddr
		}
		return !isLocalClientIP(client)
	}
	return false
}

func (s *Server) tunBypassPrimaryResVal() *net.Resolver {
	p, _ := s.tunBypassResolvers()
	return p
}

func (s *Server) tunBypassFallbackResVal() *net.Resolver {
	_, fb := s.tunBypassResolvers()
	return fb
}

// shouldBypassThirdPartyTUNForCtx 根据请求上下文（Flow 或 dialClientAddr）判断是否绕过第三方 TUN。
func (s *Server) shouldBypassThirdPartyTUNForCtx(ctx context.Context) bool {
	if s == nil || s.outboundDialControl() != nil {
		return false
	}
	mode := s.TUNBypassMode()
	if mode == TUNBypassOff {
		return false
	}
	if s.tunBypassControl() == nil && s.tunBypassPrimaryResVal() == nil && s.tunBypassFallbackResVal() == nil {
		return false
	}
	if mode == TUNBypassAll {
		return true
	}
	if mode == TUNBypassRemote {
		if f, _ := ctx.Value(dialFlowKey{}).(*Flow); f != nil {
			client := f.ClientIP
			if client == "" {
				client = f.ClientAddr
			}
			return !isLocalClientIP(client)
		}
		if addr := dialClientAddrFrom(ctx); addr != "" {
			return !isLocalClientIP(addr)
		}
		return false
	}
	return false
}

// tunBypassNeedsPoolIsolation 判定是否需要把当前请求切到独立的物理直连连接池。
// 仅在 remote 模式下需要隔离：避免本机流量（可能走系统 TUN）与远程设备流量（走物理网卡）串用同一连接池。
func (s *Server) tunBypassNeedsPoolIsolation(f *Flow) bool {
	return s.TUNBypassMode() == TUNBypassRemote && s.shouldBypassThirdPartyTUN(f)
}

// tunBypassTransport 返回专供第三方 TUN 绕过流量复用的独立连接池 transport（h1/h2 各一份）。
func (s *Server) tunBypassTransport(base *http.Transport) *http.Transport {
	if s == nil || base == nil {
		return base
	}
	if s.transportH2 != nil && base == s.transportH2 && s.tunBypassH2 != nil {
		return s.tunBypassH2
	}
	if s.tunBypassH1 != nil {
		return s.tunBypassH1
	}
	return base
}

// outboundDialerHooks 统一决定本次出站拨号应使用的 socket Control、优先/兜底 DNS 解析器，以及是否走隔离的绕过 DNS 缓存。
// 优先级：内置 Wintun TUN 防环钩子 > 第三方 TUN 绕过钩子 > 系统默认。
func (s *Server) outboundDialerHooks(ctx context.Context) (
	ctl func(network, address string, c syscall.RawConn) error,
	primaryRes *net.Resolver,
	fallbackRes *net.Resolver,
	useBypassCache bool,
) {
	if s == nil {
		return nil, nil, nil, false
	}
	if ownCtl := s.outboundDialControl(); ownCtl != nil {
		return ownCtl, s.outboundResolver(), nil, false
	}
	if s.shouldBypassThirdPartyTUNForCtx(ctx) {
		pRes, fbRes := s.tunBypassResolvers()
		return s.tunBypassControl(), pRes, fbRes, true
	}
	return nil, s.outboundResolver(), nil, false
}

// isFakeIP 判断 IP 字符串是否落入 RFC 2544 基准段 198.18.0.0/15（第三方 TUN 虚拟网卡常用 Fake-IP 段）。
func isFakeIP(ipStr string) bool {
	h := strings.TrimSpace(ipStr)
	if h == "" {
		return false
	}
	if host, _, err := net.SplitHostPort(h); err == nil && host != "" {
		h = host
	}
	return isFakeIPAddr(net.ParseIP(strings.Trim(h, "[]")))
}

func isFakeIPAddr(ip net.IP) bool {
	if ip == nil {
		return false
	}
	ip4 := ip.To4()
	return ip4 != nil && ip4[0] == 198 && (ip4[1] == 18 || ip4[1] == 19)
}

func allFakeIPAddrs(addrs []net.IPAddr) bool {
	if len(addrs) == 0 {
		return false
	}
	for _, a := range addrs {
		if !isFakeIPAddr(a.IP) {
			return false
		}
	}
	return true
}

// noteUpstreamNetworkHint 在上游请求失败且 ipt.apply(f) 已回填 f.ServerIP 后调用，
// 针对「命中第三方 TUN 虚拟网卡 Fake-IP（198.18.0.0/15）却发生断流/超时/取消」等常见环境冲突追加排障备注。
func noteUpstreamNetworkHint(f *Flow, err error) {
	if f == nil || err == nil {
		return
	}
	msg := strings.ToLower(err.Error())
	fakeIP := f.ServerIP
	if !isFakeIP(fakeIP) {
		fakeIP = ""
	}
	if fakeIP != "" || strings.Contains(msg, "198.18.") || strings.Contains(msg, "198.19.") {
		targetLabel := fakeIP
		if targetLabel == "" {
			targetLabel = "198.18.x.x"
		}
		appendFlowNote(f, fmt.Sprintf(
			"目标解析为 %s（疑似本机第三方 TUN/VPN 虚拟网卡 Fake-IP），连接被拦截或异常中断；可在「设置 → 代理与网络 → 透明抓包 → 出站绕过第三方 TUN」中开启绕过，或检查本机代理分流规则",
			targetLabel,
		))
		return
	}
	if strings.Contains(msg, "did not properly respond") {
		appendFlowNote(f, "上游连接超时（疑似经过本机 TUN/VPN 虚拟网卡或链路中断，请求未到达目标服务端）")
	}
}
