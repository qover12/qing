package uisrv

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"qing/core/internal/ai"
	"qing/core/internal/proxy"
)

const (
	// getFlowMaxSpoolCopyBytes 是 get_flow 将落盘正文二次落盘到 BodyStore 的体积上限（16MB）。
	// 超过该阈值不再二次拷贝，仅内联前 8KB（文本）或输出 MIME/大小并引导使用 get_raw(offset=...) 分段读取。
	getFlowMaxSpoolCopyBytes = 16 << 20
)

// searchFlowAllowedFields 是 search_flows 允许的 fields 枚举（与 proxy/search.go 保持同步）。
var searchFlowAllowedFields = []string{
	"all", "url", "method", "status", "host",
	"reqType", "reqHeader", "reqBody",
	"respType", "respHeader", "respBody",
	"highlight", "interceptor", "remark", "note",
	"console", "server", "client",
}

var searchFlowAllowedFieldSet = func() map[string]bool {
	m := make(map[string]bool, len(searchFlowAllowedFields))
	for _, f := range searchFlowAllowedFields {
		m[f] = true
	}
	return m
}()

var searchFlowAllowedOps = []string{"contains", "eq", "startsWith", "endsWith", "wildcard", "regex"}

var searchFlowAllowedOpSet = func() map[string]bool {
	m := make(map[string]bool, len(searchFlowAllowedOps))
	for _, op := range searchFlowAllowedOps {
		m[op] = true
	}
	return m
}()

// resolveFlowsBySource 统一按数据源解析会话切片（live / file:... / 历史批次 id）。
func (a *Server) resolveFlowsBySource(source string) ([]*proxy.Flow, string, error) {
	src := strings.TrimSpace(source)
	if src == "" || src == "live" {
		if a.srv == nil {
			return nil, "live", nil
		}
		return a.srv.Flows(), "live", nil
	}
	if strings.HasPrefix(src, "file:") {
		if a.importTabs == nil {
			return nil, "", fmt.Errorf("未找到数据源 %s（文件标签子系统未就绪），请先调用 list_sources 查看可用数据源", src)
		}
		tab := a.importTabs.Get(src)
		if tab == nil {
			return nil, "", fmt.Errorf("未找到数据源 %s，请先调用 list_sources 查看可用数据源", src)
		}
		return tab.Flows, src, nil
	}
	if a.hist == nil {
		return nil, "", fmt.Errorf("未找到数据源 %s（历史记录子系统未就绪），请先调用 list_sources 查看可用数据源", src)
	}
	b, err := a.hist.Batch(src)
	if err != nil || b == nil {
		return nil, "", fmt.Errorf("未找到数据源 %s，请先调用 list_sources 查看可用数据源", src)
	}
	return b.Flows, src, nil
}

// resolveFlowByIDAndSource 统一按 flowId 与可选 source 定位单条完整会话。
// 指定 source 时定点查找（历史批次走 FlowNoLock 避免阻塞写锁）；
// 未指定 source 时按 live → importTabs → 历史批次顺序兜底。
func (a *Server) resolveFlowByIDAndSource(id, source string) (*proxy.Flow, string, error) {
	fid := strings.TrimSpace(id)
	if fid == "" {
		return nil, "", fmt.Errorf("flowId 不能为空")
	}
	src := strings.TrimSpace(source)
	if src != "" {
		if src == "live" {
			if a.srv != nil {
				if f := a.srv.FlowByID(fid); f != nil {
					return f, "live", nil
				}
			}
			return nil, "", fmt.Errorf("找不到 flowId=%s 的会话（source=live，可能已被清空或 id 抄错）", fid)
		}
		if strings.HasPrefix(src, "file:") {
			if a.importTabs == nil {
				return nil, "", fmt.Errorf("未找到数据源 %s，请先调用 list_sources 查看可用数据源", src)
			}
			tab := a.importTabs.Get(src)
			if tab == nil {
				return nil, "", fmt.Errorf("未找到数据源 %s，请先调用 list_sources 查看可用数据源", src)
			}
			if f := a.importTabs.Flow(src, fid); f != nil {
				return f, src, nil
			}
			return nil, "", fmt.Errorf("在数据源 %s 中找不到 flowId=%s 的会话", src, fid)
		}
		if a.hist == nil {
			return nil, "", fmt.Errorf("未找到数据源 %s（历史记录未就绪），请先调用 list_sources 查看可用数据源", src)
		}
		f, err := a.hist.FlowNoLock(src, fid)
		if err != nil || f == nil {
			if _, berr := a.hist.Batch(src); berr != nil {
				return nil, "", fmt.Errorf("未找到数据源 %s，请先调用 list_sources 查看可用数据源", src)
			}
			return nil, "", fmt.Errorf("在历史批次 %s 中找不到 flowId=%s 的会话", src, fid)
		}
		return f, src, nil
	}

	// 未显式指定 source：按 live → importTabs → 历史批次兜底。
	if a.srv != nil {
		if f := a.srv.FlowByID(fid); f != nil {
			return f, "live", nil
		}
	}
	if a.importTabs != nil {
		for _, meta := range a.importTabs.ListMeta() {
			if f := a.importTabs.Flow(meta.ID, fid); f != nil {
				return f, meta.ID, nil
			}
		}
	}
	if a.hist != nil {
		if batches, err := a.hist.ListLite(); err == nil {
			for _, b := range batches {
				if b == nil || b.ID == "" {
					continue
				}
				if f, err := a.hist.FlowNoLock(b.ID, fid); err == nil && f != nil {
					return f, b.ID, nil
				}
			}
		}
	}
	return nil, "", fmt.Errorf("找不到 flowId=%s 的会话（可能已被清空或 id 抄错）", fid)
}

