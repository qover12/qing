package uisrv

// Built-in AI assistant tools for managing managed Python script files and dry-running scripts.
//
// Security boundary:
//   - script_file is strictly scoped to flat *.py files inside the managed scripts/ directory.
//   - script_dryrun only executes inline code or a managed scripts/*.py file (no arbitrary paths).
//   - Neither tool is added to mcpExposedToolNames (MCP stays read-only for files).

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"qing/core/internal/ai"
	"qing/core/internal/proxy"
)

func managedPyFileName(raw string) string {
	name := scriptFileName(raw)
	if name == "" || strings.ToLower(filepath.Ext(name)) != ".py" {
		return ""
	}
	return name
}

func scriptFileMutatingFromArgs(args json.RawMessage) bool {
	var in struct {
		Action string `json:"action"`
	}
	_ = json.Unmarshal(args, &in)
	return in.Action == "write" || in.Action == "delete"
}

func (a *Server) aiToolScriptFile() ai.Tool {
	return ai.Tool{
		Name: "script_file",
		Description: "管理 qing 受管 scripts/ 目录下的 Python 脚本文件（*.py）。" +
			"action=list|read|write|delete。严格限制为单层 .py 文件名，禁止子目录、.. 或外部绝对路径；" +
			"delete 会跳过仍被已保存脚本规则引用的文件。配合 script_dryrun 与 script_rules_crud 可完成「写脚本 → 干跑验证 → 挂规则」闭环。",
		Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"action":  map[string]any{"type": "string", "enum": []string{"list", "read", "write", "delete"}},
				"name":    map[string]any{"type": "string", "description": "受管脚本文件名（单层 *.py，如 sign.py；read/write/delete 必填）"},
				"content": map[string]any{"type": "string", "description": "Python 脚本源码（write 时提供）"},
			},
			"required": []string{"action"},
		},
		MutatingFromArgs: scriptFileMutatingFromArgs,
		Scope:            func(json.RawMessage) string { return "script_file" },
		Preview: func(args json.RawMessage) string {
			var in struct {
				Action  string `json:"action"`
				Name    string `json:"name"`
				Content string `json:"content"`
			}
			_ = json.Unmarshal(args, &in)
			switch in.Action {
			case "list":
				return "列出受管 scripts/*.py 脚本文件（不修改）"
			case "read":
				return fmt.Sprintf("读取受管脚本 scripts/%s（不修改）", in.Name)
			case "delete":
				return fmt.Sprintf("删除受管脚本 scripts/%s（若未被规则引用）", in.Name)
			case "write":
				return fmt.Sprintf("写入受管脚本 scripts/%s（%d 字节）", in.Name, len(in.Content))
			default:
				return fmt.Sprintf("script_file %s %s", in.Action, in.Name)
			}
		},
		Run: func(_ context.Context, args json.RawMessage) (string, error) {
			var in struct {
				Action  string `json:"action"`
				Name    string `json:"name"`
				Content string `json:"content"`
			}
			if err := json.Unmarshal(args, &in); err != nil {
				return "", fmt.Errorf("参数解析失败: %v", err)
			}
			switch in.Action {
			case "list":
				dir := a.scriptDir()
				entries, err := os.ReadDir(dir)
				type item struct {
					Name       string `json:"name"`
					Size       int64  `json:"size"`
					Referenced bool   `json:"referenced"`
				}
				items := []item{}
				if err != nil && !errors.Is(err, os.ErrNotExist) {
					return "", err
				}
				for _, e := range entries {
					if e.IsDir() {
						continue
					}
					nm := managedPyFileName(e.Name())
					if nm == "" {
						continue
					}
					var sz int64
					if info, ierr := e.Info(); ierr == nil {
						sz = info.Size()
					}
					items = append(items, item{
						Name:       nm,
						Size:       sz,
						Referenced: a.isManagedScriptReferenced(nm),
					})
				}
				sort.Slice(items, func(i, j int) bool { return items[i].Name < items[j].Name })
				data, _ := json.Marshal(map[string]any{"files": items})
				return string(data), nil

			case "read":
				name := managedPyFileName(in.Name)
				if name == "" {
					return "", fmt.Errorf("非法脚本文件名 %q（仅允许单层 *.py 文件）", in.Name)
				}
				p, ok := a.scriptPathInDir(name)
				if !ok {
					return "", fmt.Errorf("非法脚本路径 %q", in.Name)
				}
				data, err := os.ReadFile(p)
				if err != nil {
					if errors.Is(err, os.ErrNotExist) {
						out, _ := json.Marshal(map[string]any{"name": name, "path": p, "exists": false, "content": ""})
						return string(out), nil
					}
					return "", err
				}
				out, _ := json.Marshal(map[string]any{"name": name, "path": p, "exists": true, "content": string(data)})
				return string(out), nil

			case "write":
				name := managedPyFileName(in.Name)
				if name == "" {
					return "", fmt.Errorf("非法脚本文件名 %q（仅允许单层 *.py 文件）", in.Name)
				}
				if len(in.Content) > scriptFileMaxBytes {
					return "", fmt.Errorf("脚本内容超过 %d 字节上限", scriptFileMaxBytes)
				}
				dir := a.scriptDir()
				if err := os.MkdirAll(dir, 0o755); err != nil {
					return "", err
				}
				p, ok := a.scriptPathInDir(name)
				if !ok {
					return "", fmt.Errorf("非法脚本路径 %q", in.Name)
				}
				if err := os.WriteFile(p, []byte(in.Content), 0o644); err != nil {
					return "", err
				}
				out, _ := json.Marshal(map[string]any{"ok": true, "name": name, "path": p})
				return string(out), nil

			case "delete":
				name := managedPyFileName(in.Name)
				if name == "" {
					return "", fmt.Errorf("非法脚本文件名 %q（仅允许单层 *.py 文件）", in.Name)
				}
				if a.isManagedScriptReferenced(name) {
					out, _ := json.Marshal(map[string]any{"ok": true, "deleted": false, "reason": "referenced"})
					return string(out), nil
				}
				p, ok := a.scriptPathInDir(name)
				if !ok {
					return "", fmt.Errorf("非法脚本路径 %q", in.Name)
				}
				if err := os.Remove(p); err != nil {
					if errors.Is(err, os.ErrNotExist) {
						out, _ := json.Marshal(map[string]any{"ok": true, "deleted": false})
						return string(out), nil
					}
					return "", err
				}
				out, _ := json.Marshal(map[string]any{"ok": true, "deleted": true})
				return string(out), nil

			default:
				return "", fmt.Errorf("未知 action: %s（可选 list|read|write|delete）", in.Action)
			}
		},
	}
}

