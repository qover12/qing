package proxy

import (
	"context"
	"fmt"
	"net"
	"net/http/httptrace"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// DefaultDNSCacheTTLSec 是应用层 DNS 缓存的默认过期时间（秒）。
	DefaultDNSCacheTTLSec = 60
	// MinDNSCacheTTLSec / MaxDNSCacheTTLSec 约束可配置 TTL 范围，防止过小抖动或长期陈旧。
	MinDNSCacheTTLSec = 5
	MaxDNSCacheTTLSec = 3600

	defaultDNSCacheMaxEntries = 2048
	dnsLookupHardTimeout      = 10 * time.Second
)

// ValidateDNSCacheTTLSec 校验 DNS 缓存 TTL 配置值；0 表示采用默认 60 秒。
func ValidateDNSCacheTTLSec(sec int) error {
	if sec == 0 {
		return nil
	}
	if sec < MinDNSCacheTTLSec || sec > MaxDNSCacheTTLSec {
		return fmt.Errorf("dns cache ttl must be between %d and %d seconds", MinDNSCacheTTLSec, MaxDNSCacheTTLSec)
	}
	return nil
}

type dnsCacheEntry struct {
	addrs     []net.IPAddr
	createdAt time.Time
	expiresAt time.Time
}

type dnsFlight struct {
	done  chan struct{}
	addrs []net.IPAddr
	err   error
}

// DNSCache 为代理出站与调试请求维护纯内存正向 DNS 解析缓存（域名 -> IP 列表）。
//
// 仅在内存态存续（重启自动清空），不缓存解析失败结果（不做负缓存），
// 并通过清空代数 gen 防止并发在途查询在清空/切环境后把陈旧 IP 写回缓存。
type DNSCache struct {
	enabled atomic.Bool
	ttlSec  atomic.Int64
	maxSize int

	mu      sync.RWMutex
	entries map[string]dnsCacheEntry
	gen     uint64

	inflightMu sync.Mutex
	inflight   map[string]*dnsFlight

	nowFn    func() time.Time
	lookupFn func(ctx context.Context, resolver *net.Resolver, host string) ([]net.IPAddr, error)
}

// NewDNSCache 创建默认开启（TTL 60 秒）的 DNS 缓存实例。
func NewDNSCache() *DNSCache {
	c := &DNSCache{
		maxSize:  defaultDNSCacheMaxEntries,
		entries:  make(map[string]dnsCacheEntry, 256),
		inflight: make(map[string]*dnsFlight),
	}
	c.enabled.Store(true)
	c.ttlSec.Store(DefaultDNSCacheTTLSec)
	return c
}

func (c *DNSCache) now() time.Time {
	if c != nil && c.nowFn != nil {
		return c.nowFn()
	}
	return time.Now()
}

// Enabled 返回当前是否启用应用层 DNS 缓存。
func (c *DNSCache) Enabled() bool {
	return c != nil && c.enabled.Load()
}

// TTLSec 返回当前生效的缓存有效期（秒）。
func (c *DNSCache) TTLSec() int {
	if c == nil {
		return DefaultDNSCacheTTLSec
	}
	v := int(c.ttlSec.Load())
	if v < MinDNSCacheTTLSec {
		return DefaultDNSCacheTTLSec
	}
	return v
}

// SetEnabled 更新开关状态；关闭时立即清空内存缓存，返回开关是否关闭或发生变更。
func (c *DNSCache) SetEnabled(on bool) (changed bool) {
	if c == nil {
		return false
	}
	prev := c.enabled.Swap(on)
	if !on {
		c.Clear()
	}
	return prev != on
}

// SetTTLSec 更新缓存有效期（0 表示恢复默认 60 秒），并按新 TTL 立刻收紧已有未过期条目的截止时间。
func (c *DNSCache) SetTTLSec(sec int) error {
	if err := ValidateDNSCacheTTLSec(sec); err != nil {
		return err
	}
	if sec == 0 {
		sec = DefaultDNSCacheTTLSec
	}
	if c == nil {
		return nil
	}
	c.ttlSec.Store(int64(sec))
	ttl := time.Duration(sec) * time.Second
	now := c.now()
	c.mu.Lock()
	for k, e := range c.entries {
		exp := e.createdAt.Add(ttl)
		if !now.Before(exp) {
			delete(c.entries, k)
			continue
		}
		if exp.Before(e.expiresAt) {
			e.expiresAt = exp
			c.entries[k] = e
		}
	}
	c.mu.Unlock()
	return nil
}