// flowSpoolPath 解析会话单侧正文对应的落盘绝对路径（若不存在则返回空串）。
// 仅 live 源允许按 flowId 查询实时代理 spool，防止导入文件标签或历史批次因同名 flowId 串读实时正文。
func (a *Server) flowSpoolPath(f *proxy.Flow, source, side string) string {
	if f == nil {
		return ""
	}
	isLive := source == "" || source == "live"
	isHistory := !isLive && !strings.HasPrefix(source, "file:")
	if side == "req" {
		if f.ReqBodyFile != "" && filepath.IsAbs(f.ReqBodyFile) {
			if _, err := os.Stat(f.ReqBodyFile); err == nil {
				return f.ReqBodyFile
			}
		}
		if isHistory && a.hist != nil {
			if p, ok := a.hist.ReqBodyPath(source, f.ID); ok {
				return p
			}
		}
		if isLive && a.srv != nil {
			if p, ok := a.srv.ReqBodyFilePath(f.ID); ok {
				return p
			}
		}
		if f.ReqBodyFile != "" {
			if _, err := os.Stat(f.ReqBodyFile); err == nil {
				return f.ReqBodyFile
			}
		}
		return ""
	}

	if f.RespBodyFile != "" && filepath.IsAbs(f.RespBodyFile) {
		if _, err := os.Stat(f.RespBodyFile); err == nil {
			return f.RespBodyFile
		}
	}
	if isHistory && a.hist != nil {
		if p, ok := a.hist.BodyPath(source, f.ID); ok {
			return p
		}
	}
	if isLive && a.srv != nil {
		if p, ok := a.srv.BodyFilePath(f.ID); ok {
			return p
		}
	}
	if f.RespBodyFile != "" {
		if _, err := os.Stat(f.RespBodyFile); err == nil {
			return f.RespBodyFile
		}
	}
	return ""
}