func (a *Server) aiToolScriptDryRun() ai.Tool {
	return ai.Tool{
		Name: "script_dryrun",
		Description: "无网络干跑纯 mitmproxy Python 脚本，返回 action（modified|mock|killed|noop|error）、耗时、日志、metadata 以及请求/响应前后快照。" +
			"支持直接传入 inline code，或传入受管 scripts/*.py 文件名 name；可传 flowId 复用真实抓包流量，或传 sample 构造合成样本。",
		Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"code":     map[string]any{"type": "string", "description": "内联 Python 脚本源码（与 name 二选一，优先 code）"},
				"name":     map[string]any{"type": "string", "description": "受管 scripts/*.py 文件名（如 sign.py；code 为空时使用）"},
				"phase":    map[string]any{"type": "string", "enum": []string{"request", "response", "both"}, "description": "执行阶段，默认 both"},
				"flowId":   map[string]any{"type": "string", "description": "可选：复用已抓会话 id 作为样本"},
				"ruleId":   map[string]any{"type": "string", "description": "可选：关联规则 id（写入脚本日志）"},
				"ruleName": map[string]any{"type": "string", "description": "可选：关联规则名称"},
				"sample": map[string]any{
					"type":        "object",
					"description": "可选：合成 HTTP 样本（method, url, headers[[k,v]], body, statusCode, respHeaders[[k,v]], respBody）",
				},
			},
		},
		Mutating: false,
		Scope:    func(json.RawMessage) string { return "script_dryrun" },
		Preview: func(args json.RawMessage) string {
			var in struct {
				Name   string `json:"name"`
				Phase  string `json:"phase"`
				FlowID string `json:"flowId"`
			}
			_ = json.Unmarshal(args, &in)
			target := "内联代码"
			if in.Name != "" {
				target = "scripts/" + in.Name
			}
			return fmt.Sprintf("干跑脚本 %s (phase=%s, flowId=%s)", target, in.Phase, in.FlowID)
		},
		Run: func(_ context.Context, args json.RawMessage) (string, error) {
			var in struct {
				Code     string                   `json:"code"`
				Name     string                   `json:"name"`
				Phase    string                   `json:"phase"`
				FlowID   string                   `json:"flowId"`
				RuleID   string                   `json:"ruleId"`
				RuleName string                   `json:"ruleName"`
				Sample   proxy.ScriptDryRunSample `json:"sample"`
			}
			if err := json.Unmarshal(args, &in); err != nil {
				return "", fmt.Errorf("参数解析失败: %v", err)
			}
			scriptPath := ""
			if in.Code == "" && strings.TrimSpace(in.Name) != "" {
				nm := managedScriptName(in.Name)
				if nm == "" || strings.ToLower(filepath.Ext(nm)) != ".py" {
					return "", fmt.Errorf("非法受管脚本文件名 %q（仅允许单层 *.py 文件）", in.Name)
				}
				p, ok := a.scriptPathInDir(nm)
				if !ok {
					return "", fmt.Errorf("非法脚本路径 %q", in.Name)
				}
				scriptPath = p
			}
			if in.Code == "" && scriptPath == "" {
				return "", fmt.Errorf("请提供 code 或受管脚本 name")
			}
			sample := in.Sample
			if fid := strings.TrimSpace(in.FlowID); fid != "" {
				var ok bool
				sample, ok = a.dryRunSampleFromFlow(fid)
				if !ok {
					return "", fmt.Errorf("未找到会话 flowId=%s", fid)
				}
			}
			res := a.srv.DryRunScript(proxy.ScriptDryRunRequest{
				RuleID:     strings.TrimSpace(in.RuleID),
				RuleName:   strings.TrimSpace(in.RuleName),
				Code:       in.Code,
				ScriptPath: scriptPath,
				Phase:      in.Phase,
				Sample:     sample,
			})
			data, _ := json.Marshal(res)
			return string(data), nil
		},
	}
}