// Clear 清空全部内存 DNS 缓存条目并递增清空代数，返回清除的条数。
func (c *DNSCache) Clear() int {
	if c == nil {
		return 0
	}
	c.mu.Lock()
	n := len(c.entries)
	if n > 0 {
		c.entries = make(map[string]dnsCacheEntry, 256)
	}
	c.gen++
	c.mu.Unlock()
	return n
}

// Evict 驱逐单个域名的缓存条目（用于拨号全部失败后的即时自愈）。
func (c *DNSCache) Evict(host string) {
	if c == nil {
		return
	}
	key := normalizeDNSCacheHost(host)
	if key == "" {
		return
	}
	c.mu.Lock()
	delete(c.entries, key)
	c.mu.Unlock()
}

// Len 返回当前内存缓存中的未过期条目数。
func (c *DNSCache) Len() int {
	if c == nil {
		return 0
	}
	now := c.now()
	c.mu.RLock()
	n := 0
	for _, e := range c.entries {
		if now.Before(e.expiresAt) {
			n++
		}
	}
	c.mu.RUnlock()
	return n
}

// LookupIPAddr 解析主机名，开启缓存时优先命中未过期条目并对并发首次解析去重。
// 字面量 IP 直接原样返回，不进入缓存；解析失败不写负缓存。
func (c *DNSCache) LookupIPAddr(ctx context.Context, resolver *net.Resolver, host string) ([]net.IPAddr, bool, error) {
	return c.lookupIPAddrWithFn(ctx, host, func(lctx context.Context, clean string) ([]net.IPAddr, error) {
		return c.doLookup(lctx, resolver, clean)
	})
}

// LookupIPAddrWithFallback 优先使用主解析器查询；若主解析器为空、报错或全量返回 Fake-IP（198.18.0.0/15），
// 则自动回退到备用解析器，确保内网域名优先走物理网卡 DNS、公网域名不被 Fake-IP 污染。
func (c *DNSCache) LookupIPAddrWithFallback(ctx context.Context, primary, fallback *net.Resolver, host string) ([]net.IPAddr, bool, error) {
	return c.lookupIPAddrWithFn(ctx, host, func(lctx context.Context, clean string) ([]net.IPAddr, error) {
		var (
			addrs []net.IPAddr
			err   error
		)
		if primary != nil {
			addrs, err = c.doLookup(lctx, primary, clean)
			if err == nil && len(addrs) > 0 && !allFakeIPAddrs(addrs) {
				return addrs, nil
			}
		}
		if fallback != nil {
			fbAddrs, fbErr := c.doLookup(lctx, fallback, clean)
			if fbErr == nil && len(fbAddrs) > 0 {
				return fbAddrs, nil
			}
			if err == nil {
				err = fbErr
			}
		}
		if len(addrs) > 0 && err == nil {
			return addrs, nil
		}
		if err != nil {
			return nil, err
		}
		return c.doLookup(lctx, nil, clean)
	})
}