// readFlowBodyBytes 统一读取会话单侧正文字节（优先回源落盘 spool 文件，再回退内存副本）。
// decoded=true 时按 Content-Encoding 自动解压；decoded=false 时返回原始传输字节。
func (a *Server) readFlowBodyBytes(f *proxy.Flow, source, side string, decoded bool) (raw []byte, fromSpool bool, err error) {
	if f == nil {
		return nil, false, nil
	}
	enc := ""
	ct := ""
	if side == "req" {
		enc = headerValue(f.ReqHeaders, "Content-Encoding")
		ct = reqMIME(f)
	} else {
		enc = headerValue(f.RespHeaders, "Content-Encoding")
		ct = respMIME(f)
	}
	if path := a.flowSpoolPath(f, source, side); path != "" {
		if decoded {
			b, status, msg := decodeSpooledBody(path, enc)
			if status != http.StatusOK {
				return nil, true, fmt.Errorf("%s", msg)
			}
			return b, true, nil
		}
		b, rerr := readFilePrefix(path, maxDecodedBodyBytes+1)
		if rerr != nil {
			return nil, true, rerr
		}
		if len(b) > maxDecodedBodyBytes {
			return nil, true, fmt.Errorf("正文超过 %s 整读上限，请使用 offset 分段读取", humanBytes(maxDecodedBodyBytes))
		}
		return b, true, nil
	}

	if side == "req" {
		for _, b64 := range []string{f.ReqBodyRawB64, f.ReqBodyBase64} {
			if b64 != "" {
				b, derr := base64.StdEncoding.DecodeString(b64)
				if derr == nil {
					if decoded && strings.TrimSpace(enc) != "" {
						if dec, status, _ := decodeRawBody(b, enc); status == http.StatusOK {
							return dec, false, nil
						}
					}
					return b, false, nil
				}
			}
		}
		return []byte(f.ReqBody), false, nil
	}

	if f.RespBodyBase64 != "" {
		b, derr := base64.StdEncoding.DecodeString(f.RespBodyBase64)
		if derr == nil {
			if decoded && strings.TrimSpace(enc) != "" && !strings.HasPrefix(strings.ToLower(strings.TrimSpace(ct)), "image/") {
				if dec, status, _ := decodeRawBody(b, enc); status == http.StatusOK {
					return dec, false, nil
				}
			}
			return b, false, nil
		}
	}
	return []byte(f.RespBody), false, nil
}

// readFlowBodySlice 读取单侧正文从 offset 起的最多 limit 字节，并返回总长度。
// decoded=false 且存在落盘文件时直接 Seek 分片读取，支持超大文件任意偏移查看。
func (a *Server) readFlowBodySlice(f *proxy.Flow, source, side string, decoded bool, offset, limit int) (chunk []byte, total int64, fromSpool bool, err error) {
	if offset < 0 {
		offset = 0
	}
	if !decoded {
		if path := a.flowSpoolPath(f, source, side); path != "" {
			fh, oerr := os.Open(path)
			if oerr != nil {
				return nil, 0, true, oerr
			}
			defer fh.Close()
			st, serr := fh.Stat()
			if serr != nil {
				return nil, 0, true, serr
			}
			total = st.Size()
			if int64(offset) >= total {
				return nil, total, true, nil
			}
			if _, serr := fh.Seek(int64(offset), io.SeekStart); serr != nil {
				return nil, total, true, serr
			}
			buf, rerr := io.ReadAll(io.LimitReader(fh, int64(limit)))
			if rerr != nil {
				return nil, total, true, rerr
			}
			return buf, total, true, nil
		}
	}

	raw, spool, rerr := a.readFlowBodyBytes(f, source, side, decoded)
	if rerr != nil {
		return nil, 0, spool, rerr
	}
	total = int64(len(raw))
	if int64(offset) >= total {
		return nil, total, spool, nil
	}
	end := offset + limit
	if end > len(raw) {
		end = len(raw)
	}
	return raw[offset:end], total, spool, nil
}

