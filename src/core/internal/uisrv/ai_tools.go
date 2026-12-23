package uisrv

// AI 工具的「qing 内部能力」部分（P2）：重发 / 断点规则 / 网关规则。
//
// 这些工具都要动 proxy.Server 的内存态，所以注册在 uisrv（而不是 internal/ai）。
// 全部 Mutating=true ⇒ 只读档拒绝、授权档弹审批卡；「完全档」不再逐次确认。

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"time"

	"qing/core/internal/ai"
	"qing/core/internal/proxy"
)

// applyReplayHeaderOverrides 先按 removeHeaders 大小写不敏感过滤，再按 headers 大小写不敏感替换（先删全部旧同名头再写入，防止重复头）。
func applyReplayHeaderOverrides(orig [][2]string, removeHeaders []string, overrides map[string]string) [][2]string {
	out := make([][2]string, 0, len(orig)+len(overrides))
	for _, kv := range orig {
		drop := false
		for _, rem := range removeHeaders {
			if strings.TrimSpace(rem) != "" && strings.EqualFold(kv[0], strings.TrimSpace(rem)) {
				drop = true
				break
			}
		}
		if drop {
			continue
		}
		for k := range overrides {
			if strings.EqualFold(kv[0], k) {
				drop = true
				break
			}
		}
		if !drop {
			out = append(out, kv)
		}
	}
	for _, k := range sortedStringKeys(overrides) {
		out = append(out, [2]string{k, overrides[k]})
	}
	return out
}

