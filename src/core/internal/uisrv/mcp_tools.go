package uisrv

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"

	"qing/core/internal/ai"
	"qing/core/internal/mcpsrv"
	"qing/core/internal/proxy"
)

// aiToolListFlows 让模型（内置 AI 与外部 MCP 客户端共用）检索已抓到的会话。
//
// 与既有 read_other_flows 的区别：
// - 支持按数据源、URL/方法/状态码、状态段、协议、设备、应用及 offset 分页过滤
// - 明确分页语义与上限，超限时告知总数与缩小办法
// - 始终**不含 body**（要看 body 用 get_flow，避免一次拖爆 token）
func (a *Server) aiToolListFlows() ai.Tool {
	return ai.Tool{
		Name:        "list_flows",
		Description: "检索抓包会话列表（不含请求/响应体）。支持按 source（live / file:... / 历史批次）、query、status、protocol、device、app 过滤及 offset 分页，结果按时间倒序、最多 500 条。要看某条完整内容请用 get_flow，全文/正文检索请用 search_flows。",
		Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"query": map[string]any{
					"type":        "string",
					"description": "过滤关键字：URL 子串、HTTP 方法（GET/POST…）、或状态码（如 404）。不区分大小写。",
				},
				"source": map[string]any{
					"type":        "string",
					"description": "数据源：live（默认）、file:... 导入标签或历史批次 id（可从 list_sources 获取）。",
				},
				"offset": map[string]any{
					"type":        "integer",
					"description": "分页偏移（跳过前 offset 条匹配结果），默认 0。",
				},
				"limit": map[string]any{
					"type":        "integer",
					"description": "最多返回条数，默认 50，上限 500。",
				},
				"status": map[string]any{
					"type":        "string",
					"description": "按状态码过滤：支持 2xx / 3xx / 4xx / 5xx / error 或具体状态码（如 502）。",
				},
				"protocol": map[string]any{
					"type":        "string",
					"description": "按协议过滤：http / https / h2 / ws / wss / sse / grpc / tcp / dns。",
				},
				"device": map[string]any{
					"type":        "string",
					"description": "按设备名（deviceName）或客户端 IP（clientIP）子串过滤。",
				},
				"app": map[string]any{
					"type":        "string",
					"description": "按应用名（appName）或包名（appPackage）子串过滤。",
				},
			},
		},
		Run: func(ctx context.Context, args json.RawMessage) (string, error) {
			var in struct {
				Query    string `json:"query"`
				Source   string `json:"source"`
				Offset   int    `json:"offset"`
				Limit    int    `json:"limit"`
				Status   string `json:"status"`
				Protocol string `json:"protocol"`
				Device   string `json:"device"`
				App      string `json:"app"`
			}
			if trimmed := strings.TrimSpace(string(args)); trimmed != "" && trimmed != "null" {
				if err := json.Unmarshal(args, &in); err != nil {
					return "", fmt.Errorf("参数解析失败: %v", err)
				}
			}
			flows, _, err := a.resolveFlowsBySource(in.Source)
			if err != nil {
				return "", err
			}
			return listFlowsTextWithOpts(flows, listFlowsOpts{
				Query:    in.Query,
				Offset:   in.Offset,
				Limit:    in.Limit,
				Status:   in.Status,
				Protocol: in.Protocol,
				Device:   in.Device,
				App:      in.App,
			}), nil
		},
	}
}

const (
	// defaultListFlowsLimit 是不传 limit 时的默认条数。
	defaultListFlowsLimit = 50
	// maxListFlowsLimit 是 limit 的硬上限 —— 再大就会把一次工具调用的返回
	// 撑到爆 token（每条约 120 字节，500 条约 60KB，已接近 ToolOutputLimit）。
	maxListFlowsLimit = 500
)

type listFlowsOpts struct {
	Query    string
	Offset   int
	Limit    int
	Status   string
	Protocol string
	Device   string
	App      string
}

// listFlowsText 是 list_flows 的快捷入口。
func (a *Server) listFlowsText(query string, limit int) string {
	return listFlowsTextFrom(a.srv.Flows(), query, limit)
}

// listFlowCT 给列表行补一个 Content-Type（请求优先、缺失时用响应），
// 让外部 AI 不用先 get_flow 就能看出哪条是表单 / JSON / multipart。
// 没有就返回空串 —— 不占位、不改其余格式。
func listFlowCT(f *proxy.Flow) string {
	ct := reqMIME(f)
	if strings.TrimSpace(ct) == "" {
		ct = respMIME(f)
	}
	ct = strings.TrimSpace(strings.Split(ct, ";")[0])
	if ct == "" {
		return ""
	}
	return " [" + ct + "]"
}

func isFlowGRPC(f *proxy.Flow) bool {
	if f == nil {
		return false
	}
	if f.IsGRPC {
		return true
	}
	return proxy.IsGRPCContentType(reqMIME(f)) || proxy.IsGRPCContentType(respMIME(f))
}

func isFlowDNS(f *proxy.Flow) bool {
	if f == nil {
		return false
	}
	if strings.EqualFold(f.Protocol, "dns") || strings.EqualFold(f.AppProto, "dns") {
		return true
	}
	if proxy.IsDNSContentType(reqMIME(f)) || proxy.IsDNSContentType(respMIME(f)) {
		return true
	}
	_, ok := proxy.ExtractDoHQueryParam(f.URL)
	return ok
}

func formatFlowListLine(f *proxy.Flow) string {
	var b strings.Builder
	fmt.Fprintf(&b, "%s %s %s -> %d (%s, %dms, %s)%s",
		f.ID, strings.ToUpper(f.Method), f.URL, f.StatusCode,
		f.Protocol, f.DurationMs, f.Time.Format("15:04:05"), listFlowCT(f))
	if f.Error != "" {
		b.WriteString(" [error]")
	}
	if f.IsWebSocket {
		b.WriteString(" [WS]")
	}
	if f.IsSSE {
		b.WriteString(" [SSE]")
	}
	if isFlowGRPC(f) {
		b.WriteString(" [gRPC]")
	}
	if app := strings.TrimSpace(f.AppName); app != "" {
		b.WriteString(" [app:" + app + "]")
	} else if pkg := strings.TrimSpace(f.AppPackage); pkg != "" {
		b.WriteString(" [app:" + pkg + "]")
	}
	if dev := strings.TrimSpace(f.DeviceName); dev != "" {
		b.WriteString(" [device:" + dev + "]")
	}
	return b.String()
}