// aiToolListSources 列出全部可用会话数据源（live / 导入文件标签 / 历史批次），只读。
func (a *Server) aiToolListSources() ai.Tool {
	return ai.Tool{
		Name:        "list_sources",
		Description: "列出当前可用的会话数据源（live 实时列表、已打开的导入文件标签 file:...、已保存的历史批次），供 list_flows / search_flows / get_flow / get_raw / get_stats / get_flow_stream / decode_protobuf / replay 的 source 参数使用。",
		Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"limit": map[string]any{
					"type":        "integer",
					"description": "历史批次最多返回条数（按时间倒序）。默认 20，范围 1-100。",
				},
			},
			"required": []string{},
		},
		Run: func(ctx context.Context, args json.RawMessage) (string, error) {
			var in struct {
				Limit int `json:"limit"`
			}
			trimmed := strings.TrimSpace(string(args))
			if trimmed != "" && trimmed != "null" {
				if err := json.Unmarshal(args, &in); err != nil {
					return "", fmt.Errorf("参数解析失败: %v", err)
				}
			}
			limit := in.Limit
			if limit <= 0 {
				limit = 20
			}
			if limit > 100 {
				limit = 100
			}

			liveCount := 0
			if a.srv != nil {
				liveCount = len(a.srv.Flows())
			}

			out := map[string]any{
				"live": map[string]any{
					"source": "live",
					"count":  liveCount,
				},
			}

			if a.importTabs == nil {
				out["importTabs"] = map[string]any{
					"available": false,
					"reason":    "文件标签子系统未初始化",
					"items":     []any{},
				}
			} else {
				metas := a.importTabs.ListMeta()
				items := make([]map[string]any, 0, len(metas))
				for _, m := range metas {
					items = append(items, map[string]any{
						"source":    m.ID,
						"name":      m.Name,
						"count":     m.Count,
						"createdAt": m.CreatedAt,
					})
				}
				out["importTabs"] = items
			}

			if a.hist == nil {
				out["historyBatches"] = map[string]any{
					"available": false,
					"reason":    "历史记录目录未就绪",
					"items":     []any{},
				}
			} else {
				batches, err := a.hist.ListLite()
				if err != nil {
					out["historyBatches"] = map[string]any{
						"available": false,
						"reason":    err.Error(),
						"items":     []any{},
					}
				} else {
					totalBatches := len(batches)
					if len(batches) > limit {
						batches = batches[:limit]
					}
					items := make([]map[string]any, 0, len(batches))
					for _, b := range batches {
						if b == nil {
							continue
						}
						name := b.Name
						if name == "" {
							name = b.ID
						}
						created := b.StartedAt
						if created == 0 {
							created = b.EndedAt
						}
						items = append(items, map[string]any{
							"source":    b.ID,
							"name":      name,
							"count":     b.Count,
							"createdAt": created,
						})
					}
					out["historyBatches"] = items
					if totalBatches > len(items) {
						out["historyBatchesTotal"] = totalBatches
					}
				}
			}

			data, err := json.Marshal(out)
			if err != nil {
				return "", err
			}
			return string(data), nil
		},
	}
}