func (c *DNSCache) lookupIPAddrWithFn(ctx context.Context, host string, fn func(context.Context, string) ([]net.IPAddr, error)) ([]net.IPAddr, bool, error) {
	clean := strings.TrimSpace(host)
	if clean == "" {
		return nil, false, fmt.Errorf("empty host")
	}
	if ip := parseLiteralIPAddr(clean); ip != nil {
		return []net.IPAddr{*ip}, false, nil
	}
	if c == nil || !c.Enabled() {
		addrs, err := fn(ctx, clean)
		return addrs, false, err
	}

	key := normalizeDNSCacheHost(clean)
	now := c.now()

	c.mu.RLock()
	if e, ok := c.entries[key]; ok && now.Before(e.expiresAt) {
		out := cloneIPAddrs(e.addrs)
		c.mu.RUnlock()
		return out, true, nil
	}
	startGen := c.gen
	c.mu.RUnlock()

	// 同域名并发未命中时合并为一次底层解析，防止突发流量打爆解析器。
	c.inflightMu.Lock()
	if f, ok := c.inflight[key]; ok {
		c.inflightMu.Unlock()
		select {
		case <-f.done:
			if f.err != nil {
				return nil, false, f.err
			}
			return cloneIPAddrs(f.addrs), false, nil
		case <-ctx.Done():
			return nil, false, ctx.Err()
		}
	}
	f := &dnsFlight{done: make(chan struct{})}
	c.inflight[key] = f
	c.inflightMu.Unlock()

	go func() {
		// 脱离首个调用方的 cancel，避免单条取消连累并发等待者；仍施加硬超时兜底防泄漏。
		lookupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), dnsLookupHardTimeout)
		defer cancel()

		addrs, err := fn(lookupCtx, clean)
		if err == nil && len(addrs) > 0 && c.Enabled() {
			c.putIfFresh(key, addrs, startGen)
		}
		f.addrs = addrs
		f.err = err

		c.inflightMu.Lock()
		delete(c.inflight, key)
		c.inflightMu.Unlock()
		close(f.done)
	}()

	select {
	case <-f.done:
		if f.err != nil {
			return nil, false, f.err
		}
		return cloneIPAddrs(f.addrs), false, nil
	case <-ctx.Done():
		return nil, false, ctx.Err()
	}
}

func (c *DNSCache) putIfFresh(key string, addrs []net.IPAddr, startGen uint64) {
	now := c.now()
	ttl := time.Duration(c.TTLSec()) * time.Second
	copied := cloneIPAddrs(addrs)

	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.enabled.Load() || c.gen != startGen {
		return
	}
	if len(c.entries) >= c.maxSize {
		c.evictLocked(now)
	}
	c.entries[key] = dnsCacheEntry{
		addrs:     copied,
		createdAt: now,
		expiresAt: now.Add(ttl),
	}
}

func (c *DNSCache) evictLocked(now time.Time) {
	for k, e := range c.entries {
		if !now.Before(e.expiresAt) {
			delete(c.entries, k)
		}
	}
	if len(c.entries) < c.maxSize {
		return
	}
	// 先淘汰创建时间最旧的 1/4，确保内存占用严格有界且保留热域名。
	type kv struct {
		k  string
		at time.Time
	}
	items := make([]kv, 0, len(c.entries))
	for k, e := range c.entries {
		items = append(items, kv{k: k, at: e.createdAt})
	}
	sort.Slice(items, func(i, j int) bool {
		return items[i].at.Before(items[j].at)
	})
	drop := max(len(items)/4, 1)
	for i := 0; i < drop; i++ {
		delete(c.entries, items[i].k)
	}
}

func (c *DNSCache) doLookup(ctx context.Context, resolver *net.Resolver, host string) ([]net.IPAddr, error) {
	if c != nil && c.lookupFn != nil {
		return c.lookupFn(ctx, resolver, host)
	}
	if resolver == nil {
		resolver = net.DefaultResolver
	}
	return resolver.LookupIPAddr(ctx, host)
}

func normalizeDNSCacheHost(host string) string {
	h := strings.TrimSpace(host)
	h = strings.Trim(h, "[]")
	h = strings.TrimSuffix(h, ".")
	return strings.ToLower(h)
}

func parseLiteralIPAddr(host string) *net.IPAddr {
	h := strings.Trim(host, "[]")
	zone := ""
	if idx := strings.IndexByte(h, '%'); idx >= 0 {
		zone = h[idx+1:]
		h = h[:idx]
	}
	ip := net.ParseIP(h)
	if ip == nil {
		return nil
	}
	return &net.IPAddr{IP: ip, Zone: zone}
}

func cloneIPAddrs(src []net.IPAddr) []net.IPAddr {
	if len(src) == 0 {
		return nil
	}
	out := make([]net.IPAddr, len(src))
	for i, a := range src {
		ipCopy := make(net.IP, len(a.IP))
		copy(ipCopy, a.IP)
		out[i] = net.IPAddr{IP: ipCopy, Zone: a.Zone}
	}
	return out
}

