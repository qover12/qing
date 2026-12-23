package ai

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// 技能来源常量（按覆盖优先级从高到低排列）。
const (
	SkillSourceWorkspace = "workspace"
	SkillSourceUser      = "user"
	SkillSourceCompat    = "compat"
	SkillSourceBuiltin   = "builtin"
)

// SkillInfo 描述一个可供前端展示与 AI 加载的技能条目。
type SkillInfo struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Description string   `json:"description"`
	Source      string   `json:"source"`
	Dir         string   `json:"dir,omitempty"`
	Path        string   `json:"path,omitempty"`
	Enabled     bool     `json:"enabled"`
	Builtin     bool     `json:"builtin,omitempty"`
	Files       []string `json:"files,omitempty"`
	content     string
}

// SkillDirInfo 描述一个被扫描的技能目录。
type SkillDirInfo struct {
	Scope  string `json:"scope"`
	Path   string `json:"path"`
	Exists bool   `json:"exists"`
}

// SlashCommand 描述前端 / 触发的内置快捷指令。
type SlashCommand struct {
	ID          string `json:"id"`
	Command     string `json:"command"`
	Label       string `json:"label"`
	Description string `json:"description"`
}

// DefaultSlashCommands 返回内置快捷指令列表。
func DefaultSlashCommands() []SlashCommand {
	return []SlashCommand{
		{ID: "clear", Command: "/clear", Label: "清空上下文", Description: "清空当前对话的消息历史"},
		{ID: "new", Command: "/new", Label: "新建对话", Description: "开启一条全新的 AI 对话"},
		{ID: "plan", Command: "/plan", Label: "计划模式", Description: "切换本轮计划模式开关，先只读调研并拆解工作清单"},
		{ID: "skills", Command: "/skills", Label: "技能管理", Description: "打开技能列表与目录管理"},
	}
}

func builtinSkills() []SkillInfo {
	return []SkillInfo{
		{
			ID:          "api-diagnose",
			Name:        "接口诊断",
			Description: "系统排查 HTTP/HTTPS 接口异常状态码、鉴权、超时、请求头与响应体问题。",
			Source:      SkillSourceBuiltin,
			Builtin:     true,
			content: "# 接口诊断\n\n" +
				"按以下顺序系统分析目标接口：\n" +
				"1. 先核对请求行（Method / URL / Query）与状态码、耗时，区分网络层、网关层与业务层错误。\n" +
				"2. 检查关键请求头（Host / Content-Type / Authorization / Cookie / Origin / Referer）与响应头（Set-Cookie / CORS / Cache-Control）。\n" +
				"3. 结合请求体与响应体定位字段缺失、类型不匹配、签名/Token 过期或限流线索。\n" +
				"4. 如需复现或对比，优先调用只读工具（`get_flow` / `search_flows` / `decode_data`）核实证据，再给出结论与下一步验证建议。\n",
		},
		{
			ID:          "mock-gen",
			Name:        "Mock 生成",
			Description: "根据抓包会话快速生成结构化 Mock 响应与重写规则建议。",
			Source:      SkillSourceBuiltin,
			Builtin:     true,
			content: "# Mock 生成\n\n" +
				"根据当前选中的抓包会话或用户描述：\n" +
				"1. 提取目标接口 URL 模式、Method、关键请求参数与响应结构（含状态码、Content-Type、JSON 字段类型）。\n" +
				"2. 生成可直接用于联调或边界测试的 Mock 响应体（覆盖成功、空数据、错误码等场景）。\n" +
				"3. 给出对应的 `rewrite_rules_crud`（`replaceResponse` / `modifyResponse`）配置草案，先说明改动范围再由用户审批执行。\n",
		},
		{
			ID:          "security-audit",
			Name:        "安全排查",
			Description: "检查抓包报文中的敏感信息泄露、鉴权缺陷、CORS 与不安全传输风险。",
			Source:      SkillSourceBuiltin,
			Builtin:     true,
			content: "# 安全排查\n\n" +
				"对目标会话做只读安全审查：\n" +
				"1. 敏感信息：排查 URL、请求/响应头与正文中的明文密码、Token、API Key、身份证/手机号等。\n" +
				"2. 鉴权与会话：检查 Cookie 属性（HttpOnly / Secure / SameSite）、JWT 有效期与算法、越权参数（ID 枚举等）。\n" +
				"3. 传输与头安全：检查 HTTPS 使用、CORS 通配符（`*` + Credentials）、缓存敏感响应与调试堆栈泄露。\n" +
				"4. 输出分级风险清单（高 / 中 / 低），每项附带具体报文依据与最小修复建议。\n",
		},
		{
			ID:          "grill-me",
			Name:        "方案拷问",
			Description: "通过结构化提问逐层拆解需求与方案决策，消除歧义后再动手。",
			Source:      SkillSourceBuiltin,
			Builtin:     true,
			content: "# 方案拷问\n\n" +
				"在开始修改或实施前，帮助用户把需求细节敲定：\n" +
				"1. 先利用现有只读工具查明上下文与代码/抓包事实，不要重复询问已知信息。\n" +
				"2. 识别未决的前置依赖与独立决策点，优先调用 `ask_user` 工具发起 1–5 题结构化表单（标注推荐选项与理由）。\n" +
				"3. 待用户提交答案后更新决策状态，直到关键边界全部明确，再输出简洁共识摘要进入执行。\n",
		},
	}
}

