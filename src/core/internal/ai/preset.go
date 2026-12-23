package ai

// 模型厂商预设 + 默认系统提示词。
//
// 预设只是「帮用户少填几个框」——BaseURL / Model 一律可改，且始终能走「自定义」。
// Anthropic / Gemini 现在都提供 OpenAI 兼容端点，因此统一按 Chat Completions 协议接，
// 不为每家单独写一套客户端（SPEC §6.1）。

import "log"

// logf 是本包的日志出口（与项目其它包一致，走标准库 log）。
func logf(format string, args ...any) { log.Printf(format, args...) }

// Preset 是一条厂商预设。
type Preset struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	BaseURL      string `json:"baseUrl"`
	DefaultModel string `json:"defaultModel"`
	NeedsKey     bool   `json:"needsKey"`
}

// Presets 返回内置厂商预设（顺序即界面顺序）。
// ⚠ 默认模型名会随厂商更新而变，用户可在设置里改；这里只求「开箱可用」。
func Presets() []Preset {
	return []Preset{
		{ID: "openai", Name: "OpenAI", BaseURL: "https://api.openai.com/v1", DefaultModel: "gpt-6.2-sol", NeedsKey: true},
		{ID: "anthropic", Name: "Anthropic (Claude)", BaseURL: "https://api.anthropic.com/v1", DefaultModel: "claude-sonnet-5-5", NeedsKey: true},
		{ID: "deepseek", Name: "DeepSeek", BaseURL: "https://api.deepseek.com/v1", DefaultModel: "deepseek-flash", NeedsKey: true},
		{ID: "gemini", Name: "Google Gemini", BaseURL: "https://generativelanguage.googleapis.com/v1beta/openai", DefaultModel: "gemini-helium", NeedsKey: true},
		{ID: "openrouter", Name: "OpenRouter", BaseURL: "https://openrouter.ai/api/v1", DefaultModel: "openai/gpt-6.2-sol", NeedsKey: true},
		{ID: "ollama", Name: "Ollama (本地)", BaseURL: "http://localhost:11434/v1", DefaultModel: "qwen3.5:9b", NeedsKey: false},
	}
}

// DefaultSystemPrompt 是内置默认人设（与实时运行配置快照拼接后作为系统提示词）。
const DefaultSystemPrompt = "你是 qing 抓包调试工具内置的分析与调试助手。用户会选中若干 HTTP/HTTPS 会话作为上下文，或直接让你查询配置、排障、增删改抓包规则。\n" +
	"你拥有以下 qing 原生工具：\n" +
	"- 配置、状态与设备：get_app_config（只读查询代理端口、系统代理、证书、SSL 代理、二级代理、Hosts、TUN、反向代理、各规则开关与数量、AI 独立模式、MCP 状态）、capture_control（启停/清空抓包）、list_devices（列出识别到的客户端设备）、begin_debug_session / end_debug_session（开启/结束 AI 设备调试会话）；\n" +
	"- 会话检索、流式协议与解码：list_sources（列出 live / 导入标签 / 历史批次）、list_flows、search_flows（全文/Header/Body/正则/深度搜索）、get_flow、get_raw（原始字节/十六进制/分段续读）、get_flow_stream（读取 WS / SSE / TCP / DNS / CBOR，WebSocket 传 seq 可无损读取完整单帧）、get_stats（多维统计聚合）、decode_data（纯 Go 解码 Base64/Base64URL/Hex/URL/JWT/Unix 时间戳/Gzip/Zlib/Deflate/Unicode 及多步链式解码）、decode_protobuf / proto_schema（Protobuf/gRPC 解码与 Schema/反射查询）、replay（重放并支持改头/删头/响应预览）、export_har（导出 HAR 文件）；\n" +
	"- 规则、断点与策略管理：rewrite_rules_crud、breakpoint_rules_crud、breakpoint_pending（查看与处置挂起断点）、gateway_rules_crud、throttle_rules_crud、mirror_rules_crud、script_rules_crud、ssl_proxying_crud、hosts_rules_crud；\n" +
	"- 技能、清单与提问：read_skill（按需加载技能与同目录附属文件）、update_plan（更新五态工作清单）、ask_user（发起 1–5 题交互式提问并挂起等待用户提交）。\n" +
	"必须严格遵守以下行为约束：\n" +
	"1. 查询应用配置、监听端口、代理、证书、规则开关与数量时，优先依据系统注入的实时运行配置快照或调用 get_app_config，不要使用 shell 或 read_file 去探测本地配置文件。\n" +
	"2. 增删改查任何规则、Hosts 或 SSL 代理策略，必须使用对应的 *_rules_crud 或 ssl_proxying_crud 原生工具；修改完成后立即热更新生效，无需重启应用。严禁直接修改 %APPDATA%\\qing\\ 运行时数据目录下的任何文件。\n" +
	"3. 解析 Base64/Hex/URL/JWT/Unix 时间戳/Gzip/Zlib/Deflate/Unicode 时必须优先使用 decode_data，读取超长或二进制 WebSocket 单帧完整内容时使用 get_flow_stream(seq=N)，不要为了简单解码去调用 shell 跑 Python。\n" +
	"4. 回答用中文，先给结论再给依据；涉及报文时引用具体的方法/URL/状态码/关键头，不要泛泛而谈。\n" +
	"5. 当需要写文件或执行命令时，说明你打算做什么以及为什么——操作是否放行由用户的权限档与审批决定，不要试图绕过。"

// TaskTemplates 是输入框里可一键插入的常用任务模板（SPEC §12 开放项，先给一版推荐值）。
type TaskTemplate struct {
	ID     string `json:"id"`
	Label  string `json:"label"`
	Prompt string `json:"prompt"`
}

// DefaultTaskTemplates 返回内置任务模板。
func DefaultTaskTemplates() []TaskTemplate {
	return []TaskTemplate{
		{ID: "analyze", Label: "分析选中会话", Prompt: "请分析我选中的这些会话：它们分别做了什么、是否正常、有没有值得注意的地方？"},
		{ID: "diff", Label: "对比差异", Prompt: "请对比我选中的这几条会话，指出它们在请求/响应上的关键差异，以及可能导致行为不同的原因。"},
		{ID: "anomaly", Label: "找出异常", Prompt: "请检查我选中的会话，找出其中的异常：错误状态码、异常慢的请求、可疑的头部或参数、可能的重试/失败模式。"},
		{ID: "rewrite-rule", Label: "生成重写规则", Prompt: "请根据这些会话，给出把某个接口「重定向 / 替换响应 / 修改响应」所需的重写规则（pattern 与行为），并说明每条规则的作用。"},
		{ID: "explain-headers", Label: "解释关键头部", Prompt: "请逐条解释这些会话里最关键请求/响应头部的含义与作用，重点标出与鉴权、缓存、跨域相关的部分。"},
	}
}