func formatIPAddrHost(a net.IPAddr) string {
	if a.Zone != "" {
		return a.IP.String() + "%" + a.Zone
	}
	return a.IP.String()
}

func filterIPAddrsForNetwork(network string, addrs []net.IPAddr) []net.IPAddr {
	switch network {
	case "tcp4", "udp4":
		out := make([]net.IPAddr, 0, len(addrs))
		for _, a := range addrs {
			if a.IP.To4() != nil {
				out = append(out, a)
			}
		}
		return out
	case "tcp6", "udp6":
		out := make([]net.IPAddr, 0, len(addrs))
		for _, a := range addrs {
			if a.IP.To4() == nil && len(a.IP) == net.IPv6len {
				out = append(out, a)
			}
		}
		return out
	default:
		return addrs
	}
}

func sameIPAddrList(a, b []net.IPAddr) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if !a[i].IP.Equal(b[i].IP) || a[i].Zone != b[i].Zone {
			return false
		}
	}
	return true
}

func notifyTraceDNSDone(ctx context.Context, addrs []net.IPAddr, err error) {
	tr := httptrace.ContextClientTrace(ctx)
	if tr == nil || tr.DNSDone == nil {
		return
	}
	tr.DNSDone(httptrace.DNSDoneInfo{
		Addrs: addrs,
		Err:   err,
	})
}

// ---- Server 侧 DNS 缓存控制与统一缓存拨号 ----

// DNSCacheEnabled 返回代理内核当前是否启用应用层 DNS 缓存。
func (s *Server) DNSCacheEnabled() bool {
	if s == nil || s.dnsCache == nil {
		return false
	}
	return s.dnsCache.Enabled()
}

// DNSCacheTTLSec 返回代理内核当前的 DNS 缓存有效期（秒）。
func (s *Server) DNSCacheTTLSec() int {
	if s == nil || s.dnsCache == nil {
		return DefaultDNSCacheTTLSec
	}
	return s.dnsCache.TTLSec()
}

// SetDNSCacheConfig 更新 DNS 缓存开关与 TTL；关闭时自动清空缓存并作废上游空闲连接。
func (s *Server) SetDNSCacheConfig(enabled bool, ttlSec int) error {
	if err := ValidateDNSCacheTTLSec(ttlSec); err != nil {
		return err
	}
	if s == nil || s.dnsCache == nil {
		return nil
	}
	if err := s.dnsCache.SetTTLSec(ttlSec); err != nil {
		return err
	}
	changed := s.dnsCache.SetEnabled(enabled)
	if s.bypassDNSCache != nil {
		_ = s.bypassDNSCache.SetTTLSec(ttlSec)
		if s.bypassDNSCache.SetEnabled(enabled) {
			changed = true
		}
	}
	if !enabled && changed {
		s.closeIdleUpstreams()
	}
	return nil
}

// ClearDNSCache 清空全部应用层 DNS 缓存并作废上游空闲连接，返回清除的条目数。
func (s *Server) ClearDNSCache() int {
	if s == nil {
		return 0
	}
	n := 0
	if s.dnsCache != nil {
		n += s.dnsCache.Clear()
	}
	if s.bypassDNSCache != nil {
		n += s.bypassDNSCache.Clear()
	}
	s.closeIdleUpstreams()
	return n
}

// ResolveIPAddr 通过代理当前出站解析器与 DNS 缓存解析主机名（供 H3 QUIC 与调试客户端共用）。
func (s *Server) ResolveIPAddr(ctx context.Context, host string) ([]net.IPAddr, error) {
	if s == nil || s.dnsCache == nil {
		return net.DefaultResolver.LookupIPAddr(ctx, host)
	}
	_, primaryRes, fallbackRes, useBypassCache := s.outboundDialerHooks(ctx)
	cache := s.dnsCache
	if useBypassCache && s.bypassDNSCache != nil {
		cache = s.bypassDNSCache
	}
	if useBypassCache && (primaryRes != nil || fallbackRes != nil) {
		addrs, _, err := cache.LookupIPAddrWithFallback(ctx, primaryRes, fallbackRes, host)
		return addrs, err
	}
	addrs, _, err := cache.LookupIPAddr(ctx, primaryRes, host)
	return addrs, err
}