// listFlowsTextFrom 是 list_flows 的纯函数主体（保持向后兼容签名）。
func listFlowsTextFrom(all []*proxy.Flow, query string, limit int) string {
	return listFlowsTextWithOpts(all, listFlowsOpts{Query: query, Limit: limit})
}

func listFlowsTextWithOpts(all []*proxy.Flow, opts listFlowsOpts) string {
	limit := opts.Limit
	if limit <= 0 {
		limit = defaultListFlowsLimit
	}
	if limit > maxListFlowsLimit {
		limit = maxListFlowsLimit
	}
	offset := opts.Offset
	if offset < 0 {
		offset = 0
	}

	q := strings.ToLower(strings.TrimSpace(opts.Query))
	statusF := strings.ToLower(strings.TrimSpace(opts.Status))
	protoF := strings.ToLower(strings.TrimSpace(opts.Protocol))
	devF := strings.ToLower(strings.TrimSpace(opts.Device))
	appF := strings.ToLower(strings.TrimSpace(opts.App))
	hasFilter := q != "" || statusF != "" || protoF != "" || devF != "" || appF != ""

	var b strings.Builder
	matched := 0
	shown := 0
	// 从新到旧（用户/AI 关心的几乎总是最近的）
	for i := len(all) - 1; i >= 0; i-- {
		f := all[i]
		if f == nil {
			continue
		}
		if q != "" && !flowMatches(f, q) {
			continue
		}
		if statusF != "" && !flowMatchesStatus(f, statusF) {
			continue
		}
		if protoF != "" && !flowMatchesProtocol(f, protoF) {
			continue
		}
		if devF != "" && !flowMatchesDevice(f, devF) {
			continue
		}
		if appF != "" && !flowMatchesApp(f, appF) {
			continue
		}
		if matched >= offset && shown < limit {
			b.WriteString(formatFlowListLine(f))
			b.WriteByte('\n')
			shown++
		}
		matched++
	}

	if matched == 0 {
		if !hasFilter {
			return "（暂无抓到的会话）"
		}
		if q != "" {
			return fmt.Sprintf("（没有匹配 %q 的会话；可用 query 只传 URL 的一部分，或放宽过滤条件看全部）", opts.Query)
		}
		return "（没有匹配当前过滤条件的会话；可放宽 status / protocol / device / app 条件看全部）"
	}
	if shown == 0 {
		return fmt.Sprintf("（已到末尾：共匹配 %d 条会话，offset=%d 超出范围）", matched, offset)
	}

	var head string
	if offset > 0 {
		head = fmt.Sprintf("共 %d 条（匹配 %d，offset=%d，本次显示 %d，上限 %d）", len(all), matched, offset, shown, limit)
	} else {
		head = fmt.Sprintf("共 %d 条（本次显示 %d，上限 %d）", len(all), shown, limit)
	}
	if matched > offset+shown {
		head += fmt.Sprintf("；还有更多，请加 query 过滤、传 offset=%d 翻页或提高 limit（上限 %d）", offset+shown, maxListFlowsLimit)
	} else if len(all) > shown && offset == 0 && !hasFilter {
		head += fmt.Sprintf("；还有更多，请加 query 过滤或提高 limit（上限 %d）", maxListFlowsLimit)
	}
	return head + "：\n" + b.String()
}

// flowMatches 判定一条会话是否命中过滤词。
//
// 过滤词可以同时是「URL 子串」「方法」「状态码」——不要求调用方声明类型，
// 因为 AI 用起来最省事的就是「把看到的东西粘进来」。三者都不命中才算不匹配。
func flowMatches(f *proxy.Flow, q string) bool {
	if strings.Contains(strings.ToLower(f.URL), q) {
		return true
	}
	if strings.ToLower(f.Method) == q {
		return true
	}
	if fmt.Sprintf("%d", f.StatusCode) == q {
		return true
	}
	return false
}

func flowMatchesStatus(f *proxy.Flow, st string) bool {
	switch st {
	case "2xx":
		return f.StatusCode >= 200 && f.StatusCode < 300
	case "3xx":
		return f.StatusCode >= 300 && f.StatusCode < 400
	case "4xx":
		return f.StatusCode >= 400 && f.StatusCode < 500
	case "5xx":
		return f.StatusCode >= 500 && f.StatusCode < 600
	case "error":
		return f.Error != "" || f.StatusCode >= 400
	default:
		code, err := strconv.Atoi(st)
		if err != nil {
			return false
		}
		return f.StatusCode == code
	}
}

func flowMatchesProtocol(f *proxy.Flow, proto string) bool {
	p := strings.ToLower(strings.TrimSpace(f.Protocol))
	s := strings.ToLower(strings.TrimSpace(f.Scheme))
	switch proto {
	case "http":
		return s == "http" || (s == "" && strings.HasPrefix(p, "http/1"))
	case "https":
		return s == "https"
	case "h2", "http2":
		return p == "h2" || p == "http/2" || p == "http/2.0" || strings.HasPrefix(p, "h2")
	case "ws":
		return f.IsWebSocket && s != "wss" && s != "https"
	case "wss":
		return f.IsWebSocket && (s == "wss" || s == "https")
	case "sse":
		return f.IsSSE || strings.Contains(strings.ToLower(respMIME(f)), "text/event-stream")
	case "grpc":
		return isFlowGRPC(f)
	case "tcp":
		return s == "tcp" || p == "tcp" || f.TCPChunkCount > 0 || f.TCP != nil
	case "dns":
		return isFlowDNS(f)
	default:
		return strings.Contains(p, proto) || s == proto
	}
}

