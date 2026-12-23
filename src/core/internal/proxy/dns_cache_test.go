package proxy

import (
	"context"
	"errors"
	"net"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestDNSCacheHitExpireAndTTLShrink(t *testing.T) {
	c := NewDNSCache()
	base := time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)
	now := base
	c.nowFn = func() time.Time { return now }

	var calls atomic.Int32
	c.lookupFn = func(_ context.Context, _ *net.Resolver, host string) ([]net.IPAddr, error) {
		n := calls.Add(1)
		return []net.IPAddr{{IP: net.IPv4(10, 0, 0, byte(n))}}, nil
	}

	// 首次未命中并写入缓存
	addrs, hit, err := c.LookupIPAddr(context.Background(), nil, "API.Example.COM.")
	if err != nil || hit || len(addrs) != 1 || addrs[0].IP.String() != "10.0.0.1" {
		t.Fatalf("first lookup = (%v, hit=%v, err=%v)", addrs, hit, err)
	}
	// 规范化同名（大小写与尾点）命中缓存
	addrs2, hit2, err := c.LookupIPAddr(context.Background(), nil, "api.example.com")
	if err != nil || !hit2 || addrs2[0].IP.String() != "10.0.0.1" || calls.Load() != 1 {
		t.Fatalf("cached lookup = (%v, hit=%v, err=%v, calls=%d)", addrs2, hit2, err, calls.Load())
	}

	// 缩短 TTL 后立刻按新截止时间生效
	now = base.Add(15 * time.Second)
	if err := c.SetTTLSec(10); err != nil {
		t.Fatalf("SetTTLSec(10) failed: %v", err)
	}
	if c.Len() != 0 {
		t.Fatalf("expected expired entry purged after TTL shrink, len=%d", c.Len())
	}

	// 过期后重新解析
	addrs3, hit3, err := c.LookupIPAddr(context.Background(), nil, "api.example.com")
	if err != nil || hit3 || addrs3[0].IP.String() != "10.0.0.2" || calls.Load() != 2 {
		t.Fatalf("post-expire lookup = (%v, hit=%v, err=%v, calls=%d)", addrs3, hit3, err, calls.Load())
	}
}

func TestDNSCacheNoNegativeCacheAndLiteralIPBypass(t *testing.T) {
	c := NewDNSCache()
	var calls atomic.Int32
	fail := true
	c.lookupFn = func(_ context.Context, _ *net.Resolver, host string) ([]net.IPAddr, error) {
		calls.Add(1)
		if fail {
			return nil, errors.New("nxdomain")
		}
		return []net.IPAddr{{IP: net.IPv4(127, 0, 0, 1)}}, nil
	}

	// 字面量 IP 直接跳过底层解析与缓存
	ips, hit, err := c.LookupIPAddr(context.Background(), nil, "127.0.0.1")
	if err != nil || hit || len(ips) != 1 || calls.Load() != 0 || c.Len() != 0 {
		t.Fatalf("literal IP should bypass cache: ips=%v hit=%v err=%v calls=%d len=%d", ips, hit, err, calls.Load(), c.Len())
	}

	// 解析失败不做负缓存
	if _, _, err := c.LookupIPAddr(context.Background(), nil, "flaky.example.test"); err == nil {
		t.Fatalf("expected error on first lookup")
	}
	if c.Len() != 0 {
		t.Fatalf("failed lookup must not be cached, len=%d", c.Len())
	}
	fail = false
	ips, hit, err = c.LookupIPAddr(context.Background(), nil, "flaky.example.test")
	if err != nil || hit || len(ips) != 1 || calls.Load() != 2 {
		t.Fatalf("second lookup should retry immediately: ips=%v hit=%v err=%v calls=%d", ips, hit, err, calls.Load())
	}
}

func TestDNSCacheSingleflightAndClearGenRace(t *testing.T) {
	c := NewDNSCache()
	started := make(chan struct{})
	release := make(chan struct{})
	var calls atomic.Int32
	c.lookupFn = func(_ context.Context, _ *net.Resolver, host string) ([]net.IPAddr, error) {
		if calls.Add(1) == 1 {
			close(started)
			<-release
		}
		return []net.IPAddr{{IP: net.IPv4(192, 0, 2, 10)}}, nil
	}

	var readyWg sync.WaitGroup
	var wg sync.WaitGroup
	for i := 0; i < 6; i++ {
		readyWg.Add(1)
		wg.Add(1)
		go func() {
			defer wg.Done()
			readyWg.Done()
			addrs, _, err := c.LookupIPAddr(context.Background(), nil, "burst.example.test")
			if err != nil || len(addrs) != 1 {
				t.Errorf("concurrent lookup failed: addrs=%v err=%v", addrs, err)
			}
		}()
	}

	readyWg.Wait()
	<-started
	// 等待其余并发 goroutine 进入 singleflight 等待队列，避免调度延迟导致它们在 Clear 之后才发起新查询。
	time.Sleep(30 * time.Millisecond)
	// 在途查询期间执行 Clear：结果可返回给当次调用方，但绝不能写回已被清空的新一代缓存。
	c.Clear()
	close(release)
	wg.Wait()

	if calls.Load() != 1 {
		t.Fatalf("singleflight expected 1 upstream lookup, got %d", calls.Load())
	}
	if c.Len() != 0 {
		t.Fatalf("stale in-flight result polluted cache after Clear, len=%d", c.Len())
	}
}