// DialContextCached 复用代理的 DNS 缓存与出站防环配置建立网络连接（供 REST / WebSocket 调试客户端共用）。
func (s *Server) DialContextCached(ctx context.Context, timeout, keepAlive time.Duration, network, addr string) (net.Conn, error) {
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	if keepAlive <= 0 {
		keepAlive = 30 * time.Second
	}
	ctl, primaryRes, fallbackRes, useBypassCache := s.outboundDialerHooks(ctx)
	d := &net.Dialer{
		Timeout:   timeout,
		KeepAlive: keepAlive,
		Control:   ctl,
		Resolver:  primaryRes,
	}
	return s.dialContextWithDNSCacheEx(ctx, d, fallbackRes, useBypassCache, network, addr)
}

// dialContextWithDNSCache 优先经应用层 DNS 缓存解析域名再拨号；
// 若命中缓存的全部 IP 均拨号失败，自动驱逐该域名缓存并重查重试一次以实现切环境即时自愈。
func (s *Server) dialContextWithDNSCache(ctx context.Context, d *net.Dialer, network, addr string) (net.Conn, error) {
	return s.dialContextWithDNSCacheEx(ctx, d, nil, false, network, addr)
}

func (s *Server) dialContextWithDNSCacheEx(
	ctx context.Context,
	d *net.Dialer,
	fallbackRes *net.Resolver,
	useBypassCache bool,
	network, addr string,
) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil || host == "" || parseLiteralIPAddr(host) != nil {
		return d.DialContext(ctx, network, addr)
	}
	cache := s.dnsCache
	if useBypassCache && s.bypassDNSCache != nil {
		cache = s.bypassDNSCache
	}
	useFallbackLookup := useBypassCache && (d.Resolver != nil || fallbackRes != nil)
	if (s == nil || cache == nil || !cache.Enabled()) && !useFallbackLookup {
		return d.DialContext(ctx, network, addr)
	}

	lookup := func() ([]net.IPAddr, bool, error) {
		if useFallbackLookup {
			return cache.LookupIPAddrWithFallback(ctx, d.Resolver, fallbackRes, host)
		}
		return cache.LookupIPAddr(ctx, d.Resolver, host)
	}

	addrs, fromCache, lerr := lookup()
	notifyTraceDNSDone(ctx, addrs, lerr)
	if lerr != nil {
		return nil, lerr
	}
	candidates := filterIPAddrsForNetwork(network, addrs)
	if len(candidates) == 0 {
		return d.DialContext(ctx, network, addr)
	}

	conn, derr := dialCandidates(ctx, d, network, port, candidates)
	if derr == nil {
		return conn, nil
	}
	// 仅在命中缓存且上下文未取消时触发自愈：驱逐旧项、重查并仅当解析结果变化时再试一次。
	if !fromCache || ctx.Err() != nil || cache == nil {
		return nil, derr
	}
	cache.Evict(host)
	freshAddrs, _, flerr := lookup()
	if flerr != nil {
		return nil, derr
	}
	freshCandidates := filterIPAddrsForNetwork(network, freshAddrs)
	if len(freshCandidates) == 0 || sameIPAddrList(candidates, freshCandidates) {
		return nil, derr
	}
	notifyTraceDNSDone(ctx, freshAddrs, nil)
	return dialCandidates(ctx, d, network, port, freshCandidates)
}

func dialCandidates(ctx context.Context, d *net.Dialer, network, port string, addrs []net.IPAddr) (net.Conn, error) {
	var firstErr error
	for _, ip := range addrs {
		if ctx.Err() != nil {
			if firstErr != nil {
				return nil, firstErr
			}
			return nil, ctx.Err()
		}
		target := net.JoinHostPort(formatIPAddrHost(ip), port)
		c, err := d.DialContext(ctx, network, target)
		if err == nil {
			return c, nil
		}
		if firstErr == nil {
			firstErr = err
		}
	}
	return nil, firstErr
}