func flowMatchesDevice(f *proxy.Flow, q string) bool {
	return strings.Contains(strings.ToLower(f.DeviceName), q) ||
		strings.Contains(strings.ToLower(f.ClientIP), q)
}

func flowMatchesApp(f *proxy.Flow, q string) bool {
	return strings.Contains(strings.ToLower(f.AppName), q) ||
		strings.Contains(strings.ToLower(f.AppPackage), q)
}

// aiToolGetStats 一次返回抓包全貌（统计/聚合），只读。
//
// 为什么是「多维一次返回」而不是 group_by 分次：AI 排障时通常要同时看
// 落点（域名）、结果（状态码）与代价（耗时/字节），分四次调既慢又费 token。
func (a *Server) aiToolGetStats() ai.Tool {
	return ai.Tool{
		Name:        "get_stats",
		Description: "统计抓包会话（一次调用拿全貌）：总数、按域名/状态码/方法分组计数、耗时 p50/p95、请求与响应总字节。支持 source 数据源与 query 过滤（URL / 方法 / 状态码子串），不含 body。",
		Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"source": map[string]any{
					"type":        "string",
					"description": "数据源：live（默认）、file:... 导入标签或历史批次 id（可从 list_sources 获取）。",
				},
				"query": map[string]any{
					"type":        "string",
					"description": "过滤关键字：URL 子串、HTTP 方法（GET/POST…）或状态码（如 404）。不区分大小写。",
				},
				"top": map[string]any{
					"type":        "integer",
					"description": "域名分组显示前 N 个，默认 10，上限 50。",
				},
			},
		},
		Run: func(ctx context.Context, args json.RawMessage) (string, error) {
			var in struct {
				Source string `json:"source"`
				Query  string `json:"query"`
				Top    int    `json:"top"`
			}
			if trimmed := strings.TrimSpace(string(args)); trimmed != "" && trimmed != "null" {
				if err := json.Unmarshal(args, &in); err != nil {
					return "", fmt.Errorf("参数解析失败: %v", err)
				}
			}
			flows, _, err := a.resolveFlowsBySource(in.Source)
			if err != nil {
				return "", err
			}
			return renderFlowStats(flows, in.Query, in.Top), nil
		},
	}
}