// ParseSkillFrontmatter 用纯标准库解析 SKILL.md 顶部的 YAML frontmatter。
func ParseSkillFrontmatter(raw string) (name, description, body string) {
	norm := strings.ReplaceAll(raw, "\r\n", "\n")
	if !strings.HasPrefix(norm, "---\n") {
		return "", "", strings.TrimSpace(norm)
	}
	rest := norm[4:]
	end := strings.Index(rest, "\n---")
	if end < 0 {
		return "", "", strings.TrimSpace(norm)
	}
	fm := rest[:end]
	body = rest[end+4:]
	if strings.HasPrefix(body, "\n") {
		body = body[1:]
	}
	body = strings.TrimSpace(body)

	lines := strings.Split(fm, "\n")
	var curKey string
	var curVal strings.Builder
	flush := func() {
		if curKey == "" {
			return
		}
		v := strings.TrimSpace(curVal.String())
		v = stripQuotes(v)
		switch curKey {
		case "name":
			name = v
		case "description":
			description = v
		}
		curKey = ""
		curVal.Reset()
	}

	for _, ln := range lines {
		trimmed := strings.TrimSpace(ln)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		if (strings.HasPrefix(ln, " ") || strings.HasPrefix(ln, "\t")) && curKey != "" {
			if curVal.Len() > 0 {
				curVal.WriteByte(' ')
			}
			curVal.WriteString(trimmed)
			continue
		}
		idx := strings.IndexByte(ln, ':')
		if idx <= 0 {
			continue
		}
		flush()
		key := strings.ToLower(strings.TrimSpace(ln[:idx]))
		val := strings.TrimSpace(ln[idx+1:])
		if val == "|" || val == ">" || val == "|-" || val == ">-" {
			val = ""
		}
		curKey = key
		curVal.WriteString(val)
	}
	flush()
	return name, description, body
}

func stripQuotes(s string) string {
	if len(s) >= 2 {
		if (s[0] == '"' && s[len(s)-1] == '"') || (s[0] == '\'' && s[len(s)-1] == '\'') {
			return s[1 : len(s)-1]
		}
	}
	return s
}

func normalizeSkillID(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	s = strings.ReplaceAll(s, " ", "-")
	return s
}

// SkillDirs 返回按优先级顺序排列的扫描目录信息。
func SkillDirs(workDir, configDir string) []SkillDirInfo {
	var out []SkillDirInfo
	add := func(scope, p string) {
		if strings.TrimSpace(p) == "" {
			return
		}
		p = filepath.Clean(p)
		st, err := os.Stat(p)
		out = append(out, SkillDirInfo{
			Scope:  scope,
			Path:   p,
			Exists: err == nil && st.IsDir(),
		})
	}
	if workDir != "" {
		add(SkillSourceWorkspace, filepath.Join(workDir, ".qing", "skills"))
	}
	if configDir != "" {
		add(SkillSourceUser, filepath.Join(configDir, "skills"))
	}
	if workDir != "" {
		add(SkillSourceCompat, filepath.Join(workDir, ".trae", "skills"))
		add(SkillSourceCompat, filepath.Join(workDir, ".claude", "skills"))
		add(SkillSourceCompat, filepath.Join(workDir, ".cursor", "skills"))
	}
	return out
}

// ScanSkills 按优先级扫描本地 SKILL.md 并与内置技能合并。
// 优先级：workspace (.qing/skills) > user (<configDir>/skills) > compat (.trae/.claude/.cursor) > builtin。
func ScanSkills(workDir, configDir string, disabled []string) ([]SkillInfo, []SkillDirInfo) {
	disabledSet := map[string]bool{}
	for _, id := range disabled {
		if k := normalizeSkillID(id); k != "" {
			disabledSet[k] = true
		}
	}

	dirs := SkillDirs(workDir, configDir)
	seen := map[string]SkillInfo{}
	order := make([]string, 0, 16)
	put := func(info SkillInfo) {
		key := normalizeSkillID(info.ID)
		if key == "" {
			return
		}
		if _, exists := seen[key]; exists {
			return
		}
		info.ID = key
		info.Enabled = !disabledSet[key]
		seen[key] = info
		order = append(order, key)
	}

	for _, d := range dirs {
		if !d.Exists {
			continue
		}
		entries, err := os.ReadDir(d.Path)
		if err != nil {
			continue
		}
		sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
		for _, e := range entries {
			if !e.IsDir() {
				continue
			}
			skillDir := filepath.Join(d.Path, e.Name())
			mdPath := filepath.Join(skillDir, "SKILL.md")
			raw, err := os.ReadFile(mdPath)
			if err != nil {
				continue
			}
			fmName, desc, _ := ParseSkillFrontmatter(string(raw))
			id := e.Name()
			if fmName != "" {
				id = fmName
			}
			displayName := fmName
			if displayName == "" {
				displayName = e.Name()
			}
			put(SkillInfo{
				ID:          id,
				Name:        displayName,
				Description: desc,
				Source:      d.Scope,
				Dir:         skillDir,
				Path:        mdPath,
				Files:       listSkillAuxFiles(skillDir, 40),
			})
		}
	}

	for _, b := range builtinSkills() {
		put(b)
	}

	out := make([]SkillInfo, 0, len(order))
	for _, k := range order {
		out = append(out, seen[k])
	}
	return out, dirs
}