// aiToolSearchFlows 全量搜索会话（支持 URL / Header / Body / 正则 / 深度搜落盘正文），只读。
func (a *Server) aiToolSearchFlows() ai.Tool {
	return ai.Tool{
		Name:        "search_flows",
		Description: "在指定数据源中全量搜索会话，支持按 URL / 请求头 / 请求体 / 响应头 / 响应体 / 备注 / 拦截器 / 高亮 / 域名等字段执行子串、精确、通配符或正则搜索。默认 source=live、limit=50（上限 200）、deep=false、budgetMs=1000（上限 5000）。",
		Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"query": map[string]any{
					"type":        "string",
					"description": "搜索关键字、通配符或正则表达式（必填，非空）。",
				},
				"source": map[string]any{
					"type":        "string",
					"description": "数据源：live（默认）、file:... 导入标签或历史批次 id（可从 list_sources 获取）。",
				},
				"fields": map[string]any{
					"type": "array",
					"items": map[string]any{
						"type": "string",
						"enum": searchFlowAllowedFields,
					},
					"description": "限定搜索字段；省略或为空表示全字段 all。",
				},
				"op": map[string]any{
					"type":        "string",
					"enum":        searchFlowAllowedOps,
					"description": "匹配算子，默认 contains。",
				},
				"caseSensitive": map[string]any{
					"type":        "boolean",
					"description": "是否区分大小写，默认 false。",
				},
				"deep": map[string]any{
					"type":        "boolean",
					"description": "是否开启深度搜索（读落盘大正文并做 \\uXXXX Unicode 反转义匹配），默认 false。",
				},
				"negate": map[string]any{
					"type":        "boolean",
					"description": "是否取反（返回不匹配的会话），默认 false。",
				},
				"limit": map[string]any{
					"type":        "integer",
					"description": "最多返回命中条数，默认 50，上限 200。",
				},
				"budgetMs": map[string]any{
					"type":        "integer",
					"description": "单次搜索时间预算（毫秒），默认 1000，上限 5000。",
				},
			},
			"required": []string{"query"},
		},
		Run: func(ctx context.Context, args json.RawMessage) (string, error) {
			var in struct {
				Query         string   `json:"query"`
				Source        string   `json:"source"`
				Fields        []string `json:"fields"`
				Op            string   `json:"op"`
				CaseSensitive bool     `json:"caseSensitive"`
				Deep          bool     `json:"deep"`
				Negate        bool     `json:"negate"`
				Limit         int      `json:"limit"`
				BudgetMs      int      `json:"budgetMs"`
			}
			if err := json.Unmarshal(args, &in); err != nil {
				return "", fmt.Errorf("参数解析失败: %v", err)
			}
			q := strings.TrimSpace(in.Query)
			if q == "" {
				return "", fmt.Errorf("query 不能为空")
			}

			op := strings.TrimSpace(in.Op)
			if op == "" {
				op = "contains"
			}
			if !searchFlowAllowedOpSet[op] {
				return "", fmt.Errorf("未知 op %q（可选：%s）", op, strings.Join(searchFlowAllowedOps, " | "))
			}
			if op == "regex" {
				pat := q
				if !in.CaseSensitive {
					pat = "(?i)" + pat
				}
				if _, err := regexp.Compile(pat); err != nil {
					return "", fmt.Errorf("正则表达式无效: %v", err)
				}
			}

			cleanFields := make([]string, 0, len(in.Fields))
			for _, f := range in.Fields {
				f = strings.TrimSpace(f)
				if f == "" {
					continue
				}
				if !searchFlowAllowedFieldSet[f] {
					return "", fmt.Errorf("未知字段 %q（合法字段：%s）", f, strings.Join(searchFlowAllowedFields, ", "))
				}
				cleanFields = append(cleanFields, f)
			}

			limit := in.Limit
			if limit <= 0 {
				limit = 50
			}
			if limit > 200 {
				limit = 200
			}
			budgetMs := in.BudgetMs
			if budgetMs <= 0 {
				budgetMs = 1000
			}
			if budgetMs < 100 {
				budgetMs = 100
			}
			if budgetMs > 5000 {
				budgetMs = 5000
			}

			sq := proxy.SearchQuery{
				Q:             q,
				Fields:        cleanFields,
				Op:            op,
				CaseSensitive: in.CaseSensitive,
				Deep:          in.Deep,
				Negate:        in.Negate,
				Limit:         limit,
				BudgetMs:      budgetMs,
			}

			src := strings.TrimSpace(in.Source)
			if src == "" {
				src = "live"
			}

			var hits []*proxy.Flow
			var scanned, fileScanned int
			var truncated bool

			if src == "live" {
				if a.srv != nil {
					res := a.srv.SearchFlows(sq)
					scanned = res.Scanned
					fileScanned = res.FileScanned
					truncated = res.Truncated
					hits = make([]*proxy.Flow, 0, len(res.IDs))
					for _, id := range res.IDs {
						if f := a.srv.FlowByID(id); f != nil {
							hits = append(hits, f)
						}
					}
				}
			} else if strings.HasPrefix(src, "file:") {
				flows, _, err := a.resolveFlowsBySource(src)
				if err != nil {
					return "", err
				}
				hits, scanned, fileScanned, truncated = searchFlowSlice(flows, sq, limit, budgetMs)
			} else {
				flows, _, err := a.resolveFlowsBySource(src)
				if err != nil {
					return "", err
				}
				hits, scanned, fileScanned, truncated = a.searchHistoryFlows(src, flows, sq, limit, budgetMs)
			}

			if len(hits) == 0 {
				msg := fmt.Sprintf("（在 source=%s 中未找到匹配 %q 的会话；已扫描 %d 条", src, q, scanned)
				if fileScanned > 0 {
					msg += fmt.Sprintf("，读盘 %d 条", fileScanned)
				}
				if truncated {
					msg += fmt.Sprintf("，因达到时间预算 %dms 提前截断，可收窄 fields 或调大 budgetMs", budgetMs)
				}
				return msg + "）", nil
			}

			var b strings.Builder
			fmt.Fprintf(&b, "搜索命中 %d 条（source=%s，op=%s，已扫描 %d 条", len(hits), src, op, scanned)
			if fileScanned > 0 {
				fmt.Fprintf(&b, "，读盘 %d 条", fileScanned)
			}
			b.WriteString("）：\n")
			for _, f := range hits {
				b.WriteString(formatFlowListLine(f))
				b.WriteByte('\n')
			}
			if truncated {
				fmt.Fprintf(&b, "\n…（已截断：已扫描 %d 条、读盘 %d 条；可收窄 fields / query 或提高 limit（上限 200）/ budgetMs（上限 5000））",
					scanned, fileScanned)
			}
			return b.String(), nil
		},
	}
}