// renderFlowStats 把会话列表聚合成给人/模型看的文本。
func renderFlowStats(flows []*proxy.Flow, query string, top int) string {
	if top <= 0 {
		top = 10
	}
	if top > 50 {
		top = 50
	}
	q := strings.ToLower(strings.TrimSpace(query))
	picked := make([]*proxy.Flow, 0, len(flows))
	for _, f := range flows {
		if f == nil {
			continue
		}
		if q != "" {
			hay := strings.ToLower(f.Method + " " + f.URL + " " + strconv.Itoa(f.StatusCode))
			if !strings.Contains(hay, q) {
				continue
			}
		}
		picked = append(picked, f)
	}
	if len(picked) == 0 {
		return "（没有匹配的会话）"
	}

	domains := map[string]int{}
	methods := map[string]int{}
	status := map[string]int{}
	durations := make([]int64, 0, len(picked))
	var reqBytes, respBytes int64
	for _, f := range picked {
		host := f.Host
		if host == "" {
			if u, err := url.Parse(f.URL); err == nil {
				host = u.Host
			}
		}
		if host == "" {
			host = "(无主机)"
		}
		domains[host]++
		methods[strings.ToUpper(f.Method)]++
		switch {
		case f.StatusCode >= 200 && f.StatusCode < 300:
			status["2xx"]++
		case f.StatusCode >= 300 && f.StatusCode < 400:
			status["3xx"]++
		case f.StatusCode >= 400 && f.StatusCode < 500:
			status["4xx"]++
		case f.StatusCode >= 500:
			status["5xx"]++
		default:
			status["无/进行中"]++
		}
		durations = append(durations, f.DurationMs)
		reqBytes += int64(f.ReqSize)
		respBytes += int64(f.RespSize)
	}
	sort.Slice(durations, func(i, j int) bool { return durations[i] < durations[j] })
	pct := func(p float64) int64 {
		if len(durations) == 0 {
			return 0
		}
		i := int(p * float64(len(durations)-1))
		return durations[i]
	}

	type kv struct {
		k string
		n int
	}
	topDomains := make([]kv, 0, len(domains))
	for k, n := range domains {
		topDomains = append(topDomains, kv{k, n})
	}
	sort.Slice(topDomains, func(i, j int) bool {
		if topDomains[i].n != topDomains[j].n {
			return topDomains[i].n > topDomains[j].n
		}
		return topDomains[i].k < topDomains[j].k
	})

	var b strings.Builder
	head := fmt.Sprintf("共 %d 条会话", len(picked))
	if q != "" {
		head += fmt.Sprintf("（过滤：%q）", query)
	}
	b.WriteString(head + "\n")
	fmt.Fprintf(&b, "状态码：2xx %d / 3xx %d / 4xx %d / 5xx %d / 无或进行中 %d\n",
		status["2xx"], status["3xx"], status["4xx"], status["5xx"], status["无/进行中"])
	// 方法按次数降序
	ms := make([]kv, 0, len(methods))
	for k, n := range methods {
		ms = append(ms, kv{k, n})
	}
	sort.Slice(ms, func(i, j int) bool { return ms[i].n > ms[j].n })
	parts := make([]string, 0, len(ms))
	for _, x := range ms {
		parts = append(parts, fmt.Sprintf("%s %d", x.k, x.n))
	}
	fmt.Fprintf(&b, "方法：%s\n", strings.Join(parts, " / "))
	fmt.Fprintf(&b, "耗时：p50 %dms · p95 %dms · 最大 %dms\n", pct(0.5), pct(0.95), durations[len(durations)-1])
	fmt.Fprintf(&b, "字节：请求 %s / 响应 %s\n", humanBytes(reqBytes), humanBytes(respBytes))
	fmt.Fprintf(&b, "域名 Top %d：\n", minInt(top, len(topDomains)))
	for i, x := range topDomains {
		if i >= top {
			break
		}
		fmt.Fprintf(&b, "  %-40s %d\n", x.k, x.n)
	}
	if len(topDomains) > top {
		fmt.Fprintf(&b, "  …（另有 %d 个域名未列出）\n", len(topDomains)-top)
	}
	return b.String()
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func humanBytes(n int64) string {
	const unit = 1024
	if n < unit {
		return fmt.Sprintf("%d B", n)
	}
	div, exp := int64(unit), 0
	for v := n / unit; v >= unit; v /= unit {
		div *= unit
		exp++
	}
	return fmt.Sprintf("%.1f %cB", float64(n)/float64(div), "KMGTPE"[exp])
}

// aiToolGetRaw 取单条会话的原始报文视图（文本或 16 进制），只读。
//
// 与 get_flow 的分工：get_flow 面向「读内容」，会把文本内联并落盘；
// get_raw 面向「看字节」——二进制/压缩/乱码/超大正文分段续读时用 offset + decoded + hex。
func (a *Server) aiToolGetRaw() ai.Tool {
	return ai.Tool{
		Name:        "get_raw",
		Description: "取单条会话的原始报文：支持 source、side=req|resp、part=headers|body|all、format=text|hex（16 进制转储，含 ASCII 列）、offset 分段偏移、decoded=true(默认解压)|false(原始传输字节)。自动回源落盘大正文，默认 resp/body/text，最多 8KB（limit 上限 64KB）。",
		Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"flowId":  map[string]any{"type": "string", "description": "会话 id（从 list_flows / search_flows 取）"},
				"source":  map[string]any{"type": "string", "description": "数据源：live（默认）/ file:... / 历史批次 id；省略时自动兜底查找"},
				"side":    map[string]any{"type": "string", "enum": []string{"req", "resp"}, "description": "req 或 resp，默认 resp"},
				"part":    map[string]any{"type": "string", "enum": []string{"headers", "body", "all"}, "description": "headers / body / all，默认 body"},
				"format":  map[string]any{"type": "string", "enum": []string{"text", "hex"}, "description": "text 或 hex，默认 text"},
				"offset":  map[string]any{"type": "integer", "description": "字节偏移（默认 0，用于超 64KB 报文分页续读）"},
				"limit":   map[string]any{"type": "integer", "description": "最多返回字节数，默认 8192，上限 65536"},
				"decoded": map[string]any{"type": "boolean", "description": "默认 true 按 Content-Encoding 解压；false 返回原始传输字节（排查 gzip/br/zstd 压缩用）"},
			},
			"required": []string{"flowId"},
		},
		Run: func(ctx context.Context, args json.RawMessage) (string, error) {
			var in struct {
				FlowID  string `json:"flowId"`
				Source  string `json:"source"`
				Side    string `json:"side"`
				Part    string `json:"part"`
				Format  string `json:"format"`
				Offset  int    `json:"offset"`
				Limit   int    `json:"limit"`
				Decoded *bool  `json:"decoded"`
			}
			if err := json.Unmarshal(args, &in); err != nil {
				return "", fmt.Errorf("参数解析失败: %v", err)
			}
			f, resolvedSrc, err := a.resolveFlowByIDAndSource(in.FlowID, in.Source)
			if err != nil {
				return "", err
			}
			side := strings.ToLower(strings.TrimSpace(in.Side))
			if side != "req" {
				side = "resp"
			}
			part := strings.ToLower(strings.TrimSpace(in.Part))
			switch part {
			case "headers", "all":
			default:
				part = "body"
			}
			format := strings.ToLower(strings.TrimSpace(in.Format))
			if format != "hex" {
				format = "text"
			}
			offset := in.Offset
			if offset < 0 {
				offset = 0
			}
			limit := in.Limit
			if limit <= 0 {
				limit = 8 * 1024
			}
			if limit > 64*1024 {
				limit = 64 * 1024
			}
			decoded := true
			if in.Decoded != nil {
				decoded = *in.Decoded
			}

			var chunk []byte
			var total int64
			if part == "body" || part == "all" {
				var rerr error
				chunk, total, _, rerr = a.readFlowBodySlice(f, resolvedSrc, side, decoded, offset, limit)
				if rerr != nil {
					return "", rerr
				}
			}
			return renderRawViewEx(f, side, part, format, offset, limit, decoded, chunk, total), nil
		},
	}
}

// renderRawView 渲染 headers / body / all 的文本或 hex 视图（纯内存向后兼容入口）。
func renderRawView(f *proxy.Flow, side, part, format string, limit int) string {
	var chunk []byte
	var total int64
	if part == "body" || part == "all" {
		raw := flowRawBody(f, side)
		total = int64(len(raw))
		if len(raw) > limit {
			chunk = raw[:limit]
		} else {
			chunk = raw
		}
	}
	return renderRawViewEx(f, side, part, format, 0, limit, true, chunk, total)
}

func renderRawViewEx(f *proxy.Flow, side, part, format string, offset, limit int, decoded bool, chunk []byte, total int64) string {
	var b strings.Builder
	mode := "decoded"
	if !decoded {
		mode = "raw"
	}
	fmt.Fprintf(&b, "# %s %s (%s, %s)\n", strings.ToUpper(f.Method), f.URL, side, mode)
	if part == "headers" || part == "all" {
		hs := f.RespHeaders
		if side == "req" {
			hs = f.ReqHeaders
		}
		b.WriteString("## 头\n")
		for _, kv := range hs {
			fmt.Fprintf(&b, "%s: %s\n", kv[0], kv[1])
		}
	}
	if part == "body" || part == "all" {
		b.WriteString("\n## 正文\n")
		if total == 0 {
			b.WriteString("（空）\n")
		} else if int64(offset) >= total {
			fmt.Fprintf(&b, "（offset=%d 超出正文总长度 total=%d）\n", offset, total)
		} else {
			if format == "hex" {
				b.WriteString(hexDumpOffset(chunk, offset))
			} else {
				b.WriteString(string(chunk))
				if !strings.HasSuffix(string(chunk), "\n") {
					b.WriteString("\n")
				}
			}
			nextOff := int64(offset) + int64(len(chunk))
			if nextOff < total {
				fmt.Fprintf(&b, "\n…（已截断，total=%d, offset=%d, returned=%d; 续读请传 offset=%d）\n",
					total, offset, len(chunk), nextOff)
			}
		}
	}
	return b.String()
}