// aiToolReplay 重发一条已抓到的会话（可覆盖方法 / URL / 头 / 体，支持多源与删除头），返回新 flowId 与响应摘要。
func (a *Server) aiToolReplay() ai.Tool {
	return ai.Tool{
		Name:        "replay",
		Description: "重发一条已抓到的会话（按 flowId，可选 source 支持重放历史批次或导入文件标签），可覆盖 method/url/headers/body 并用 removeHeaders 删除请求头；同名请求头自动大小写不敏感替换。返回新 flowId、状态码、响应大小与耗时（includeBody=true 时附带前 4KB 文本响应预览）。注意：重发按历史约定**不经过**重写/网关/断点/镜像/脚本规则（拿原始报文直发）；要验证规则请用「AI 调试端口 / 调试会话」的流量。",
		Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"flowId":        map[string]any{"type": "string", "description": "要重发的会话 id"},
				"source":        map[string]any{"type": "string", "description": "数据源：live（默认）/ file:... / 历史批次 id；省略时自动兜底查找"},
				"method":        map[string]any{"type": "string", "description": "覆盖请求方法（可选）"},
				"url":           map[string]any{"type": "string", "description": "覆盖完整 URL（可选）"},
				"headers":       map[string]any{"type": "object", "description": "覆盖/新增的请求头（可选，同名头自动大小写不敏感替换）"},
				"removeHeaders": map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "要删除的请求头名称列表（可选，大小写不敏感）"},
				"body":          map[string]any{"type": "string", "description": "覆盖请求体（可选，文本）"},
				"includeBody":   map[string]any{"type": "boolean", "description": "是否在返回中附带前 4KB 响应文本预览（默认 false）"},
			},
			"required": []string{"flowId"},
		},
		Mutating: true,
		Scope: func(args json.RawMessage) string {
			var in struct {
				FlowID string `json:"flowId"`
			}
			_ = json.Unmarshal(args, &in)
			return in.FlowID
		},
		Preview: func(args json.RawMessage) string {
			var in struct {
				FlowID        string            `json:"flowId"`
				Source        string            `json:"source"`
				Method        string            `json:"method"`
				URL           string            `json:"url"`
				Headers       map[string]string `json:"headers"`
				RemoveHeaders []string          `json:"removeHeaders"`
				Body          string            `json:"body"`
			}
			_ = json.Unmarshal(args, &in)
			var b strings.Builder
			if strings.TrimSpace(in.Source) != "" {
				fmt.Fprintf(&b, "重发 flowId=%s (source=%s)\n", in.FlowID, in.Source)
			} else {
				fmt.Fprintf(&b, "重发 flowId=%s\n", in.FlowID)
			}
			if in.Method != "" {
				fmt.Fprintf(&b, "方法覆盖: %s\n", in.Method)
			}
			if in.URL != "" {
				fmt.Fprintf(&b, "URL 覆盖: %s\n", in.URL)
			}
			if len(in.RemoveHeaders) > 0 {
				fmt.Fprintf(&b, "删除头: %s\n", strings.Join(in.RemoveHeaders, ", "))
			}
			for _, k := range sortedStringKeys(in.Headers) {
				fmt.Fprintf(&b, "头覆盖: %s: %s\n", k, in.Headers[k])
			}
			if in.Body != "" {
				body, cut := trimUTF8Prefix(in.Body, 2000)
				if cut {
					body += "…"
				}
				fmt.Fprintf(&b, "体覆盖(%d 字节):\n%s\n", len(in.Body), body)
			}
			return b.String()
		},
		Run: func(ctx context.Context, args json.RawMessage) (string, error) {
			var in struct {
				FlowID        string            `json:"flowId"`
				Source        string            `json:"source"`
				Method        string            `json:"method"`
				URL           string            `json:"url"`
				Headers       map[string]string `json:"headers"`
				RemoveHeaders []string          `json:"removeHeaders"`
				Body          string            `json:"body"`
				IncludeBody   bool              `json:"includeBody"`
			}
			if err := json.Unmarshal(args, &in); err != nil {
				return "", fmt.Errorf("参数解析失败: %v", err)
			}
			f, resolvedSrc, err := a.resolveFlowByIDAndSource(in.FlowID, in.Source)
			if err != nil {
				return "", err
			}
			var spec proxy.ReplaySpec
			if resolvedSrc == "live" && a.srv != nil {
				spec = a.srv.SpecFromFlowFull(f)
			} else {
				spec = proxy.SpecFromFlow(f)
				if spec.BodyB64 == "" && spec.Body == "" {
					if p := a.flowSpoolPath(f, resolvedSrc, "req"); p != "" {
						if st, serr := os.Stat(p); serr == nil && st.Mode().IsRegular() {
							const replayInlineCap = 8 << 20
							if st.Size() > replayInlineCap {
								spec.BodyFile = p
							} else if raw, rerr := os.ReadFile(p); rerr == nil && len(raw) > 0 {
								spec.BodyB64 = base64.StdEncoding.EncodeToString(raw)
							}
						}
					}
				}
			}
			if strings.TrimSpace(in.Method) != "" {
				spec.Method = strings.ToUpper(strings.TrimSpace(in.Method))
			}
			if strings.TrimSpace(in.URL) != "" {
				spec.URL = strings.TrimSpace(in.URL)
			}
			if len(in.RemoveHeaders) > 0 || len(in.Headers) > 0 {
				spec.Headers = applyReplayHeaderOverrides(spec.Headers, in.RemoveHeaders, in.Headers)
			}
			if in.Body != "" {
				spec.Body = in.Body
				spec.BodyB64 = ""
				spec.BodyFile = ""
			}
			// MCP / AI replay 是 AI 发起的 ⇒ 来源标 ai-local（用户自己点重放不会走这里）。
			spec.ByAI = true
			res, err := a.srv.Replay(spec)
			if err != nil {
				return "", err
			}
			if res == nil {
				return "已发起重发，但没有拿到结果会话。", nil
			}
			var b strings.Builder
			fmt.Fprintf(&b, "重发结果: newFlowId=%s | %s %s -> %d %s · 响应 %d 字节 · 耗时 %dms",
				res.ID, res.Method, res.URL, res.StatusCode, res.StatusText, res.RespSize, res.DurationMs)
			if res.Error != "" {
				fmt.Fprintf(&b, " · error=%s", res.Error)
			}
			if in.IncludeBody {
				raw, _, rerr := a.readFlowBodyBytes(res, "live", "resp", true)
				if rerr != nil {
					fmt.Fprintf(&b, "\n响应预览读取失败: %v", rerr)
				} else if len(raw) == 0 {
					b.WriteString("\n响应预览: （空）")
				} else {
					ct := respMIME(res)
					if isTextual(raw, ct) {
						const previewMax = 4 * 1024
						preview, trunc := trimUTF8BytesPrefix(raw, previewMax)
						fmt.Fprintf(&b, "\n响应预览(%d 字节):\n%s", len(raw), string(preview))
						if trunc {
							fmt.Fprintf(&b, "\n…（已截断，仅前 %d 字节；完整内容请调用 get_flow(flowId=%q)）", len(preview), res.ID)
						}
					} else {
						fmt.Fprintf(&b, "\n响应预览: [二进制响应体, %d 字节, %s]", len(raw), orUnknown(ct))
					}
				}
			}
			return b.String(), nil
		},
	}
}

