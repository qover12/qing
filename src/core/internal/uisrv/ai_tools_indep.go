package uisrv

// MCP 工具里的「AI 独立配置」分支
//
// 设计：原工具的 Run 里**第一行**先问 aiCRUD —— 该功能被勾选（独立模式）就由它处理，
// 返回 handled=true；否则原逻辑照跑（全局生效，但仍记「AI 改动台账」以便还原）。
//
// 为什么这样切：原工具的实现已经稳定，独立模式是「另一种存储后端」而不是新语义，
// 在入口处分流比把每个 action 都改写成双分支安全得多。

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"qing/core/internal/ai"
	"qing/core/internal/proxy"
)

// extractRulePayload 按优先级从 JSON 参数中提取规则对象（兼容 item / rule / profile 别名）。
func extractRulePayload(args json.RawMessage, keys ...string) json.RawMessage {
	if len(args) == 0 {
		return nil
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(args, &m); err != nil {
		return nil
	}
	for _, k := range keys {
		raw, ok := m[k]
		if !ok {
			continue
		}
		trimmed := strings.TrimSpace(string(raw))
		if trimmed != "" && trimmed != "null" {
			return raw
		}
	}
	return nil
}

// aiRuleField 取「item」或「rule」两种键名（兼容别名回退：重写优先 rule，其余优先 item）。
func aiRuleField(feature string, item, rule json.RawMessage) json.RawMessage {
	nonEmpty := func(r json.RawMessage) bool {
		s := strings.TrimSpace(string(r))
		return s != "" && s != "null"
	}
	if feature == proxy.AIFeatureRewrite {
		if nonEmpty(rule) {
			return rule
		}
		if nonEmpty(item) {
			return item
		}
		return nil
	}
	if nonEmpty(item) {
		return item
	}
	if nonEmpty(rule) {
		return rule
	}
	return nil
}

// normalizeAndValidateBreakpoint 补齐断点规则缺省开关并校验必填条件，防止落盘成功却永不生效。
func normalizeAndValidateBreakpoint(r *proxy.Breakpoint, raw json.RawMessage) error {
	if r == nil {
		return fmt.Errorf("断点规则为空")
	}
	r.URLPattern = strings.TrimSpace(r.URLPattern)
	r.Filter = strings.TrimSpace(r.Filter)
	if r.URLPattern == "" && r.Filter == "" {
		return fmt.Errorf("断点规则缺少 urlPattern 或 filter 匹配条件")
	}
	if strings.ContainsAny(r.URLPattern, "*?") && r.WildcardEnabled == nil && !jsonHasKey(raw, "wildcardEnabled") {
		on := true
		r.WildcardEnabled = &on
	}
	if !r.OnRequest && !r.OnResponse {
		if !jsonHasKey(raw, "onRequest") && !jsonHasKey(raw, "onResponse") {
			r.OnRequest = true
		} else {
			return fmt.Errorf("断点规则至少需要开启 onRequest 或 onResponse 之一")
		}
	}
	return nil
}

// validateThrottleProfile 校验限速方案的必填匹配字段。
func validateThrottleProfile(it *proxy.ThrottleProfile) error {
	if it == nil {
		return fmt.Errorf("限速规则为空")
	}
	it.Match = strings.ToLower(strings.TrimSpace(it.Match))
	if it.Match == "" {
		it.Match = "host"
	}
	switch it.Match {
	case "host":
		if strings.TrimSpace(it.Host) == "" {
			return fmt.Errorf("限速规则（match=host）缺少 host 域名匹配串")
		}
	case "path":
		if strings.TrimSpace(it.Path) == "" {
			return fmt.Errorf("限速规则（match=path）缺少 path 路径匹配串")
		}
	case "url":
		if strings.TrimSpace(it.Host) == "" && strings.TrimSpace(it.Path) == "" {
			return fmt.Errorf("限速规则（match=url）缺少 host 或 path 匹配串")
		}
	default:
		return fmt.Errorf("限速规则 match 无效：%q（可选 host|path|url）", it.Match)
	}
	return nil
}

// normalizeAndValidateExtRule 补齐镜像/脚本规则默认值并校验必填字段，支持脚本 file 别名映射到 script。
func normalizeAndValidateExtRule(kind string, r *proxy.ExtRule, raw json.RawMessage) error {
	if r == nil {
		return fmt.Errorf("扩展规则为空")
	}
	r.URL = strings.TrimSpace(r.URL)
	r.Filter = strings.TrimSpace(r.Filter)
	if r.URL == "" && r.Filter == "" {
		return fmt.Errorf("%s规则缺少 url 或 filter 匹配条件", map[string]string{proxy.ExtKindMirror: "镜像", proxy.ExtKindScript: "脚本"}[kind])
	}
	if kind == proxy.ExtKindMirror {
		r.Target = strings.TrimSpace(r.Target)
		if r.Target == "" {
			return fmt.Errorf("镜像规则缺少目标地址 target（如 http://127.0.0.1:8080）")
		}
		return nil
	}
	if kind == proxy.ExtKindScript {
		if strings.TrimSpace(r.Script) == "" && len(raw) > 0 {
			var alias struct {
				File string `json:"file"`
			}
			if json.Unmarshal(raw, &alias) == nil && strings.TrimSpace(alias.File) != "" {
				r.Script = strings.TrimSpace(alias.File)
			}
		}
		r.Script = strings.TrimSpace(r.Script)
		if r.Script == "" {
			return fmt.Errorf("脚本规则缺少脚本文件路径 script（或 file）")
		}
		r.Phase = strings.TrimSpace(r.Phase)
		if r.Phase == "" {
			r.Phase = "both"
		}
		r.Runtime = strings.ToLower(strings.TrimSpace(r.Runtime))
		switch r.Runtime {
		case "", "auto", "python", "python3", "py":
		default:
			return fmt.Errorf("脚本规则运行方式无效：%q（仅支持 auto / python / python3 / py）", r.Runtime)
		}
		if r.Runtime == "" {
			r.Runtime = "auto"
		}
	}
	return nil
}

// aiCRUD 处理独立模式下的增删改查。handled=false 表示「该功能没勾选，走原逻辑」。
func (a *Server) aiCRUD(feature string, args json.RawMessage) (string, bool, error) {
	if !a.srv.AIFeatureOn(feature) {
		return "", false, nil
	}
	var in struct {
		Action  string          `json:"action"`
		Device  string          `json:"device"`
		ID      string          `json:"id"`
		Enabled *bool           `json:"enabled"`
		Item    json.RawMessage `json:"item"`
		Rule    json.RawMessage `json:"rule"`
	}
	if err := json.Unmarshal(args, &in); err != nil {
		return "参数解析失败：" + err.Error(), true, nil
	}
	raw := aiRuleField(feature, in.Item, in.Rule)

	switch in.Action {
	case "list":
		rows := a.aiRulesView(feature)
		data, _ := json.Marshal(rows)
		return string(data) + "\n（以上是 AI 独立配置：只对 AI 来源的请求生效）", true, nil
	case "setEnabled":
		// 独立模式下不允许 AI 动用户的总开关（用户定板：总开关永远最高、只由用户改）。
		return "", true, fmt.Errorf("独立模式下不能改总开关；请让用户在界面里改，或先取消该功能的勾选")
	case "add":
		devID, err := a.requireDeviceRef(in.Device)
		if err != nil {
			return "", true, err
		}
		id, err := a.aiAddRule(feature, devID, raw)
		if err != nil {
			return "", true, err
		}
		a.broadcastConfigChanged(feature)
		return "已新增 AI 独立规则 " + id + "（设备 " + a.deviceLabel(devID) + "）", true, nil
	case "update":
		if in.ID == "" {
			return "", true, fmt.Errorf("update 需要 id")
		}
		devID := ""
		if strings.TrimSpace(in.Device) != "" {
			d, err := a.requireDeviceRef(in.Device)
			if err != nil {
				return "", true, err
			}
			devID = d
		} else {
			devID, _ = a.srv.AIFindRule(feature, in.ID)
		}
		if err := a.aiUpdateRule(feature, in.ID, devID, raw); err != nil {
			return "", true, err
		}
		a.broadcastConfigChanged(feature)
		return "已更新 AI 独立规则 " + in.ID, true, nil
	case "delete":
		if in.ID == "" {
			return "", true, fmt.Errorf("delete 需要 id")
		}
		if !a.srv.DeleteAIRule(feature, in.ID) {
			return "", true, fmt.Errorf("未找到 AI 独立规则 %s", in.ID)
		}
		a.broadcastConfigChanged(feature)
		return "已删除 AI 独立规则 " + in.ID, true, nil
	case "setActive":
		return "", true, fmt.Errorf("独立模式下限速规则按设备独立生效，不支持全局 setActive 切换；如需调整请使用 add / update / delete")
	default:
		return "", true, fmt.Errorf("未知 action: %s", in.Action)
	}
}

func (a *Server) requireDeviceRef(ref string) (string, error) {
	ref = strings.TrimSpace(ref)
	if ref == "" {
		return "", fmt.Errorf("独立模式下必须用 device 指定设备（IP / MAC / 别名）；可用 list_devices 查看当前设备")
	}
	id := a.srv.ResolveDeviceRef(ref)
	if id == "" {
		return "", fmt.Errorf("没找到设备 %q；可用 list_devices 查看当前识别到的设备", ref)
	}
	return id, nil
}

// jsonHasKey 判断原始 JSON 里有没有显式给某个键（区分「没写」与「写了 false」）。
func jsonHasKey(raw json.RawMessage, key string) bool {
	var m map[string]json.RawMessage
	if json.Unmarshal(raw, &m) != nil {
		return false
	}
	_, ok := m[key]
	return ok
}

// mergeJSON 把 patch 覆盖到 base 上（浅合并，逐键覆盖），结果写进 out。
// 用途：AI 只改 name 时不能把 enabled/layer/rules 等没给的字段整条清零。
func mergeJSON(base any, patch json.RawMessage, out any) error {
	b, err := json.Marshal(base)
	if err != nil {
		return err
	}
	var bm map[string]json.RawMessage
	if err := json.Unmarshal(b, &bm); err != nil {
		return err
	}
	var pm map[string]json.RawMessage
	if err := json.Unmarshal(patch, &pm); err != nil {
		return err
	}
	for k, v := range pm {
		bm[k] = v
	}
	merged, err := json.Marshal(bm)
	if err != nil {
		return err
	}
	return json.Unmarshal(merged, out)
}

// validateGatewayEntry 校验网关条目的「执行动作」。
// 动作漏写/拼错时网关会「命中但什么都不做」—— 表现为新增成功却永不生效，必须直接报错。
func validateGatewayEntry(r *proxy.GatewayEntry) error {
	if r == nil {
		return fmt.Errorf("网关条目为空")
	}
	switch r.Action {
	case proxy.GWAllow, proxy.GWBypass, proxy.GWBlock, proxy.GWBlockIn, proxy.GWSuspend, proxy.GWSuspendIn:
	default:
		return fmt.Errorf("网关条目 action 无效：%q（可选 allow|bypass|block|blockIn|suspend|suspendIn）", r.Action)
	}
	switch r.RuleType {
	case "", proxy.GWRuleDomain, proxy.GWRuleIP, proxy.GWRuleHTTP, proxy.GWRuleWS, proxy.GWRuleApp:
	default:
		return fmt.Errorf("网关条目 ruleType 无效：%q（可选 domain|ip|http|ws|app）", r.RuleType) // i18n-ignore: ai internal tool error
	}
	if r.RuleType == proxy.GWRuleApp {
		hasNonEmpty := false
		for _, rule := range r.Rules {
			if strings.TrimSpace(rule.URL) != "" {
				hasNonEmpty = true
				break
			}
		}
		if !hasNonEmpty {
			return fmt.Errorf("应用程序网关规则至少需要一个非空的进程名或包名") // i18n-ignore: ai internal tool error
		}
	}
	return nil
}

// normalizeAIGateway 给 AI 写的网关条目补默认值（条目级 + 规则级）。
//
// 为什么必须补：网关匹配要求 `Entry.Enabled`/`Entry.Layer=="l7"`/`Entry.RuleType` 非空，
// 单条 `GatewayRule.Enabled` 也要求为 true；AI 省略任何一个都会「新增成功但永不生效」。
// raw 用来区分「没写」与「显式写了 false」。
func normalizeAIGateway(r *proxy.GatewayEntry, raw json.RawMessage) {
	if r == nil {
		return
	}
	var m map[string]json.RawMessage
	_ = json.Unmarshal(raw, &m)
	r.Action = strings.TrimSpace(r.Action)
	r.Layer = strings.ToLower(strings.TrimSpace(r.Layer))
	if r.Layer == "" {
		r.Layer = proxy.GWLayerL7
	}
	r.RuleType = strings.ToLower(strings.TrimSpace(r.RuleType))
	if r.RuleType == "" {
		r.RuleType = proxy.GWRuleDomain
	}
	// 逐条规则：没写 enabled ⇒ 启用；URL 里有 * / ? 且没写 wildcard ⇒ 开通配。
	// 只在本次确实带了 rules 时才补 —— 部分更新（如只改 name）不能把旧规则重置。
	if b, ok := m["rules"]; ok {
		var rm []map[string]json.RawMessage
		_ = json.Unmarshal(b, &rm)
		for i := range r.Rules {
			var em map[string]json.RawMessage
			if i < len(rm) {
				em = rm[i]
			}
			if _, ok := em["enabled"]; !ok {
				r.Rules[i].Enabled = true
			}
			if _, ok := em["wildcard"]; !ok && strings.ContainsAny(r.Rules[i].URL, "*?") {
				r.Rules[i].Wildcard = true
			}
		}
	}
}

func (a *Server) deviceLabel(id string) string {
	if d := a.srv.DeviceByID(id); d != nil {
		if d.Name != "" {
			return d.Name + "（" + d.IP + "）"
		}
		if d.IP != "" {
			return d.IP
		}
	}
	return id
}

func (a *Server) aiAddRule(feature, devID string, raw json.RawMessage) (string, error) {
	if len(raw) == 0 {
		return "", fmt.Errorf("add 需要规则对象")
	}
	switch feature {
	case proxy.AIFeatureRewrite:
		var r proxy.Rule
		if err := json.Unmarshal(raw, &r); err != nil {
			return "", err
		}
		if !jsonHasKey(raw, "enabled") {
			r.Enabled = true
		}
		normalizeAIRewriteRule(&r, raw)
		return a.srv.AddAIRule(feature, devID, &r), nil
	case proxy.AIFeatureGateway:
		var r proxy.GatewayEntry
		if err := json.Unmarshal(raw, &r); err != nil {
			return "", err
		}
		normalizeAIGateway(&r, raw)
		// AI 不写 enabled 时默认启用（网关匹配要求 Enabled；漏写会「新增成功但永不生效」）
		if !jsonHasKey(raw, "enabled") {
			r.Enabled = true
		}
		if err := validateGatewayEntry(&r); err != nil {
			return "", err
		}
		return a.srv.AddAIRule(feature, devID, &r), nil
	case proxy.AIFeatureBreakpoint:
		var r proxy.Breakpoint
		if err := json.Unmarshal(raw, &r); err != nil {
			return "", err
		}
		if !jsonHasKey(raw, "enabled") {
			r.Enabled = true
		}
		if err := normalizeAndValidateBreakpoint(&r, raw); err != nil {
			return "", err
		}
		return a.srv.AddAIRule(feature, devID, &r), nil
	case proxy.AIFeatureThrottle:
		var r proxy.ThrottleProfile
		if err := json.Unmarshal(raw, &r); err != nil {
			return "", err
		}
		if err := validateThrottleProfile(&r); err != nil {
			return "", err
		}
		return a.srv.AddAIRule(feature, devID, &r), nil
	case proxy.AIFeatureMirror, proxy.AIFeatureScript:
		var r proxy.ExtRule
		if err := json.Unmarshal(raw, &r); err != nil {
			return "", err
		}
		if !jsonHasKey(raw, "enabled") {
			r.Enabled = true
		}
		if feature == proxy.AIFeatureScript {
			r.Kind = proxy.ExtKindScript
		} else {
			r.Kind = proxy.ExtKindMirror
		}
		if err := normalizeAndValidateExtRule(r.Kind, &r, raw); err != nil {
			return "", err
		}
		return a.srv.AddAIRule(feature, devID, &r), nil
	}
	return "", fmt.Errorf("未知功能 %s", feature)
}

func (a *Server) aiUpdateRule(feature, id, devID string, raw json.RawMessage) error {
	if raw == nil {
		return fmt.Errorf("update 需要规则对象")
	}
	old, ok := a.srv.AIGetRule(feature, id)
	if !ok {
		return fmt.Errorf("未找到 AI 独立规则 %s", id)
	}
	// 先合并解析、后删除：格式错误时原规则必须原样保留；且只改 raw 里给了的字段，
	// 不能把没给的 enabled/layer/rules 整条清零（部分更新）。
	var apply func()
	switch feature {
	case proxy.AIFeatureRewrite:
		var r proxy.Rule
		if err := mergeJSON(old, raw, &r); err != nil {
			return err
		}
		r.ID = id
		normalizeAIRewriteRule(&r, raw)
		apply = func() { a.srv.AddAIRule(feature, devID, &r) }
	case proxy.AIFeatureGateway:
		var r proxy.GatewayEntry
		if err := mergeJSON(old, raw, &r); err != nil {
			return err
		}
		r.ID = id
		normalizeAIGateway(&r, raw)
		if err := validateGatewayEntry(&r); err != nil {
			return err
		}
		apply = func() { a.srv.AddAIRule(feature, devID, &r) }
	case proxy.AIFeatureBreakpoint:
		var r proxy.Breakpoint
		if err := mergeJSON(old, raw, &r); err != nil {
			return err
		}
		if err := normalizeAndValidateBreakpoint(&r, raw); err != nil {
			return err
		}
		r.ID = id
		apply = func() { a.srv.AddAIRule(feature, devID, &r) }
	case proxy.AIFeatureThrottle:
		var r proxy.ThrottleProfile
		if err := mergeJSON(old, raw, &r); err != nil {
			return err
		}
		if err := validateThrottleProfile(&r); err != nil {
			return err
		}
		r.ID = id
		apply = func() { a.srv.AddAIRule(feature, devID, &r) }
	case proxy.AIFeatureMirror, proxy.AIFeatureScript:
		var r proxy.ExtRule
		if err := mergeJSON(old, raw, &r); err != nil {
			return err
		}
		r.ID = id
		if feature == proxy.AIFeatureScript {
			r.Kind = proxy.ExtKindScript
		} else {
			r.Kind = proxy.ExtKindMirror
		}
		if err := normalizeAndValidateExtRule(r.Kind, &r, raw); err != nil {
			return err
		}
		apply = func() { a.srv.AddAIRule(feature, devID, &r) }
	default:
		return fmt.Errorf("未知功能 %s", feature)
	}
	a.srv.DeleteAIRule(feature, id)
	apply()
	return nil
}

// ---- 新增的三个配置型工具（限速 / 镜像 / 脚本）----

func cloneThrottleConfig(cfg *proxy.ThrottleConfig) *proxy.ThrottleConfig {
	if cfg == nil {
		return &proxy.ThrottleConfig{Index: -1}
	}
	out := *cfg
	out.Profiles = append([]proxy.ThrottleProfile{}, cfg.Profiles...)
	if len(cfg.DeviceIDs) > 0 {
		out.DeviceIDs = append([]string{}, cfg.DeviceIDs...)
	}
	return &out
}

func (a *Server) aiToolThrottle() ai.Tool {
	return ai.Tool{
		Name: "throttle_rules_crud",
		Description: "读取/新增/修改/删除 qing 的网速限制规则，或切换总开关/当前生效方案。action=list|add|update|delete|setEnabled|setActive。" +
			"独立模式（功能已勾选）下必须传 device。item（兼容别名 rule）最小示例：" +
			"{\"name\":\"弱网3G\",\"host\":\"*.example.com\",\"mode\":\"3g\"}（mode 可选 2g|3g|4g|custom|delay|mindur；match=path 时填 path）。",
		Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"action":  map[string]any{"type": "string", "enum": []string{"list", "add", "update", "delete", "setEnabled", "setActive"}},
				"device":  map[string]any{"type": "string", "description": "设备（IP / MAC / 别名）；独立模式下必填"},
				"item":    map[string]any{"type": "object", "description": "规则对象（add/update 时提供，兼容别名 rule）"},
				"rule":    map[string]any{"type": "object", "description": "item 的兼容别名"},
				"id":      map[string]any{"type": "string", "description": "规则 id（update/delete/setActive 时提供）"},
				"index":   map[string]any{"type": "integer", "description": "规则索引（setActive 可选替代 id）"},
				"enabled": map[string]any{"type": "boolean", "description": "总开关（setEnabled 时提供）"},
			},
			"required": []string{"action"},
		},
		MutatingFromArgs: crudMutatingFromArgs,
		Scope:            func(json.RawMessage) string { return "throttle_rules" },
		Preview: func(args json.RawMessage) string {
			var in struct {
				Action  string `json:"action"`
				ID      string `json:"id"`
				Index   *int   `json:"index"`
				Enabled *bool  `json:"enabled"`
			}
			_ = json.Unmarshal(args, &in)
			payload := extractRulePayload(args, "item", "rule")
			switch in.Action {
			case "list":
				return "读取限速规则（不修改）"
			case "setEnabled":
				if in.Enabled != nil {
					return fmt.Sprintf("限速总开关 -> %v", *in.Enabled)
				}
			case "setActive":
				if in.ID != "" {
					return fmt.Sprintf("切换当前限速方案 id=%s", in.ID)
				}
				if in.Index != nil {
					return fmt.Sprintf("切换当前限速方案 index=%d", *in.Index)
				}
			}
			var meta struct {
				Name string `json:"name"`
				Host string `json:"host"`
				Path string `json:"path"`
				Mode string `json:"mode"`
			}
			_ = json.Unmarshal(payload, &meta)
			if meta.Name != "" || meta.Host != "" || meta.Path != "" {
				return fmt.Sprintf("限速规则 %s id=%s name=%s host=%s path=%s mode=%s",
					in.Action, in.ID, meta.Name, meta.Host, meta.Path, meta.Mode)
			}
			return fmt.Sprintf("限速规则 %s id=%s\n%s", in.Action, in.ID, string(payload))
		},
		Run: func(ctx context.Context, args json.RawMessage) (string, error) {
			if txt, handled, err := a.aiCRUD(proxy.AIFeatureThrottle, args); handled {
				return txt, err
			}
			var in struct {
				Action  string          `json:"action"`
				Item    json.RawMessage `json:"item"`
				ID      string          `json:"id"`
				Index   *int            `json:"index"`
				Enabled *bool           `json:"enabled"`
			}
			if err := json.Unmarshal(args, &in); err != nil {
				return "", err
			}
			in.Item = extractRulePayload(args, "item", "rule")
			cfg := a.srv.ThrottleConfig()
			if cfg == nil {
				cfg = &proxy.ThrottleConfig{Index: -1}
			}
			switch in.Action {
			case "list":
				data, _ := json.Marshal(cfg)
				return string(data), nil
			case "setEnabled":
				if in.Enabled == nil {
					return "", fmt.Errorf("setEnabled 需要 enabled")
				}
				// 拷贝后再写：cfg 是内核里的共享快照（atomic.Value），原地改字段
				// 会让并发读看到半新半旧的状态；必须保留 DeviceScope / DeviceIDs。
				nextCfg := cloneThrottleConfig(cfg)
				nextCfg.Enabled = *in.Enabled
				a.srv.SetThrottleConfig(nextCfg)
				a.broadcastConfigChanged("throttle")
				return fmt.Sprintf("限速总开关已设为 %v", *in.Enabled), nil
			case "setActive":
				target := -1
				if id := strings.TrimSpace(in.ID); id != "" {
					for i, p := range cfg.Profiles {
						if p.ID == id {
							target = i
							break
						}
					}
					if target < 0 {
						for i, p := range cfg.Profiles {
							if p.Name == id {
								target = i
								break
							}
						}
					}
					if target < 0 {
						return "", fmt.Errorf("未找到限速方案 %s", id)
					}
				} else if in.Index != nil {
					if *in.Index < 0 || *in.Index >= len(cfg.Profiles) {
						return "", fmt.Errorf("限速方案索引越界：%d（共 %d 条）", *in.Index, len(cfg.Profiles))
					}
					target = *in.Index
				} else {
					return "", fmt.Errorf("setActive 需要 id 或 index")
				}
				nextCfg := cloneThrottleConfig(cfg)
				nextCfg.Index = target
				a.srv.SetThrottleConfig(nextCfg)
				a.broadcastConfigChanged("throttle")
				msg := fmt.Sprintf("已切换当前限速方案为 #%d（%s）", target, cfg.Profiles[target].Name)
				if !cfg.Enabled {
					msg += "（注意：限速总开关当前是关闭的，开启后才生效）"
				}
				return msg, nil
			case "add":
				var it proxy.ThrottleProfile
				if len(in.Item) == 0 {
					return "", fmt.Errorf("add 需要 item")
				}
				if err := json.Unmarshal(in.Item, &it); err != nil {
					return "", err
				}
				if err := validateThrottleProfile(&it); err != nil {
					return "", err
				}
				if it.ID == "" {
					it.ID = fmt.Sprintf("ai-%d", time.Now().UnixNano())
				}
				// 单选语义：新增即设为当前。否则 AI 回报「已新增」但规则永远不生效
				// —— 列表同一时刻只有一条生效。
				nextCfg := cloneThrottleConfig(cfg)
				nextCfg.Profiles = append(nextCfg.Profiles, it)
				nextCfg.Index = len(nextCfg.Profiles) - 1
				a.srv.SetThrottleConfig(nextCfg)
				a.srv.RecordAIChange(proxy.AIFeatureThrottle, it.ID, "add", nil)
				a.broadcastConfigChanged("throttle")
				if !cfg.Enabled {
					return "已新增限速规则 " + it.ID + " 并设为当前（注意：限速总开关当前是关闭的，开启后才生效）", nil
				}
				return "已新增限速规则 " + it.ID + " 并设为当前", nil
			case "update":
				if in.ID == "" {
					return "", fmt.Errorf("update 需要 id")
				}
				if len(in.Item) == 0 {
					return "", fmt.Errorf("update 需要 item")
				}
				next := append([]proxy.ThrottleProfile{}, cfg.Profiles...)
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
					return "", fmt.Errorf("未找到限速规则 %s", in.ID)
				}
				var it proxy.ThrottleProfile
				if err := mergeJSON(next[idx], in.Item, &it); err != nil {
					return "", err
				}
				if err := validateThrottleProfile(&it); err != nil {
					return "", err
				}
				it.ID = in.ID
				nextCfg := cloneThrottleConfig(cfg)
				nextCfg.Profiles[idx] = it
				a.srv.SetThrottleConfig(nextCfg)
				a.srv.RecordAIChange(proxy.AIFeatureThrottle, in.ID, "update", before)
				a.broadcastConfigChanged("throttle")
				return "已更新限速规则 " + in.ID, nil
			case "delete":
				if in.ID == "" {
					return "", fmt.Errorf("delete 需要 id")
				}
				next := make([]proxy.ThrottleProfile, 0, len(cfg.Profiles))
				idx := cfg.Index
				enabled := cfg.Enabled
				found := false
				var before any
				for i, p := range cfg.Profiles {
					if p.ID == in.ID {
						cp := p
						before = &cp
						found = true
						if i < idx {
							idx--
						} else if i == idx {
							// 删掉正在生效的那条 ⇒ 与前端一致：同时关总开关，
							// 否则落成「已启用 / 当前：无」的假启用。
							idx = -1
							enabled = false
						}
						continue
					}
					next = append(next, p)
				}
				if !found {
					return "", fmt.Errorf("未找到限速规则 %s", in.ID)
				}
				nextCfg := cloneThrottleConfig(cfg)
				nextCfg.Enabled = enabled
				nextCfg.Index = idx
				nextCfg.Profiles = next
				a.srv.SetThrottleConfig(nextCfg)
				a.srv.RecordAIChange(proxy.AIFeatureThrottle, in.ID, "delete", before)
				a.broadcastConfigChanged("throttle")
				return "已删除限速规则 " + in.ID, nil
			default:
				return "", fmt.Errorf("未知 action: %s", in.Action)
			}
		},
	}
}