// flowRawBody 取某一侧的原始字节：优先用抓包时保留的 base64 原始字节。
func flowRawBody(f *proxy.Flow, side string) []byte {
	if side == "req" {
		if f.ReqBodyRawB64 != "" {
			if raw, err := base64.StdEncoding.DecodeString(f.ReqBodyRawB64); err == nil {
				return raw
			}
		}
		if f.ReqBodyBase64 != "" {
			if raw, err := base64.StdEncoding.DecodeString(f.ReqBodyBase64); err == nil {
				return raw
			}
		}
		return []byte(f.ReqBody)
	}
	if f.RespBodyBase64 != "" {
		if raw, err := base64.StdEncoding.DecodeString(f.RespBodyBase64); err == nil {
			return raw
		}
	}
	return []byte(f.RespBody)
}

// hexDump 输出经典的 16 字节一行转储：偏移 + hex + ASCII。
func hexDump(raw []byte) string {
	return hexDumpOffset(raw, 0)
}

func hexDumpOffset(raw []byte, baseOffset int) string {
	var b strings.Builder
	for off := 0; off < len(raw); off += 16 {
		end := off + 16
		if end > len(raw) {
			end = len(raw)
		}
		chunk := raw[off:end]
		fmt.Fprintf(&b, "%08x  ", baseOffset+off)
		for i := 0; i < 16; i++ {
			if i < len(chunk) {
				fmt.Fprintf(&b, "%02x ", chunk[i])
			} else {
				b.WriteString("   ")
			}
			if i == 7 {
				b.WriteString(" ")
			}
		}
		b.WriteString(" |")
		for _, c := range chunk {
			if c >= 0x20 && c < 0x7f {
				b.WriteByte(c)
			} else {
				b.WriteByte('.')
			}
		}
		b.WriteString("|\n")
	}
	return b.String()
}

// aiToolGetFlow 返回单条会话的完整头部、排障元信息、流摘要与 body。
//
// body 策略：
// - 自动回源 ReqBodyFile / RespBodyFile 落盘正文；
// - <=16MB：文本 body 内联前 8KB 并全量落盘至 BodyStore（返回路径），二进制只给路径/MIME/大小；
// - >16MB：不二次拷贝到 BodyStore，文本内联前 8KB 并提示用 get_raw(offset=...) 分段续读。
func (a *Server) aiToolGetFlow(bodyStore *mcpsrv.BodyStore) ai.Tool {
	return ai.Tool{
		Name:        "get_flow",
		Description: "取单条会话的完整请求/响应头、排障元信息、流式协议摘要与 body（支持 source 与落盘大正文回源）。文本 body 内联前 8KB 并落盘（<=16MB 返回文件路径，>16MB 引导用 get_raw 分段续读）；二进制 body 只给路径/类型与大小。",
		Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"flowId": map[string]any{
					"type":        "string",
					"description": "会话 id（可从 list_flows / search_flows 的结果里取）",
				},
				"source": map[string]any{
					"type":        "string",
					"description": "数据源：live / file:... / 历史批次 id；省略时按 live -> 文件标签 -> 历史批次自动兜底查找。",
				},
			},
			"required": []string{"flowId"},
		},
		Run: func(ctx context.Context, args json.RawMessage) (string, error) {
			var in struct {
				FlowID string `json:"flowId"`
				Source string `json:"source"`
			}
			if err := json.Unmarshal(args, &in); err != nil {
				return "", fmt.Errorf("参数解析失败: %v", err)
			}
			f, resolvedSrc, err := a.resolveFlowByIDAndSource(in.FlowID, in.Source)
			if err != nil {
				return "", err
			}
			// body 落盘要顺手做一次清理（触发式，见 BodyStore.Cleanup 注释）
			if bodyStore != nil {
				_, _ = bodyStore.Cleanup()
			}
			return a.renderFlowDetailFromSource(f, resolvedSrc, bodyStore), nil
		},
	}
}

// renderFlowDetail 把一条 Flow 渲染成给模型看的文本（纯内存向后兼容入口）。
func renderFlowDetail(f *proxy.Flow, store *mcpsrv.BodyStore) string {
	return renderFlowDetailCore(nil, f, "", store)
}

func (a *Server) renderFlowDetailFromSource(f *proxy.Flow, source string, store *mcpsrv.BodyStore) string {
	return renderFlowDetailCore(a, f, source, store)
}