// aiToolBreakpoints 断点规则的增删改查（含总开关）。
func (a *Server) aiToolBreakpoints() ai.Tool {
	return ai.Tool{
		Name: "breakpoint_rules_crud",
		Description: "读取/新增/修改/删除 qing 的断点规则，或切换断点总开关。action=list|add|update|delete|setEnabled。独立模式（功能已勾选）下必须用 device 指定设备。" +
			"item（兼容别名 rule）最小示例：{\"name\":\"拦截登录\",\"method\":\"POST\",\"urlPattern\":\"*api.example.com/login*\",\"onRequest\":true,\"onResponse\":false}（缺省 enabled=true，未写 onRequest/onResponse 时默认 onRequest=true）。",
		Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"action":  map[string]any{"type": "string", "enum": []string{"list", "add", "update", "delete", "setEnabled"}},
				"device":  map[string]any{"type": "string", "description": "设备（IP / MAC / 别名）；独立模式下必填"},
				"item":    map[string]any{"type": "object", "description": "规则对象（add/update 时提供，兼容别名 rule）"},
				"rule":    map[string]any{"type": "object", "description": "item 的兼容别名"},
				"id":      map[string]any{"type": "string", "description": "规则 id（update/delete 时提供）"},
				"enabled": map[string]any{"type": "boolean", "description": "总开关（setEnabled 时提供）"},
			},
			"required": []string{"action"},
		},
		MutatingFromArgs: crudMutatingFromArgs,
		Scope:            func(json.RawMessage) string { return "breakpoint_rules" },
		Preview: func(args json.RawMessage) string {
			var in struct {
				Action  string `json:"action"`
				ID      string `json:"id"`
				Enabled *bool  `json:"enabled"`
			}
			_ = json.Unmarshal(args, &in)
			payload := extractRulePayload(args, "item", "rule")
			switch in.Action {
			case "list":
				return "读取断点规则（不修改）"
			case "setEnabled":
				if in.Enabled != nil {
					return fmt.Sprintf("断点总开关 -> %v", *in.Enabled)
				}
			}
			return fmt.Sprintf("断点规则 %s id=%s\n%s", in.Action, in.ID, string(payload))
		},
		Run: func(ctx context.Context, args json.RawMessage) (string, error) {
			if txt, handled, err := a.aiCRUD(proxy.AIFeatureBreakpoint, args); handled {
				return txt, err
			}
			var in struct {
				Action  string          `json:"action"`
				Item    json.RawMessage `json:"item"`
				ID      string          `json:"id"`
				Enabled *bool           `json:"enabled"`
			}
			if err := json.Unmarshal(args, &in); err != nil {
				return "", err
			}
			in.Item = extractRulePayload(args, "item", "rule")
			st := a.srv.Breakpoints()
			if st == nil {
				st = &proxy.BreakpointStore{}
			}
			if st.Items == nil {
				st.Items = []*proxy.Breakpoint{}
			}
			switch in.Action {
			case "list":
				data, _ := json.Marshal(st)
				return string(data), nil
			case "setEnabled":
				if in.Enabled == nil {
					return "", fmt.Errorf("setEnabled 需要 enabled")
				}
				st.Enabled = *in.Enabled
				a.srv.SetBreakpoints(st)
				a.broadcastConfigChanged("breakpoint")
				return fmt.Sprintf("断点总开关已设为 %v", *in.Enabled), nil
			case "add":
				var it proxy.Breakpoint
				if len(in.Item) == 0 {
					return "", fmt.Errorf("add 需要 item")
				}
				if err := json.Unmarshal(in.Item, &it); err != nil {
					return "", err
				}
				if !jsonHasKey(in.Item, "enabled") {
					it.Enabled = true
				}
				if err := normalizeAndValidateBreakpoint(&it, in.Item); err != nil {
					return "", err
				}
				if it.ID == "" {
					it.ID = fmt.Sprintf("ai-%d", time.Now().UnixNano())
				}
				next := append(append([]*proxy.Breakpoint{}, st.Items...), &it)
				if err := validateBreakpointFilters(next); err != nil {
					return "", err
				}
				st.Items = next
				a.srv.SetBreakpoints(st)
				a.srv.RecordAIChange(proxy.AIFeatureBreakpoint, it.ID, "add", nil)
				a.broadcastConfigChanged("breakpoint")
				return "已新增断点规则 " + it.ID, nil
			case "update":
				if in.ID == "" {
					return "", fmt.Errorf("update 需要 id")
				}
				if len(in.Item) == 0 {
					return "", fmt.Errorf("update 需要 item")
				}
				next := append([]*proxy.Breakpoint{}, st.Items...)
				idx := -1
				var before any
				for i := range next {
					if next[i].ID == in.ID {
						cp := *next[i]
						before = &cp
						idx = i
						break
					}
				}
				if idx < 0 {
					return "", fmt.Errorf("未找到断点规则 %s", in.ID)
				}
				var it proxy.Breakpoint
				if err := mergeJSON(next[idx], in.Item, &it); err != nil {
					return "", err
				}
				if err := normalizeAndValidateBreakpoint(&it, in.Item); err != nil {
					return "", err
				}
				it.ID = in.ID
				next[idx] = &it
				if err := validateBreakpointFilters(next); err != nil {
					return "", err
				}
				st.Items = next
				a.srv.SetBreakpoints(st)
				a.srv.RecordAIChange(proxy.AIFeatureBreakpoint, in.ID, "update", before)
				a.broadcastConfigChanged("breakpoint")
				return "已更新断点规则 " + in.ID, nil
			case "delete":
				if in.ID == "" {
					return "", fmt.Errorf("delete 需要 id")
				}
				next := make([]*proxy.Breakpoint, 0, len(st.Items))
				found := false
				var before any
				for _, rr := range st.Items {
					if rr.ID == in.ID {
						cp := *rr
						before = &cp
						found = true
						continue
					}
					next = append(next, rr)
				}
				if !found {
					return "", fmt.Errorf("未找到断点规则 %s", in.ID)
				}
				st.Items = next
				a.srv.SetBreakpoints(st)
				a.srv.RecordAIChange(proxy.AIFeatureBreakpoint, in.ID, "delete", before)
				a.broadcastConfigChanged("breakpoint")
				return "已删除断点规则 " + in.ID, nil
			default:
				return "", fmt.Errorf("未知 action: %s", in.Action)
			}
		},
	}
}