func searchFlowSlice(flows []*proxy.Flow, sq proxy.SearchQuery, limit, budgetMs int) (hits []*proxy.Flow, scanned, fileScanned int, truncated bool) {
	matcher := proxy.NewFlowSearchMatcher(sq)
	deadline := time.Now().Add(time.Duration(budgetMs) * time.Millisecond)
	hits = make([]*proxy.Flow, 0, minInt(limit, 64))
	for i := len(flows) - 1; i >= 0; i-- {
		if time.Now().After(deadline) {
			truncated = true
			break
		}
		f := flows[i]
		if f == nil {
			continue
		}
		hit, used := matcher.Match(f, deadline)
		if sq.Negate {
			hit = !hit
		}
		scanned++
		if used {
			fileScanned++
		}
		if hit {
			hits = append(hits, f)
			if len(hits) >= limit {
				if i > 0 {
					truncated = true
				}
				break
			}
		}
	}
	return hits, scanned, fileScanned, truncated
}

func (a *Server) searchHistoryFlows(bid string, summaries []*proxy.Flow, sq proxy.SearchQuery, limit, budgetMs int) (hits []*proxy.Flow, scanned, fileScanned int, truncated bool) {
	matcher := proxy.NewFlowSearchMatcher(sq)
	deadline := time.Now().Add(time.Duration(budgetMs) * time.Millisecond)

	// 若历史批次索引存在无头旧条目且需要搜头，或需要搜正文，则按需 FlowNoLock 读盘。
	indexHasHeaders := true
	for _, sum := range summaries {
		if sum != nil && sum.ID != "" && sum.ReqHeaders == nil && sum.RespHeaders == nil {
			indexHasHeaders = false
			break
		}
	}
	needFullPerFlow := matcher.NeedsBody() || (!indexHasHeaders && matcher.NeedsHeaders())

	hits = make([]*proxy.Flow, 0, minInt(limit, 64))
	for i := len(summaries) - 1; i >= 0; i-- {
		if time.Now().After(deadline) {
			truncated = true
			break
		}
		sum := summaries[i]
		if sum == nil {
			continue
		}
		target := sum
		loadedFromDisk := false
		if needFullPerFlow && a.hist != nil && sum.ID != "" {
			if full, err := a.hist.FlowNoLock(bid, sum.ID); err == nil && full != nil {
				target = full
				loadedFromDisk = true
			}
		}
		hit, used := matcher.Match(target, deadline)
		if sq.Negate {
			hit = !hit
		}
		scanned++
		if used || loadedFromDisk {
			fileScanned++
		}
		if hit {
			hits = append(hits, sum)
			if len(hits) >= limit {
				if i > 0 {
					truncated = true
				}
				break
			}
		}
	}
	return hits, scanned, fileScanned, truncated
}

// sortedStringKeys 返回 map[string]string 的排序键名列表（确定性输出）。
func sortedStringKeys(m map[string]string) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// trimUTF8Prefix 按最大字节数安全截断 UTF-8 字符串，避免将多字节字符截成非法 UTF-8 尾部。
func trimUTF8Prefix(s string, maxBytes int) (string, bool) {
	if maxBytes <= 0 {
		return "", len(s) > 0
	}
	if len(s) <= maxBytes {
		return s, false
	}
	cut := maxBytes
	for cut > 0 && maxBytes-cut < 4 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	if cut > 0 && !utf8.RuneStart(s[cut]) {
		cut = maxBytes
	}
	return s[:cut], true
}

// trimUTF8BytesPrefix 按最大字节数安全截断 UTF-8 字节切片，避免截断多字节字符。
func trimUTF8BytesPrefix(b []byte, maxBytes int) ([]byte, bool) {
	if maxBytes <= 0 {
		return nil, len(b) > 0
	}
	if len(b) <= maxBytes {
		return b, false
	}
	cut := maxBytes
	for cut > 0 && maxBytes-cut < 4 && !utf8.RuneStart(b[cut]) {
		cut--
	}
	if cut > 0 && !utf8.RuneStart(b[cut]) {
		cut = maxBytes
	}
	return b[:cut], true
}