func renderFlowDetailCore(a *Server, f *proxy.Flow, source string, store *mcpsrv.BodyStore) string {
	var b strings.Builder
	fmt.Fprintf(&b, "# %s %s\n", strings.ToUpper(f.Method), f.URL)
	fmt.Fprintf(&b, "status: %d %s | protocol: %s | 耗时: %dms | 时间: %s\n",
		f.StatusCode, f.StatusText, f.Protocol, f.DurationMs, f.Time.Format("2006-01-02 15:04:05"))

	// 补齐排障元信息（非空才输出，保持紧凑）
	var meta []string
	if source != "" && source != "live" {
		meta = append(meta, "source="+source)
	}
	if f.ClientIP != "" {
		meta = append(meta, "clientIP="+f.ClientIP)
	}
	if f.DeviceName != "" {
		meta = append(meta, "deviceName="+f.DeviceName)
	}
	if f.AppName != "" {
		meta = append(meta, "appName="+f.AppName)
	}
	if f.AppPackage != "" {
		meta = append(meta, "appPackage="+f.AppPackage)
	}
	if f.Origin != "" {
		meta = append(meta, "origin="+f.Origin)
	}
	if f.Tunnel {
		meta = append(meta, "tunnel=true")
	}
	if f.Pending {
		meta = append(meta, "pending=true")
	}
	if f.GatewayAction != "" {
		gw := f.GatewayAction
		if f.GatewayRule != "" {
			gw += "(" + f.GatewayRule + ")"
		}
		meta = append(meta, "gateway="+gw)
	}
	if f.Highlight != "" {
		meta = append(meta, "highlight="+f.Highlight)
	}
	if f.Remark != "" {
		meta = append(meta, "remark="+singleLineText(f.Remark))
	}
	if len(meta) > 0 {
		b.WriteString("meta: " + strings.Join(meta, " | ") + "\n")
	}
	if f.Error != "" {
		fmt.Fprintf(&b, "error: %s\n", f.Error)
	}
	if len(f.Interceptors) > 0 || len(f.InterceptorHits) > 0 {
		var parts []string
		if len(f.Interceptors) > 0 {
			parts = append(parts, "类别="+strings.Join(f.Interceptors, ","))
		}
		if len(f.InterceptorHits) > 0 {
			hits := make([]string, 0, len(f.InterceptorHits))
			for _, h := range f.InterceptorHits {
				label := h.Name
				if label == "" {
					label = h.ID
				}
				if label == "" {
					label = h.Kind
				}
				hits = append(hits, fmt.Sprintf("%s:%s(x%d)", h.Kind, label, h.Count))
			}
			parts = append(parts, "命中="+strings.Join(hits, ", "))
		}
		b.WriteString("interceptors: " + strings.Join(parts, " | ") + "\n")
	}
	if len(f.Notes) > 0 {
		b.WriteString("notes: " + strings.Join(f.Notes, "; ") + "\n")
	}
	if hint := flowProtocolHint(f); hint != "" {
		b.WriteString(hint + "\n")
	}

	writeHeaders(&b, "请求头", f.ReqHeaders)
	reqRendered, reqTextForForm, reqSize := renderFlowSideBody(a, f, source, "req", store)
	if reqRendered != "" {
		fmt.Fprintf(&b, "\n## 请求体（%d 字节）\n", reqSize)
		b.WriteString(reqRendered)
		if reqTextForForm != "" {
			appendFormFields(&b, "表单字段", reqMIME(f), reqTextForForm)
		}
	}

	writeHeaders(&b, "响应头", f.RespHeaders)
	respRendered, respTextForForm, respSize := renderFlowSideBody(a, f, source, "resp", store)
	if respRendered != "" {
		fmt.Fprintf(&b, "\n## 响应体（%d 字节）\n", respSize)
		b.WriteString(respRendered)
		if respTextForForm != "" {
			appendFormFields(&b, "响应表单字段", respMIME(f), respTextForForm)
		}
	}
	return b.String()
}

func flowProtocolHint(f *proxy.Flow) string {
	var hints []string
	if f.IsWebSocket {
		_, open, total, _ := f.SnapshotWS(0)
		if total > 0 || f.WS != nil {
			hints = append(hints, fmt.Sprintf("[流式协议] WebSocket 帧数=%d（open=%v），调用 get_flow_stream 查看", total, open))
		} else {
			hints = append(hints, "[流式协议] WebSocket 会话，调用 get_flow_stream 查看帧数据")
		}
	}
	if f.IsSSE {
		_, open, total, _ := f.SnapshotSSE(0)
		if total == 0 && f.SSECount > 0 {
			total = f.SSECount
		}
		hints = append(hints, fmt.Sprintf("[流式协议] SSE 事件数=%d（open=%v），调用 get_flow_stream 查看", total, open))
	}
	if f.TCPChunkCount > 0 || f.TCP != nil || (f.AppProto != "" && !strings.EqualFold(f.AppProto, "dns")) {
		_, open, total, _, appProto, _ := f.SnapshotTCP(0)
		if total == 0 {
			total = f.TCPChunkCount
		}
		if appProto == "" {
			appProto = f.AppProto
		}
		hints = append(hints, fmt.Sprintf("[流式协议] TCP 分片=%d（appProto=%s, open=%v），调用 get_flow_stream 查看", total, orUnknown(appProto), open))
	}
	if isFlowDNS(f) {
		hints = append(hints, "[特殊协议] DNS 报文，可调用 get_flow_stream(kind=\"dns\") 解析查询与应答记录")
	}
	if isFlowGRPC(f) || strings.Contains(strings.ToLower(reqMIME(f)), "protobuf") || strings.Contains(strings.ToLower(respMIME(f)), "protobuf") {
		extra := ""
		if f.GRPCStatus != "" {
			extra = fmt.Sprintf("（grpc-status=%s %s）", f.GRPCStatus, proxy.GRPCStatusName(f.GRPCStatus))
		}
		hints = append(hints, fmt.Sprintf("[Protobuf/gRPC]%s 可调用 decode_protobuf 解码", extra))
	}
	if strings.Contains(strings.ToLower(reqMIME(f)), "cbor") || strings.Contains(strings.ToLower(respMIME(f)), "cbor") {
		hints = append(hints, "[特殊协议] CBOR 负载，可调用 get_flow_stream(kind=\"cbor\") 解码")
	}
	return strings.Join(hints, "\n")
}