func TestDNSCacheDialFailureEvictAndRetry(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen failed: %v", err)
	}
	defer ln.Close()
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			_ = conn.Close()
		}
	}()

	// 另开一个立刻关闭的端口制造必定失败的旧 IP/端口语义（这里用无法连通的 127.0.0.2 vs 127.0.0.1 模拟旧 IP 切到新 IP）
	// 为避免跨平台 127.0.0.2 行为差异，先测缓存写入一个不可达回环目标并在重查后切回 ln 所在 IP。
	deadLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen dead failed: %v", err)
	}
	_, port, _ := net.SplitHostPort(ln.Addr().String())
	_ = deadLn.Close()

	srv := New("127.0.0.1:0", nil)
	var phase atomic.Int32
	srv.dnsCache.lookupFn = func(_ context.Context, _ *net.Resolver, host string) ([]net.IPAddr, error) {
		if phase.Add(1) == 1 {
			// RFC 5737 TEST-NET-1 不可达或本地拒绝：先测试用 ::1（监听仅 127.0.0.1）触发即时 connection refused
			return []net.IPAddr{{IP: net.ParseIP("::1")}}, nil
		}
		return []net.IPAddr{{IP: net.IPv4(127, 0, 0, 1)}}, nil
	}

	// 预热缓存写入旧地址 ::1
	_, _, err = srv.dnsCache.LookupIPAddr(context.Background(), nil, "switch.example.test")
	if err != nil {
		t.Fatalf("prime lookup failed: %v", err)
	}
	if phase.Load() != 1 {
		t.Fatalf("expected 1 lookup after prime, got %d", phase.Load())
	}

	// 发起拨号：命中旧缓存 ::1 被拒 -> 自动驱逐并重查得到 127.0.0.1 -> 拨号成功
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	conn, err := srv.DialContextCached(ctx, time.Second, time.Second, "tcp", net.JoinHostPort("switch.example.test", port))
	if err != nil {
		t.Fatalf("expected dial self-heal after stale cache eviction, got err: %v", err)
	}
	_ = conn.Close()
	if phase.Load() != 2 {
		t.Fatalf("expected 2 lookups (prime + self-heal retry), got %d", phase.Load())
	}
}

func TestDNSCacheServerInvalidationHooks(t *testing.T) {
	srv := New("127.0.0.1:0", nil)
	srv.dnsCache.lookupFn = func(_ context.Context, _ *net.Resolver, host string) ([]net.IPAddr, error) {
		return []net.IPAddr{{IP: net.IPv4(10, 1, 1, 1)}}, nil
	}

	prime := func() {
		if _, _, err := srv.dnsCache.LookupIPAddr(context.Background(), nil, "hook.example.test"); err != nil {
			t.Fatalf("prime failed: %v", err)
		}
		if srv.dnsCache.Len() != 1 {
			t.Fatalf("expected len=1 after prime, got %d", srv.dnsCache.Len())
		}
	}

	// 1. SetHostsConfig 联动清缓存
	prime()
	if err := srv.SetHostsConfig(HostsConfig{Enabled: false}); err != nil {
		t.Fatalf("SetHostsConfig failed: %v", err)
	}
	if srv.dnsCache.Len() != 0 {
		t.Fatalf("SetHostsConfig must clear DNS cache")
	}

	// 2. SetOutboundResolver 联动清缓存
	prime()
	srv.SetOutboundResolver(nil)
	if srv.dnsCache.Len() != 0 {
		t.Fatalf("SetOutboundResolver must clear DNS cache")
	}

	// 3. 关闭 DNS 缓存开关立即清缓存
	prime()
	if err := srv.SetDNSCacheConfig(false, 60); err != nil {
		t.Fatalf("SetDNSCacheConfig(false) failed: %v", err)
	}
	if srv.DNSCacheEnabled() || srv.dnsCache.Len() != 0 {
		t.Fatalf("disabling DNS cache must clear entries")
	}

	// 4. 非法 TTL 校验
	if err := srv.SetDNSCacheConfig(true, 3); err == nil {
		t.Fatalf("expected error for TTL < 5")
	}
	if err := srv.SetDNSCacheConfig(true, 4000); err == nil {
		t.Fatalf("expected error for TTL > 3600")
	}
	if err := srv.SetDNSCacheConfig(true, 0); err != nil || srv.DNSCacheTTLSec() != DefaultDNSCacheTTLSec {
		t.Fatalf("TTL=0 should restore default %ds, got err=%v ttl=%d", DefaultDNSCacheTTLSec, err, srv.DNSCacheTTLSec())
	}
}