func (a *Server) aiToolExtRule(feature string) ai.Tool {
	name := "mirror_rules_crud"
	labelCN := "镜像"
	desc := "读取/新增/修改/删除 qing 的镜像规则，或切换镜像总开关。action=list|add|update|delete|setEnabled。独立模式（功能已勾选）下必须传 device。" +
		"item（兼容别名 rule）最小示例：{\"name\":\"转发测试服\",\"url\":\"https://api.example.com/*\",\"target\":\"http://127.0.0.1:8080\"}。"
	if feature == proxy.AIFeatureScript {
		name = "script_rules_crud"
		labelCN = "脚本"
		desc = "读取/新增/修改/删除 qing 的 Python 脚本规则，或切换脚本总开关。action=list|add|update|delete|setEnabled。独立模式（功能已勾选）下必须传 device。" +
			"item（兼容别名 rule）最小示例：{\"name\":\"签名脚本\",\"url\":\"https://api.example.com/*\",\"script\":\"scripts/sign.py\",\"runtime\":\"python\",\"phase\":\"request\"}（runtime 仅支持 auto|python|python3|py）。" +
			"脚本采用纯 mitmproxy Python 语法：from mitmproxy import http, ctx；定义 def request(flow): / def response(flow): 或 addons = [...]；可用 http.Response.make(...)、flow.kill()、flow.metadata。" +
			"配合 script_file（读写受管 scripts/*.py）与 script_dryrun（无网络干跑验证）先写后测再挂规则。"
	}
	return ai.Tool{
		Name:        name,
		Description: desc,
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
		Scope:            func(json.RawMessage) string { return feature + "_rules" },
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
				return fmt.Sprintf("读取%s规则（不修改）", labelCN)
			case "setEnabled":
				if in.Enabled != nil {
					return fmt.Sprintf("%s总开关 -> %v", labelCN, *in.Enabled)
				}
			}
			var meta struct {
				Name   string `json:"name"`
				URL    string `json:"url"`
				Filter string `json:"filter"`
				Target string `json:"target"`
				Script string `json:"script"`
				File   string `json:"file"`
			}
			_ = json.Unmarshal(payload, &meta)
			matchStr := meta.URL
			if matchStr == "" {
				matchStr = meta.Filter
			}
			if feature == proxy.AIFeatureScript {
				sc := meta.Script
				if sc == "" {
					sc = meta.File
				}
				if meta.Name != "" || matchStr != "" || sc != "" {
					return fmt.Sprintf("脚本规则 %s id=%s name=%s match=%s script=%s", in.Action, in.ID, meta.Name, matchStr, sc)
				}
			} else if meta.Name != "" || matchStr != "" || meta.Target != "" {
				return fmt.Sprintf("镜像规则 %s id=%s name=%s match=%s target=%s", in.Action, in.ID, meta.Name, matchStr, meta.Target)
			}
			return fmt.Sprintf("%s规则 %s id=%s\n%s", labelCN, in.Action, in.ID, string(payload))
		},
		Run: func(ctx context.Context, args json.RawMessage) (string, error) {
			if txt, handled, err := a.aiCRUD(feature, args); handled {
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
			kind := proxy.ExtKindMirror
			if feature == proxy.AIFeatureScript {
				kind = proxy.ExtKindScript
			}
			extCfg := a.srv.ExtConfig()
			if extCfg == nil {
				extCfg = &proxy.ExtConfig{}
			}
			setSwitch := func(on bool) {
				if kind == proxy.ExtKindScript {
					extCfg.ScriptEnabled = on
				} else {
					extCfg.MirrorEnabled = on
				}
				a.srv.SetExtConfig(extCfg)
			}
			switch in.Action {
			case "list":
				list := []*proxy.ExtRule{}
				for _, r := range a.srv.ExtRules() {
					if r != nil && r.Kind == kind {
						list = append(list, r)
					}
				}
				data, _ := json.Marshal(list)
				return string(data), nil
			case "setEnabled":
				if in.Enabled == nil {
					return "", fmt.Errorf("setEnabled 需要 enabled")
				}
				setSwitch(*in.Enabled)
				a.broadcastConfigChanged(feature)
				return fmt.Sprintf("%s总开关已设为 %v", feature, *in.Enabled), nil
			case "add":
				var it proxy.ExtRule
				if len(in.Item) == 0 {
					return "", fmt.Errorf("add 需要 item")
				}
				if err := json.Unmarshal(in.Item, &it); err != nil {
					return "", err
				}
				if !jsonHasKey(in.Item, "enabled") {
					it.Enabled = true
				}
				it.Kind = kind
				if err := normalizeAndValidateExtRule(kind, &it, in.Item); err != nil {
					return "", err
				}
				if it.ID == "" {
					it.ID = fmt.Sprintf("ai-%d", time.Now().UnixNano())
				}
				next := append(append([]*proxy.ExtRule{}, a.srv.ExtRules()...), &it)
				a.srv.SetExtRules(next)
				a.srv.RecordAIChange(feature, it.ID, "add", nil)
				a.broadcastConfigChanged(feature)
				return fmt.Sprintf("已新增 %s 规则 %s", feature, it.ID), nil
			case "update":
				if in.ID == "" {
					return "", fmt.Errorf("update 需要 id")
				}
				if len(in.Item) == 0 {
					return "", fmt.Errorf("update 需要 item")
				}
				next := append([]*proxy.ExtRule{}, a.srv.ExtRules()...)
				idx := -1
				var before any
				for i := range next {
					if next[i] != nil && next[i].ID == in.ID {
						cp := *next[i]
						before = &cp
						idx = i
						break
					}
				}
				if idx < 0 {
					return "", fmt.Errorf("未找到 %s 规则 %s", feature, in.ID)
				}
				var it proxy.ExtRule
				if err := mergeJSON(next[idx], in.Item, &it); err != nil {
					return "", err
				}
				it.ID = in.ID
				it.Kind = kind
				if err := normalizeAndValidateExtRule(kind, &it, in.Item); err != nil {
					return "", err
				}
				next[idx] = &it
				a.srv.SetExtRules(next)
				a.srv.RecordAIChange(feature, in.ID, "update", before)
				a.broadcastConfigChanged(feature)
				return fmt.Sprintf("已更新 %s 规则 %s", feature, in.ID), nil
			case "delete":
				if in.ID == "" {
					return "", fmt.Errorf("delete 需要 id")
				}
				next := make([]*proxy.ExtRule, 0, len(a.srv.ExtRules()))
				found := false
				var before any
				for _, r := range a.srv.ExtRules() {
					if r != nil && r.ID == in.ID {
						cp := *r
						before = &cp
						found = true
						continue
					}
					next = append(next, r)
				}
				if !found {
					return "", fmt.Errorf("未找到 %s 规则 %s", feature, in.ID)
				}
				a.srv.SetExtRules(next)
				a.srv.RecordAIChange(feature, in.ID, "delete", before)
				a.broadcastConfigChanged(feature)
				return fmt.Sprintf("已删除 %s 规则 %s", feature, in.ID), nil
			default:
				return "", fmt.Errorf("未知 action: %s", in.Action)
			}
		},
	}
}