// renderFlowSideBody 渲染单侧正文：优先回源 spool 文件（<=16MB 走 BodyStore 落盘，>16MB 不二次拷贝仅内联前 8KB 并提示用 get_raw 分段读）。
func renderFlowSideBody(a *Server, f *proxy.Flow, source, side string, store *mcpsrv.BodyStore) (rendered, formText string, displaySize int64) {
	var text, b64, rawB64, ct, enc string
	var declaredSize int64
	if side == "req" {
		text, b64, rawB64 = f.ReqBody, f.ReqBodyBase64, f.ReqBodyRawB64
		ct = reqMIME(f)
		enc = headerValue(f.ReqHeaders, "Content-Encoding")
		declaredSize = int64(f.ReqBodySize)
	} else {
		text, b64 = f.RespBody, f.RespBodyBase64
		ct = respMIME(f)
		enc = headerValue(f.RespHeaders, "Content-Encoding")
		declaredSize = int64(f.RespBodySize)
	}

	var spoolPath string
	if a != nil {
		spoolPath = a.flowSpoolPath(f, source, side)
	} else {
		if side == "req" && f.ReqBodyFile != "" {
			if _, err := os.Stat(f.ReqBodyFile); err == nil {
				spoolPath = f.ReqBodyFile
			}
		} else if side == "resp" && f.RespBodyFile != "" {
			if _, err := os.Stat(f.RespBodyFile); err == nil {
				spoolPath = f.RespBodyFile
			}
		}
	}

	if spoolPath != "" {
		if st, err := os.Stat(spoolPath); err == nil {
			// 未压缩且超 16MB：绝不整读或二次拷贝到 BodyStore
			if strings.TrimSpace(enc) == "" && st.Size() > getFlowMaxSpoolCopyBytes {
				head, _ := readFilePrefix(spoolPath, mcpsrv.InlineBodyLimit+4)
				head, _ = trimUTF8BytesPrefix(head, mcpsrv.InlineBodyLimit)
				size := st.Size()
				if declaredSize > size {
					size = declaredSize
				}
				return renderOversizedBody(f.ID, source, side, ct, head, size), "", size
			}
			dec, status, msg := decodeSpooledBody(spoolPath, enc)
			if status == http.StatusOK {
				size := int64(len(dec))
				if size == 0 {
					return "", "", 0
				}
				if size > getFlowMaxSpoolCopyBytes {
					head, _ := trimUTF8BytesPrefix(dec, mcpsrv.InlineBodyLimit)
					return renderOversizedBody(f.ID, source, side, ct, head, size), "", size
				}
				out := renderBodyBytes(store, f.ID, side, dec, ct)
				ft := ""
				if isTextual(dec, ct) {
					ft = string(dec)
				}
				return out, ft, size
			}
			// 超过 64MB 解码上限或解压失败：提示用 get_raw 查看原始字节，不让整个 get_flow 失败
			size := st.Size()
			if declaredSize > size {
				size = declaredSize
			}
			return fmt.Sprintf("（落盘正文解码受限：%s；原始大小 %d 字节；可用 get_raw(flowId=%q%s, side=%q, decoded=false, offset=0) 查看原始字节）\n",
				msg, size, f.ID, formatGetRawSourceArg(source), side), "", size
		}
	}

	if text == "" && b64 == "" && rawB64 == "" {
		return "", "", 0
	}

	// 兼容内存路径：有 ReqBodyRawB64 且 ReqBody/ReqBodyBase64 为空时优先解出字节
	if text == "" && b64 == "" && rawB64 != "" {
		b64 = rawB64
	}
	if declaredSize == 0 {
		if text != "" {
			declaredSize = int64(len(text))
		}
	}
	if b64 != "" && text == "" {
		if raw, err := base64.StdEncoding.DecodeString(b64); err == nil {
			if strings.TrimSpace(enc) != "" && !strings.HasPrefix(strings.ToLower(strings.TrimSpace(ct)), "image/") {
				if dec, status, _ := decodeRawBody(raw, enc); status == http.StatusOK {
					raw = dec
				}
			}
			if declaredSize == 0 {
				declaredSize = int64(len(raw))
			}
			if int64(len(raw)) > getFlowMaxSpoolCopyBytes {
				head, _ := trimUTF8BytesPrefix(raw, mcpsrv.InlineBodyLimit)
				return renderOversizedBody(f.ID, source, side, ct, head, int64(len(raw))), "", int64(len(raw))
			}
			return renderBodyBytes(store, f.ID, side, raw, ct), "", declaredSize
		}
	}
	return renderBody(store, f.ID, side, text, b64, ct), text, declaredSize
}

func formatGetRawSourceArg(source string) string {
	s := strings.TrimSpace(source)
	if s == "" || s == "live" {
		return ""
	}
	return fmt.Sprintf(", source=%q", s)
}

func renderOversizedBody(flowID, source, side, ct string, head []byte, totalSize int64) string {
	srcArg := formatGetRawSourceArg(source)
	var b strings.Builder
	if isTextual(head, ct) {
		b.WriteString(string(head))
		if !strings.HasSuffix(string(head), "\n") {
			b.WriteString("\n")
		}
		fmt.Fprintf(&b, "…（已截断，仅内联前 %d 字节；正文总计 %d 字节，超 16MB 未二次落盘；续读请调用 get_raw(flowId=%q%s, side=%q, offset=%d)）\n",
			len(head), totalSize, flowID, srcArg, side, len(head))
	} else {
		fmt.Fprintf(&b, "（二进制，%d 字节，%s；超 16MB 未二次落盘；如需查看原始字节请调用 get_raw(flowId=%q%s, side=%q, format=\"hex\", offset=0)）\n",
			totalSize, orUnknown(ct), flowID, srcArg, side)
	}
	return b.String()
}

func renderBodyBytes(store *mcpsrv.BodyStore, flowID, name string, raw []byte, ct string) string {
	if store == nil {
		if isTextual(raw, ct) {
			return truncateText(string(raw), mcpsrv.InlineBodyLimit)
		}
		return fmt.Sprintf("（二进制 body，%d 字节，%s，未配置落盘）\n", len(raw), orUnknown(ct))
	}
	info, err := store.Save(flowID, name, raw, ct)
	if err != nil {
		return "（body 处理失败：" + err.Error() + "）\n"
	}
	return formatBodyInfo(info)
}