func listSkillAuxFiles(skillDir string, maxFiles int) []string {
	var files []string
	_ = filepath.WalkDir(skillDir, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if len(files) >= maxFiles {
			return filepath.SkipAll
		}
		if d.IsDir() {
			base := strings.ToLower(d.Name())
			if base == ".git" || base == "node_modules" {
				return filepath.SkipDir
			}
			return nil
		}
		rel, rerr := filepath.Rel(skillDir, path)
		if rerr != nil {
			return nil
		}
		rel = filepath.ToSlash(rel)
		if strings.EqualFold(rel, "SKILL.md") {
			return nil
		}
		files = append(files, rel)
		return nil
	})
	sort.Strings(files)
	return files
}

// ReadSkillContent 读取指定技能的主文件或同技能目录内的相对路径附属文件。
// 严格校验相对路径与符号链接解析结果，防止越权读取技能目录之外的文件。
func ReadSkillContent(workDir, configDir string, disabled []string, nameOrID, relFile string) (SkillInfo, string, error) {
	skills, _ := ScanSkills(workDir, configDir, disabled)
	target := normalizeSkillID(nameOrID)
	if target == "" {
		return SkillInfo{}, "", errors.New("技能名称不能为空")
	}
	var found *SkillInfo
	for i := range skills {
		if normalizeSkillID(skills[i].ID) == target || normalizeSkillID(skills[i].Name) == target {
			found = &skills[i]
			break
		}
	}
	if found == nil {
		return SkillInfo{}, "", fmt.Errorf("未找到技能 %q", nameOrID)
	}
	if !found.Enabled {
		return *found, "", fmt.Errorf("技能 %q 当前已禁用", found.ID)
	}

	rel := strings.TrimSpace(relFile)
	if rel == "" || strings.EqualFold(filepath.ToSlash(filepath.Clean(rel)), "SKILL.md") {
		if found.Builtin {
			return *found, found.content, nil
		}
		data, err := os.ReadFile(found.Path)
		if err != nil {
			return *found, "", err
		}
		return *found, string(data), nil
	}

	if found.Builtin || found.Dir == "" {
		return *found, "", fmt.Errorf("内置技能 %q 不包含附属文件 %q", found.ID, rel)
	}
	if filepath.IsAbs(rel) || strings.HasPrefix(rel, "/") || strings.HasPrefix(rel, `\`) {
		return *found, "", errors.New("附属文件路径必须是相对路径")
	}
	cleanRel := filepath.Clean(rel)
	if cleanRel == ".." || strings.HasPrefix(cleanRel, ".."+string(filepath.Separator)) {
		return *found, "", errors.New("禁止访问技能目录之外的路径")
	}
	fullPath := filepath.Join(found.Dir, cleanRel)

	// 先解析符号链接再校验边界，防止目录内软链逃逸。
	realBase, err := filepath.EvalSymlinks(found.Dir)
	if err != nil {
		realBase = filepath.Clean(found.Dir)
	}
	realTarget, err := filepath.EvalSymlinks(fullPath)
	if err != nil {
		return *found, "", err
	}
	relCheck, err := filepath.Rel(realBase, realTarget)
	if err != nil || relCheck == ".." || strings.HasPrefix(relCheck, ".."+string(filepath.Separator)) {
		return *found, "", errors.New("禁止通过符号链接访问技能目录之外的文件")
	}
	data, err := os.ReadFile(realTarget)
	if err != nil {
		return *found, "", err
	}
	return *found, string(data), nil
}

// ReadSkillTool 构造暴露给 AI 的只读 read_skill 工具。
func ReadSkillTool(workDir, configDir string, disabledFn func() []string) Tool {
	return Tool{
		Name:        "read_skill",
		Description: "按需读取已启用技能的 SKILL.md 正文，或读取同技能目录内的相对路径附属文件。",
		Parameters: objSchema(map[string]any{
			"name": strParam("技能 ID 或名称"),
			"file": strParam("可选：同技能目录内的相对路径附属文件，默认读取 SKILL.md"),
		}, "name"),
		Mutating: false,
		Run: func(ctx context.Context, args json.RawMessage) (string, error) {
			var in struct {
				Name string `json:"name"`
				File string `json:"file"`
			}
			if err := json.Unmarshal(args, &in); err != nil {
				return "", err
			}
			var disabled []string
			if disabledFn != nil {
				disabled = disabledFn()
			}
			info, content, err := ReadSkillContent(workDir, configDir, disabled, in.Name, in.File)
			if err != nil {
				return "", err
			}
			return fmt.Sprintf("[技能 %s | 来源 %s]\n\n%s", info.ID, info.Source, content), nil
		},
	}
}