// ---- 设备与调试会话工具 ----

func (a *Server) aiToolListDevices() ai.Tool {
	return ai.Tool{
		Name:        "list_devices",
		Description: "列出 qing 当前识别到的客户端设备（IP / MAC / 厂商 / 别名 / 被 AI 规则绑定条数）。AI 独立模式下用 device 参数指定的就是这些设备。",
		Parameters:  map[string]any{"type": "object", "properties": map[string]any{}},
		Run: func(ctx context.Context, args json.RawMessage) (string, error) {
			snap := a.aiIndependentSnapshot()
			data, _ := json.Marshal(snap.Devices)
			return string(data), nil
		},
	}
}

func (a *Server) aiToolBeginSession() ai.Tool {
	return ai.Tool{
		Name:        "begin_debug_session",
		Description: "声明「从现在起 AI 在操控这台设备」。在 AI 无法把手机代理改到 AI 调试端口时，用它在时间窗内把该设备的流量标成「AI 操控」。",
		Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"device": map[string]any{"type": "string", "description": "设备（IP / MAC / 别名）"},
				"note":   map[string]any{"type": "string", "description": "备注（可选）"},
				"ttlSec": map[string]any{"type": "integer", "description": "有效期秒数，默认 1800，上限 43200"},
			},
			"required": []string{"device"},
		},
		Mutating: true,
		Scope:    func(json.RawMessage) string { return "ai_session" },
		Run: func(ctx context.Context, args json.RawMessage) (string, error) {
			var in struct {
				Device string `json:"device"`
				Note   string `json:"note"`
				TTLSec int    `json:"ttlSec"`
			}
			if err := json.Unmarshal(args, &in); err != nil {
				return "", err
			}
			sess, err := a.srv.BeginAISession(in.Device, in.Note, in.TTLSec)
			if err != nil {
				return "", err
			}
			data, _ := json.Marshal(sess)
			return string(data), nil
		},
	}
}

func (a *Server) aiToolEndSession() ai.Tool {
	return ai.Tool{
		Name:        "end_debug_session",
		Description: "结束一个 AI 调试会话（停止把该设备的流量标成「AI 操控」）。",
		Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"id": map[string]any{"type": "string", "description": "begin_debug_session 返回的会话 id"},
			},
			"required": []string{"id"},
		},
		Mutating: true,
		Scope:    func(json.RawMessage) string { return "ai_session" },
		Run: func(ctx context.Context, args json.RawMessage) (string, error) {
			var in struct {
				ID string `json:"id"`
			}
			if err := json.Unmarshal(args, &in); err != nil {
				return "", err
			}
			if !a.srv.EndAISession(in.ID) {
				return "", fmt.Errorf("会话不存在：%s", in.ID)
			}
			return "已结束调试会话 " + in.ID, nil
		},
	}
}