func formatBodyInfo(info mcpsrv.BodyInfo) string {
	var b strings.Builder
	if info.Binary {
		fmt.Fprintf(&b, "（二进制，%d 字节，%s）\n", info.Size, orUnknown(info.MIME))
	} else if info.Inline != "" {
		b.WriteString(info.Inline)
		if info.Truncated {
			fmt.Fprintf(&b, "\n…（已截断，仅前 %d 字节）\n", mcpsrv.InlineBodyLimit)
		}
		if !strings.HasSuffix(info.Inline, "\n") {
			b.WriteString("\n")
		}
	}
	if info.Path != "" {
		fmt.Fprintf(&b, "→ 完整内容已落盘：%s（%d 字节）\n", info.Path, info.Size)
	}
	return b.String()
}

// appendFormFields 在原始正文之后补一段结构化的表单字段。
// 只加不删：非表单类型不输出，原有段落与措辞一个字都不动。
// 为什么需要：外部 AI 拿到的是带 boundary 的裸文本，判断「哪个字段是什么」得自己再解一遍。
func appendFormFields(b *strings.Builder, title, ct, body string) {
	fields := formFieldsFrom(ct, body)
	if len(fields) == 0 {
		return
	}
	const maxShown = 50
	n := len(fields)
	if n > maxShown {
		n = maxShown
	}
	fmt.Fprintf(b, "\n## %s（%d 项）\n", title, len(fields))
	for i := 0; i < n; i++ {
		fmt.Fprintf(b, "- %s = %s\n", singleLineText(fields[i][0]), singleLineText(fields[i][1]))
	}
	if len(fields) > n {
		fmt.Fprintf(b, "- …（共 %d 项，已列前 %d 项）\n", len(fields), n)
	}
}

// formFieldsFrom 解析 urlencoded / multipart 表单；其它类型返回 nil。
// 注意：这里不做非 UTF-8 charset 解码（前端负责 GBK 的展示），
// 因此 GBK 字段在 MCP 输出里仍是 %XX —— 与「原文」一致，不额外编造。
func formFieldsFrom(ct, body string) [][2]string {
	mt := strings.ToLower(strings.TrimSpace(strings.Split(ct, ";")[0]))
	switch {
	case strings.HasPrefix(mt, "multipart/form-data"):
		mediaType, params, err := mime.ParseMediaType(ct)
		if err != nil || mediaType != "multipart/form-data" || params["boundary"] == "" {
			return nil
		}
		r := multipart.NewReader(strings.NewReader(body), params["boundary"])
		var out [][2]string
		for {
			p, err := r.NextPart()
			if err != nil {
				break
			}
			name := p.FormName()
			if name == "" {
				name = "(未命名字段)"
			}
			buf, _ := io.ReadAll(io.LimitReader(p, 64*1024))
			fn := p.FileName()
			_ = p.Close()
			if fn != "" {
				out = append(out, [2]string{name, fmt.Sprintf("%s（%s，%d 字节）", fn, orUnknown(p.Header.Get("Content-Type")), len(buf))})
			} else {
				// multipart 文本段末尾的 CRLF 属于分隔符，不属于字段值
				out = append(out, [2]string{name, strings.TrimRight(string(buf), "\r\n")})
			}
		}
		return out
	case strings.HasPrefix(mt, "application/x-www-form-urlencoded"):
		return parseFormPairs(body)
	}
	return nil
}

func parseFormPairs(body string) [][2]string {
	var out [][2]string
	for _, seg := range strings.Split(body, "&") {
		if seg == "" {
			continue
		}
		k, v := seg, ""
		if i := strings.IndexByte(seg, '='); i >= 0 {
			k, v = seg[:i], seg[i+1:]
		}
		if uk, err := url.QueryUnescape(k); err == nil {
			k = uk
		}
		if uv, err := url.QueryUnescape(v); err == nil {
			v = uv
		}
		out = append(out, [2]string{k, v})
	}
	return out
}

// singleLineText 把多行值压成一行并限长，避免单个 8KB 字段把工具输出撑爆。
func singleLineText(s string) string {
	s = strings.ReplaceAll(s, "\r", "")
	s = strings.ReplaceAll(s, "\n", "\\n")
	const maxLen = 200
	if utf8.RuneCountInString(s) <= maxLen {
		return s
	}
	r := []rune(s)
	return string(r[:maxLen]) + "…"
}

func writeHeaders(b *strings.Builder, title string, hs [][2]string) {
	if len(hs) == 0 {
		return
	}
	fmt.Fprintf(b, "\n## %s\n", title)
	for _, kv := range hs {
		fmt.Fprintf(b, "%s: %s\n", kv[0], kv[1])
	}
}

// renderBody 输出单侧 body：内联片段 + 落盘路径。
func renderBody(store *mcpsrv.BodyStore, flowID, name, text, b64, mime string) string {
	if store == nil {
		// 没有 store（理论上不会发生）时退回纯文本，不丢信息
		if text != "" {
			return truncateText(text, mcpsrv.InlineBodyLimit)
		}
		return "（二进制 body，未配置落盘）\n"
	}
	info, err := store.ParseBody(flowID, name, text, b64, mime)
	if err != nil {
		return "（body 处理失败：" + err.Error() + "）\n"
	}
	return formatBodyInfo(info)
}

func orUnknown(s string) string {
	if s == "" {
		return "未知类型"
	}
	return s
}

func truncateText(s string, n int) string {
	trimmed, cut := trimUTF8Prefix(s, n)
	if !cut {
		return s
	}
	return trimmed + "\n…（已截断）\n"
}

// reqMIME / respMIME 从头部里取 Content-Type（没有就空）。
func reqMIME(f *proxy.Flow) string  { return headerValue(f.ReqHeaders, "Content-Type") }
func respMIME(f *proxy.Flow) string { return headerValue(f.RespHeaders, "Content-Type") }
