package tunbridge

import (
	"context"
	"encoding/json"
	"net"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// DiscoveryPort 是 qing 桌面端与移动端局域网自动发现的 UDP 端口。
const DiscoveryPort = 19099

type discoverProbe struct {
	QingDiscover int `json:"qing_discover"`
}

// DiscoveredDesktop 表示发现到的局域网（或宿主机）桌面端 qing 实例。
type DiscoveredDesktop struct {
	DesktopID  string   `json:"desktopId,omitempty"`
	Name       string   `json:"name"`
	Host       string   `json:"host"`
	ProxyPort  int      `json:"proxyPort"`
	UIPort     int      `json:"uiPort"`
	Capturing  bool     `json:"capturing"`
	ProxyType  string   `json:"proxyType"`
	Version    int      `json:"version"`
	CASha256   string   `json:"caSha256,omitempty"`
	CAHashFile string   `json:"caHashFile,omitempty"`
	IPs        []string `json:"ips,omitempty"`
}

type discoverReply struct {
	Qing       bool     `json:"qing"`
	Version    int      `json:"version"`
	DesktopID  string   `json:"desktopId,omitempty"`
	Name       string   `json:"name"`
	ProxyPort  int      `json:"proxyPort"`
	UIPort     int      `json:"uiPort"`
	Capturing  bool     `json:"capturing"`
	ProxyType  string   `json:"proxyType"`
	CASha256   string   `json:"caSha256,omitempty"`
	CAHashFile string   `json:"caHashFile,omitempty"`
	IPs        []string `json:"ips,omitempty"`
}

// DiscoverDesktops 在局域网发 UDP 广播发现桌面端 qing，并额外探测 10.0.2.2（适配安卓模拟器宿主机）。
func DiscoverDesktops(timeout time.Duration) []DiscoveredDesktop {
	return DiscoverDesktopsWithProtect(timeout, nil)
}

// DiscoverDesktopsWithProtect 在 VPN 运行期间同样可穿透物理局域网网卡执行 UDP 广播发现与宿主机探测。
func DiscoverDesktopsWithProtect(timeout time.Duration, protectLanFD func(fd int) bool) []DiscoveredDesktop {
	if timeout <= 0 {
		timeout = 1200 * time.Millisecond
	}
	var (
		mu      sync.Mutex
		seen    = map[string]struct{}{}
		results []DiscoveredDesktop
	)
	addResult := func(d DiscoveredDesktop) {
		if d.Host == "" || d.ProxyPort <= 0 {
			return
		}
		key := net.JoinHostPort(d.Host, strconv.Itoa(d.ProxyPort))
		mu.Lock()
		defer mu.Unlock()
		// 不再按 desktopId 先到先得丢弃：多网卡桌面端需保留全部回复的候选 IP，
		// 由移动端按 desktopId 聚合展示并优先探测同子网地址，避免不可达网卡吞掉可用地址。
		if _, ok := seen[key]; !ok {
			seen[key] = struct{}{}
			results = append(results, d)
		}
	}

	var wg sync.WaitGroup
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// 1. 局域网 UDP 广播探测：
	//    - 收到首条有效回复后仅保留短暂聚合窗口（150ms）即返回，避免空等完整 timeout；
	//    - 尚未收到回复时按短间隔补发广播，抵御 Wi-Fi 广播丢包。
	wg.Add(1)
	go func() {
		defer wg.Done()
		conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4zero, Port: 0})
		if err != nil {
			return
		}
		defer conn.Close()
		protectRawUDPConn(conn, protectLanFD)

		probeBytes, _ := json.Marshal(discoverProbe{QingDiscover: 1})
		targets := broadcastTargets()
		sendAll := func() {
			for _, ip := range targets {
				_, _ = conn.WriteToUDP(probeBytes, &net.UDPAddr{IP: ip, Port: DiscoveryPort})
			}
		}
		sendAll()

		var gotReply atomic.Bool
		stopResend := make(chan struct{})
		defer close(stopResend)
		if timeout >= 350*time.Millisecond {
			go func() {
				// 多桌面端环境下收到第一台回复后仍补发一次广播（120ms），抵御 Wi-Fi 广播单包丢失导致其余桌面端漏扫。
				delays := []time.Duration{120 * time.Millisecond, 260 * time.Millisecond}
				for i, d := range delays {
					timer := time.NewTimer(d)
					select {
					case <-timer.C:
						if i > 0 && gotReply.Load() {
							return
						}
						sendAll()
					case <-stopResend:
						timer.Stop()
						return
					case <-ctx.Done():
						timer.Stop()
						return
					}
				}
			}()
		}

		overallDeadline := time.Now().Add(timeout)
		_ = conn.SetReadDeadline(overallDeadline)
		buf := make([]byte, 4096)
		const settleWindow = 360 * time.Millisecond
		for {
			n, from, err := conn.ReadFromUDP(buf)
			if err != nil {
				break
			}
			var rep discoverReply
			if err := json.Unmarshal(buf[:n], &rep); err != nil || !rep.Qing || rep.ProxyPort <= 0 {
				continue
			}
			host := from.IP.String()
			if rep.Name == "" {
				rep.Name = host
			}
			if rep.ProxyType == "" {
				rep.ProxyType = "http"
			}
			uiPort := rep.UIPort
			if uiPort <= 0 {
				uiPort = 9001
			}
			addResult(DiscoveredDesktop{
				DesktopID:  strings.TrimSpace(rep.DesktopID),
				Name:       rep.Name,
				Host:       host,
				ProxyPort:  rep.ProxyPort,
				UIPort:     uiPort,
				Capturing:  rep.Capturing,
				ProxyType:  rep.ProxyType,
				Version:    rep.Version,
				CASha256:   strings.ToUpper(strings.ReplaceAll(strings.TrimSpace(rep.CASha256), ":", "")),
				CAHashFile: strings.TrimSpace(rep.CAHashFile),
				IPs:        rep.IPs,
			})
			if gotReply.CompareAndSwap(false, true) {
				// 局域网已命中桌面端时立即取消宿主机探测；保留 360ms 聚合窗口给同网段其他桌面端回复。
				cancel()
			}
			settleDeadline := time.Now().Add(settleWindow)
			if settleDeadline.Before(overallDeadline) {
				_ = conn.SetReadDeadline(settleDeadline)
			}
		}
	}()

	// 2. 模拟器宿主机并行快探（10.0.2.2:9001 / 9000 / 8888），任一命中或局域网已发现即立即取消。
	wg.Add(1)
	go func() {
		defer wg.Done()
		probeTimeout := 250 * time.Millisecond
		if timeout < probeTimeout {
			probeTimeout = timeout
		}
		probeCtx, probeCancel := context.WithCancel(ctx)
		defer probeCancel()
		dialer := NewProtectedDialer(probeTimeout, nil, protectLanFD, true)
		var emuWG sync.WaitGroup
		for _, port := range []int{9001, 9000, 8888} {
			emuWG.Add(1)
			go func(p int) {
				defer emuWG.Done()
				addr := net.JoinHostPort("10.0.2.2", strconv.Itoa(p))
				res, err := PingCollabWithContext(probeCtx, addr, probeTimeout, dialer)
				if err == nil && res != nil && res.Qing {
					name := res.Name
					if name == "" {
						name = "本机电脑 (10.0.2.2)"
					}
					pPort := res.ProxyPort
					if pPort <= 0 {
						pPort = 9000
					}
					uiPort := res.UIPort
					if uiPort <= 0 {
						uiPort = 9001
					}
					addResult(DiscoveredDesktop{
						DesktopID:  strings.TrimSpace(res.DesktopID),
						Name:       name,
						Host:       "10.0.2.2",
						ProxyPort:  pPort,
						UIPort:     uiPort,
						Capturing:  res.Capturing,
						ProxyType:  "http",
						Version:    res.Version,
						CASha256:   strings.ToUpper(strings.ReplaceAll(strings.TrimSpace(res.CASha256), ":", "")),
						CAHashFile: strings.TrimSpace(res.CAHashFile),
						IPs:        res.IPs,
					})
					probeCancel()
				}
			}(port)
		}
		emuWG.Wait()
	}()

	wg.Wait()
	return results
}

func broadcastTargets() []net.IP {
	ips := []net.IP{net.IPv4bcast}
	ifaces, err := net.Interfaces()
	if err != nil {
		return ips
	}
	seen := map[string]struct{}{net.IPv4bcast.String(): {}}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		// 跳过本地 TUN 虚拟接口，避免向虚拟网段发无效广播。
		if strings.HasPrefix(strings.ToLower(iface.Name), "tun") {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			ipNet, ok := a.(*net.IPNet)
			if !ok {
				continue
			}
			ip4 := ipNet.IP.To4()
			if ip4 == nil || len(ipNet.Mask) != 4 {
				continue
			}
			bcast := net.IPv4(
				ip4[0]|^ipNet.Mask[0],
				ip4[1]|^ipNet.Mask[1],
				ip4[2]|^ipNet.Mask[2],
				ip4[3]|^ipNet.Mask[3],
			)
			if _, ok := seen[bcast.String()]; !ok {
				seen[bcast.String()] = struct{}{}
				ips = append(ips, bcast)
			}
		}
	}
	return ips
}