// aiToolGateway 网关规则的增删改查（含总开关）。
func (a *Server) aiToolGateway() ai.Tool {
	return ai.Tool{
		Name:        "gateway_rules_crud",
		Description: "读取/新增/修改/删除 qing 的网关规则，或切换网关总开关。action=list|add|update|delete|setEnabled。独立模式（功能已勾选）下必须用 device 指定设备。ruleType 支持 domain|ip|http|ws|app（app 按本机进程名或手机包名匹配，L4/L7 均可用，不支持空值）。item 最小示例：{\"name\":\"屏蔽示例\",\"layer\":\"l7\",\"action\":\"block\",\"ruleType\":\"domain\",\"rules\":[{\"url\":\"*.example.com\"}]}（没写 layer/ruleType/enabled/wildcard 时会自动补默认值；update 只需要传要改的字段，但 rules 例外——传了就整体替换）。",
		Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"action":  map[string]any{"type": "string", "enum": []string{"list", "add", "update", "delete", "setEnabled"}},
				"device":  map[string]any{"type": "string", "description": "设备（IP / MAC / 别名）；独立模式下必填"},
				"item":    map[string]any{"type": "object", "description": "规则对象（add/update 时提供，兼容别名 rule）"},
				"rule":    map[string]any{"type": "object", "description": "item 的兼容别名"},
				"id":      map[string]any{"type": "string", "description": "规则 id（update/delete 时提供）"},
				"enabled": map[string]any{"type": "boolean", "description": "总开关（setEnabled 时提供）"},
			},
			"required": []string{"action"},
		},
		MutatingFromArgs: crudMutatingFromArgs,
		Scope:            func(json.RawMessage) string { return "gateway_rules" },
		Preview: func(args json.RawMessage) string {
			var in struct {
				Action  string `json:"action"`
				ID      string `json:"id"`
				Enabled *bool  `json:"enabled"`
			}
			_ = json.Unmarshal(args, &in)
			payload := extractRulePayload(args, "item", "rule")
			switch in.Action {
			case "list":
				return "读取网关规则（不修改）"
			case "setEnabled":
				if in.Enabled != nil {
					return fmt.Sprintf("网关总开关 -> %v", *in.Enabled)
				}
			}
			return fmt.Sprintf("网关规则 %s id=%s\n%s", in.Action, in.ID, string(payload))
		},
		Run: func(ctx context.Context, args json.RawMessage) (string, error) {
			if txt, handled, err := a.aiCRUD(proxy.AIFeatureGateway, args); handled {
				return txt, err
			}
			var in struct {
				Action  string          `json:"action"`
				Item    json.RawMessage `json:"item"`
				ID      string          `json:"id"`
				Enabled *bool           `json:"enabled"`
			}
			if err := json.Unmarshal(args, &in); err != nil {
				return "", err
			}
			in.Item = extractRulePayload(args, "item", "rule")
			cfg := a.srv.GatewayConfig()
			if cfg == nil {
				cfg = &proxy.GatewayConfig{}
			}
			if cfg.Entries == nil {
				cfg.Entries = []proxy.GatewayEntry{}
			}
			switch in.Action {
			case "list":
				data, _ := json.Marshal(cfg)
				return string(data), nil
			case "setEnabled":
				if in.Enabled == nil {
					return "", fmt.Errorf("setEnabled 需要 enabled")
				}
				cfg.Enabled = *in.Enabled
				a.srv.SetGatewayConfig(cfg)
				a.broadcastConfigChanged("gateway")
				return fmt.Sprintf("网关总开关已设为 %v", *in.Enabled), nil
			case "add":
				var it proxy.GatewayEntry
				if len(in.Item) == 0 {
					return "", fmt.Errorf("add 需要 item")
				}
				if err := json.Unmarshal(in.Item, &it); err != nil {
					return "", err
				}
				normalizeAIGateway(&it, in.Item)
				if !jsonHasKey(in.Item, "enabled") {
					it.Enabled = true
				}
				if err := validateGatewayEntry(&it); err != nil {
					return "", err
				}
				if it.ID == "" {
					it.ID = fmt.Sprintf("ai-%d", time.Now().UnixNano())
				}
				cfg.Entries = append(append([]proxy.GatewayEntry{}, cfg.Entries...), it)
				a.srv.SetGatewayConfig(cfg)
				a.srv.RecordAIChange(proxy.AIFeatureGateway, it.ID, "add", nil)
				a.broadcastConfigChanged("gateway")
				return "已新增网关规则 " + it.ID, nil
			case "update":
				if in.ID == "" {
					return "", fmt.Errorf("update 需要 id")
				}
				if len(in.Item) == 0 {
					return "", fmt.Errorf("update 需要 item")
				}
				next := append([]proxy.GatewayEntry{}, cfg.Entries...)
				idx := -1
				var before any
				for i := range next {
					if next[i].ID == in.ID {
						cp := next[i]
						before = &cp
						idx = i
						break
					}
				}
				if idx < 0 {
					return "", fmt.Errorf("未找到网关规则 %s", in.ID)
				}
				// 合并而不是整条替换：只改 raw 里给的字段，没给的保持原值。
				var it proxy.GatewayEntry
				if err := mergeJSON(next[idx], in.Item, &it); err != nil {
					return "", err
				}
				normalizeAIGateway(&it, in.Item)
				if err := validateGatewayEntry(&it); err != nil {
					return "", err
				}
				it.ID = in.ID
				next[idx] = it
				cfg.Entries = next
				a.srv.SetGatewayConfig(cfg)
				a.srv.RecordAIChange(proxy.AIFeatureGateway, in.ID, "update", before)
				a.broadcastConfigChanged("gateway")
				return "已更新网关规则 " + in.ID, nil
			case "delete":
				if in.ID == "" {
					return "", fmt.Errorf("delete 需要 id")
				}
				next := make([]proxy.GatewayEntry, 0, len(cfg.Entries))
				found := false
				var before any
				for _, rr := range cfg.Entries {
					if rr.ID == in.ID {
						cp := rr
						before = &cp
						found = true
						continue
					}
					next = append(next, rr)
				}
				if !found {
					return "", fmt.Errorf("未找到网关规则 %s", in.ID)
				}
				cfg.Entries = next
				a.srv.SetGatewayConfig(cfg)
				a.srv.RecordAIChange(proxy.AIFeatureGateway, in.ID, "delete", before)
				a.broadcastConfigChanged("gateway")
				return "已删除网关规则 " + in.ID, nil
			default:
				return "", fmt.Errorf("未知 action: %s", in.Action)
			}
		},
	}
}
