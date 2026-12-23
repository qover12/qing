package ai

// 纯 Go 只读数据解码工具（decode_data）。
//
// 用于替代模型在分析抓包报文时频繁调 shell 跑 Python 做 Base64 / JWT / 时间戳 / 压缩流解码，
// 做到零外部进程、免审批、无弹窗、毫秒级返回。

import (
	"bytes"
	"compress/flate"
	"compress/gzip"
	"compress/zlib"
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"
	"unicode/utf8"
)

const (
	decodeMaxDecompressBytes = 4 << 20
	decodeMaxPreviewBytes    = 32 << 10
)

var (
	reDecodeTimestamp = regexp.MustCompile(`\b\d{10}(?:\d{3})?(?:\d{3})?(?:\d{3})?\b`)
	reDecodeUnicode   = regexp.MustCompile(`\\u[0-9a-fA-F]{4}|\\U[0-9a-fA-F]{8}`)
	reDecodeURLPct    = regexp.MustCompile(`%[0-9a-fA-F]{2}`)
)

// DecodeTools 返回纯 Go 只读数据解码工具集合。
func DecodeTools() []Tool {
	return []Tool{{
		Name:        "decode_data",
		Description: "纯 Go 本地只读数据解码与转换工具（零外部进程、免审批）。支持 base64 / base64url / hex / url / jwt / timestamp（单个或批量秒/毫秒/微秒/纳秒转 UTC 与本地时间）/ gzip / zlib / deflate / unicode，支持 auto 自动识别与多步链式解码（如 url->base64->gzip）。分析 Token、时间戳、编码载荷时应优先使用本工具而非 shell。",
		Parameters: objSchema(map[string]any{
			"input": strParam("待解码/解析的原始文本、编码串、JWT 或时间戳（支持逗号/空格/括号分隔多个时间戳）"),
			"mode": map[string]any{
				"type":        "string",
				"description": "解码模式：auto（默认）| base64 | base64url | hex | url | jwt | timestamp | gzip | zlib | deflate | unicode；也可用 -> 或逗号串联多步，如 \"url->base64->gzip\"",
			},
			"steps": map[string]any{
				"type":        "array",
				"items":       map[string]any{"type": "string"},
				"description": "多步链式解码步骤列表（如 [\"base64\", \"gzip\"]），提供时优先于 mode",
			},
			"inputEncoding": map[string]any{
				"type":        "string",
				"enum":        []string{"auto", "base64", "hex", "raw"},
				"description": "仅当首步直接为 gzip / zlib / deflate 解压时生效，指定输入字节的文本编码（默认 auto 自动识别 base64/hex）",
			},
		}, "input"),
		Run: runDecodeData,
	}}
}

func runDecodeData(_ context.Context, args json.RawMessage) (string, error) {
	var in struct {
		Input         string   `json:"input"`
		Mode          string   `json:"mode"`
		Steps         []string `json:"steps"`
		InputEncoding string   `json:"inputEncoding"`
	}
	if err := json.Unmarshal(args, &in); err != nil {
		return "", fmt.Errorf("参数解析失败: %v", err)
	}
	rawInput := strings.TrimSpace(in.Input)
	if rawInput == "" {
		return "", fmt.Errorf("input 不能为空")
	}

	steps := normalizeDecodeSteps(in.Steps, in.Mode)
	if len(steps) == 0 {
		steps = []string{"auto"}
	}
	inEnc := strings.ToLower(strings.TrimSpace(in.InputEncoding))
	if inEnc == "" {
		inEnc = "auto"
	}

	if len(steps) == 1 {
		switch steps[0] {
		case "auto":
			return decodeAuto(rawInput)
		case "jwt":
			return decodeJWTReport(rawInput)
		case "timestamp":
			return decodeTimestampsReport(rawInput)
		}
	}

	cur := []byte(rawInput)
	applied := make([]string, 0, len(steps))
	for i, step := range steps {
		switch step {
		case "auto":
			if i == 0 && len(steps) == 1 {
				return decodeAuto(string(cur))
			}
			next, label, err := decodeAutoStep(cur)
			if err != nil {
				return "", fmt.Errorf("第 %d 步 auto 失败: %v", i+1, err)
			}
			cur = next
			applied = append(applied, label)
		case "jwt":
			return decodeJWTReport(strings.TrimSpace(string(cur)))
		case "timestamp":
			return decodeTimestampsReport(strings.TrimSpace(string(cur)))
		case "base64", "base64url":
			b, err := decodeBase64Flexible(string(cur))
			if err != nil {
				return "", fmt.Errorf("第 %d 步 %s 解码失败: %v", i+1, step, err)
			}
			cur = b
			applied = append(applied, step)
		case "hex":
			b, err := decodeHexFlexible(string(cur))
			if err != nil {
				return "", fmt.Errorf("第 %d 步 hex 解码失败: %v", i+1, err)
			}
			cur = b
			applied = append(applied, "hex")
		case "url":
			s, err := decodeURLFlexible(string(cur))
			if err != nil {
				return "", fmt.Errorf("第 %d 步 url 解码失败: %v", i+1, err)
			}
			cur = []byte(s)
			applied = append(applied, "url")
		case "unicode":
			s, err := decodeUnicodeEscapes(string(cur))
			if err != nil {
				return "", fmt.Errorf("第 %d 步 unicode 解码失败: %v", i+1, err)
			}
			cur = []byte(s)
			applied = append(applied, "unicode")
		case "gzip", "zlib", "deflate":
			srcBytes := cur
			if i == 0 {
				var err error
				srcBytes, err = decodeCompressedInputBytes(rawInput, inEnc)
				if err != nil {
					return "", fmt.Errorf("第 %d 步 %s 输入解码失败: %v", i+1, step, err)
				}
			}
			b, err := decompressBytes(step, srcBytes)
			if err != nil {
				return "", fmt.Errorf("第 %d 步 %s 解压失败: %v", i+1, step, err)
			}
			cur = b
			applied = append(applied, step)
		default:
			return "", fmt.Errorf("未知解码模式 %q（可选：auto | base64 | base64url | hex | url | jwt | timestamp | gzip | zlib | deflate | unicode）", step)
		}
	}

	return formatDecodedOutput(strings.Join(applied, " -> "), cur), nil
}

func normalizeDecodeSteps(steps []string, mode string) []string {
	var raw []string
	if len(steps) > 0 {
		raw = steps
	} else if strings.TrimSpace(mode) != "" {
		repl := strings.ReplaceAll(mode, "->", ",")
		repl = strings.ReplaceAll(repl, "|", ",")
		raw = strings.Split(repl, ",")
	}
	out := make([]string, 0, len(raw))
	for _, s := range raw {
		s = strings.ToLower(strings.TrimSpace(s))
		if s != "" {
			out = append(out, s)
		}
	}
	return out
}

func decodeAuto(input string) (string, error) {
	if rep, err := decodeJWTReport(input); err == nil {
		return rep, nil
	}
	if looksLikeTimestamps(input) {
		if rep, err := decodeTimestampsReport(input); err == nil {
			return rep, nil
		}
	}
	if reDecodeUnicode.MatchString(input) {
		if u, err := decodeUnicodeEscapes(input); err == nil && u != input {
			return formatDecodedOutput("auto(unicode)", []byte(u)), nil
		}
	}
	if reDecodeURLPct.MatchString(input) {
		if u, err := decodeURLFlexible(input); err == nil && u != input {
			return formatDecodedOutput("auto(url)", []byte(u)), nil
		}
	}
	if b, err := decodeBase64Flexible(input); err == nil && len(b) > 0 {
		if kind, dec, ok := tryAutoDecompress(b); ok {
			return formatDecodedOutput("auto(base64 -> "+kind+")", dec), nil
		}
		if isReadableDecoded(b) {
			return formatDecodedOutput("auto(base64)", b), nil
		}
	}
	if b, err := decodeHexFlexible(input); err == nil && len(b) >= 2 {
		if kind, dec, ok := tryAutoDecompress(b); ok {
			return formatDecodedOutput("auto(hex -> "+kind+")", dec), nil
		}
		if isReadableDecoded(b) {
			return formatDecodedOutput("auto(hex)", b), nil
		}
	}
	if b, err := decodeBase64Flexible(input); err == nil && len(b) > 0 {
		return formatDecodedOutput("auto(base64)", b), nil
	}
	return "", fmt.Errorf("未能自动识别输入格式，请显式指定 mode（如 base64 / hex / url / jwt / timestamp / gzip / unicode）")
}

func decodeAutoStep(cur []byte) ([]byte, string, error) {
	if kind, dec, ok := tryAutoDecompress(cur); ok {
		return dec, kind, nil
	}
	s := strings.TrimSpace(string(cur))
	if reDecodeUnicode.MatchString(s) {
		if u, err := decodeUnicodeEscapes(s); err == nil && u != s {
			return []byte(u), "unicode", nil
		}
	}
	if reDecodeURLPct.MatchString(s) {
		if u, err := decodeURLFlexible(s); err == nil && u != s {
			return []byte(u), "url", nil
		}
	}
	if b, err := decodeBase64Flexible(s); err == nil && len(b) > 0 {
		return b, "base64", nil
	}
	if b, err := decodeHexFlexible(s); err == nil && len(b) > 0 {
		return b, "hex", nil
	}
	return nil, "", fmt.Errorf("无法自动推断当前步骤编码")
}

func looksLikeTimestamps(input string) bool {
	matches := reDecodeTimestamp.FindAllString(input, -1)
	if len(matches) == 0 {
		return false
	}
	stripped := reDecodeTimestamp.ReplaceAllString(input, "")
	stripped = strings.Trim(stripped, " \t\r\n,;:()[]{}'\"")
	return stripped == ""
}

func decodeTimestampsReport(input string) (string, error) {
	matches := reDecodeTimestamp.FindAllString(input, -1)
	if len(matches) == 0 {
		return "", fmt.Errorf("未在输入中找到合法 Unix 时间戳（10/13/16/19 位整数）")
	}
	var b strings.Builder
	fmt.Fprintf(&b, "mode=timestamp | count=%d | localTZ=%s\n", len(matches), time.Now().Location().String())
	var times []time.Time
	for i, raw := range matches {
		ts, unit, err := parseUnixTimestamp(raw)
		if err != nil {
			fmt.Fprintf(&b, "#%d %s -> 解析失败: %v\n", i+1, raw, err)
			continue
		}
		times = append(times, ts)
		fmt.Fprintf(&b, "#%d %s (%s) -> UTC: %s | Local: %s\n",
			i+1, raw, unit, ts.UTC().Format(time.RFC3339Nano), ts.Local().Format("2006-01-02 15:04:05.999999999 -07:00"))
	}
	if len(times) >= 2 {
		minT, maxT := times[0], times[0]
		for _, t := range times[1:] {
			if t.Before(minT) {
				minT = t
			}
			if t.After(maxT) {
				maxT = t
			}
		}
		fmt.Fprintf(&b, "span: min=%s | max=%s | diff=%s\n",
			minT.UTC().Format(time.RFC3339), maxT.UTC().Format(time.RFC3339), maxT.Sub(minT).String())
	}
	return strings.TrimRight(b.String(), "\n"), nil
}

func parseUnixTimestamp(raw string) (time.Time, string, error) {
	v, err := strconv.ParseInt(raw, 10, 64)
	if err != nil {
		return time.Time{}, "", err
	}
	switch len(raw) {
	case 10:
		return time.Unix(v, 0), "s", nil
	case 13:
		return time.UnixMilli(v), "ms", nil
	case 16:
		return time.UnixMicro(v), "us", nil
	case 19:
		return time.Unix(0, v), "ns", nil
	default:
		return time.Time{}, "", fmt.Errorf("不支持的位数 %d", len(raw))
	}
}

func decodeJWTReport(input string) (string, error) {
	tok := strings.TrimSpace(input)
	tok = strings.TrimPrefix(tok, "Bearer ")
	tok = strings.TrimPrefix(tok, "bearer ")
	tok = strings.TrimSpace(tok)
	parts := strings.Split(tok, ".")
	if len(parts) != 3 || parts[0] == "" || parts[1] == "" {
		return "", fmt.Errorf("不是合法的 3 段 JWT 格式（header.payload.signature）")
	}
	hdrBytes, err := decodeBase64Flexible(parts[0])
	if err != nil {
		return "", fmt.Errorf("JWT Header Base64URL 解码失败: %v", err)
	}
	var hdrObj map[string]any
	if err := json.Unmarshal(hdrBytes, &hdrObj); err != nil {
		return "", fmt.Errorf("JWT Header 不是合法 JSON 对象: %v", err)
	}
	payBytes, err := decodeBase64Flexible(parts[1])
	if err != nil {
		return "", fmt.Errorf("JWT Payload Base64URL 解码失败: %v", err)
	}
	var b strings.Builder
	b.WriteString("mode=jwt\n")
	b.WriteString("--- Header ---\n")
	b.WriteString(prettyJSONOrRaw(hdrBytes))
	b.WriteString("\n--- Payload ---\n")
	b.WriteString(prettyJSONOrRaw(payBytes))
	b.WriteString("\n--- Signature ---\n")
	if parts[2] == "" {
		b.WriteString("（无签名 / alg=none）")
	} else {
		sigBytes, serr := decodeBase64Flexible(parts[2])
		if serr == nil {
			fmt.Fprintf(&b, "%d bytes (raw=%s)", len(sigBytes), parts[2])
		} else {
			b.WriteString(parts[2])
		}
	}

	var claims map[string]any
	if err := json.Unmarshal(payBytes, &claims); err == nil {
		var timeNotes []string
		for _, k := range []string{"iat", "nbf", "exp", "auth_time"} {
			rawVal, ok := claims[k]
			if !ok {
				continue
			}
			sec, ok := numericClaimSeconds(rawVal)
			if !ok {
				continue
			}
			ts := time.Unix(sec, 0)
			extra := ""
			if k == "exp" {
				if time.Now().After(ts) {
					extra = " [已过期]"
				} else {
					extra = " [未过期]"
				}
			}
			timeNotes = append(timeNotes, fmt.Sprintf("%s=%d -> UTC: %s | Local: %s%s",
				k, sec, ts.UTC().Format(time.RFC3339), ts.Local().Format("2006-01-02 15:04:05 -07:00"), extra))
		}
		if len(timeNotes) > 0 {
			b.WriteString("\n--- 时间声明 ---\n")
			b.WriteString(strings.Join(timeNotes, "\n"))
		}
	}
	return b.String(), nil
}

func numericClaimSeconds(v any) (int64, bool) {
	switch n := v.(type) {
	case float64:
		if n <= 0 {
			return 0, false
		}
		if n >= 1e12 {
			return int64(n) / 1000, true
		}
		return int64(n), true
	default:
		return 0, false
	}
}

func decodeBase64Flexible(s string) ([]byte, error) {
	clean := strings.Map(func(r rune) rune {
		if r == ' ' || r == '\t' || r == '\r' || r == '\n' {
			return -1
		}
		return r
	}, s)
	if clean == "" {
		return nil, fmt.Errorf("输入为空")
	}
	// 统一转换 URL-safe 字符并补齐 padding，兼容标准 Base64 与无填充 Base64URL。
	norm := strings.NewReplacer("-", "+", "_", "/").Replace(clean)
	if rem := len(norm) % 4; rem != 0 {
		if rem == 1 {
			return nil, fmt.Errorf("Base64 长度非法（%d）", len(norm))
		}
		norm += strings.Repeat("=", 4-rem)
	}
	return base64.StdEncoding.DecodeString(norm)
}

func decodeHexFlexible(s string) ([]byte, error) {
	t := strings.TrimSpace(s)
	t = strings.TrimPrefix(t, "0x")
	t = strings.TrimPrefix(t, "0X")
	clean := strings.Map(func(r rune) rune {
		switch r {
		case ' ', '\t', '\r', '\n', ':', '-':
			return -1
		default:
			return r
		}
	}, t)
	if clean == "" || len(clean)%2 != 0 {
		return nil, fmt.Errorf("Hex 长度必须为非空偶数")
	}
	return hex.DecodeString(clean)
}

func decodeURLFlexible(s string) (string, error) {
	if u, err := url.QueryUnescape(s); err == nil {
		return u, nil
	}
	return url.PathUnescape(s)
}

func decodeUnicodeEscapes(s string) (string, error) {
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); {
		if s[i] == '\\' && i+5 < len(s) && s[i+1] == 'u' {
			v1, err := strconv.ParseUint(s[i+2:i+6], 16, 16)
			if err == nil {
				r1 := rune(v1)
				if utf16.IsSurrogate(r1) && i+11 < len(s) && s[i+6] == '\\' && s[i+7] == 'u' {
					if v2, err2 := strconv.ParseUint(s[i+8:i+12], 16, 16); err2 == nil {
						r := utf16.DecodeRune(r1, rune(v2))
						b.WriteRune(r)
						i += 12
						continue
					}
				}
				b.WriteRune(r1)
				i += 6
				continue
			}
		}
		if s[i] == '\\' && i+9 < len(s) && s[i+1] == 'U' {
			if v, err := strconv.ParseUint(s[i+2:i+10], 16, 32); err == nil {
				b.WriteRune(rune(v))
				i += 10
				continue
			}
		}
		b.WriteByte(s[i])
		i++
	}
	return b.String(), nil
}

func decodeCompressedInputBytes(input, enc string) ([]byte, error) {
	switch enc {
	case "raw":
		return []byte(input), nil
	case "base64":
		return decodeBase64Flexible(input)
	case "hex":
		return decodeHexFlexible(input)
	case "auto", "":
		if b, err := decodeHexFlexible(input); err == nil && len(b) >= 2 {
			if hasCompressMagic(b) {
				return b, nil
			}
		}
		if b, err := decodeBase64Flexible(input); err == nil && len(b) >= 2 {
			return b, nil
		}
		if b, err := decodeHexFlexible(input); err == nil && len(b) >= 2 {
			return b, nil
		}
		return []byte(input), nil
	default:
		return nil, fmt.Errorf("未知 inputEncoding %q", enc)
	}
}

func hasCompressMagic(b []byte) bool {
	if len(b) < 2 {
		return false
	}
	if b[0] == 0x1f && b[1] == 0x8b {
		return true
	}
	if b[0] == 0x78 && (int(b[0])*256+int(b[1]))%31 == 0 {
		return true
	}
	return false
}

func tryAutoDecompress(b []byte) (string, []byte, bool) {
	if len(b) < 2 {
		return "", nil, false
	}
	if b[0] == 0x1f && b[1] == 0x8b {
		if dec, err := decompressBytes("gzip", b); err == nil {
			return "gzip", dec, true
		}
	}
	if b[0] == 0x78 && (int(b[0])*256+int(b[1]))%31 == 0 {
		if dec, err := decompressBytes("zlib", b); err == nil {
			return "zlib", dec, true
		}
	}
	return "", nil, false
}

func decompressBytes(kind string, data []byte) ([]byte, error) {
	readLimited := func(r io.Reader) ([]byte, error) {
		lr := io.LimitReader(r, decodeMaxDecompressBytes+1)
		out, err := io.ReadAll(lr)
		if err != nil {
			return nil, err
		}
		if len(out) > decodeMaxDecompressBytes {
			return nil, fmt.Errorf("解压结果超过 %d 字节安全上限", decodeMaxDecompressBytes)
		}
		return out, nil
	}
	switch kind {
	case "gzip":
		gr, err := gzip.NewReader(bytes.NewReader(data))
		if err != nil {
			return nil, err
		}
		defer gr.Close()
		return readLimited(gr)
	case "zlib":
		zr, err := zlib.NewReader(bytes.NewReader(data))
		if err != nil {
			return nil, err
		}
		defer zr.Close()
		return readLimited(zr)
	case "deflate":
		// 优先 raw deflate，失败回退 zlib（许多 HTTP 服务端 deflate 实际带 zlib 头）。
		fr := flate.NewReader(bytes.NewReader(data))
		out, err := readLimited(fr)
		_ = fr.Close()
		if err == nil {
			return out, nil
		}
		zr, zerr := zlib.NewReader(bytes.NewReader(data))
		if zerr != nil {
			return nil, err
		}
		defer zr.Close()
		return readLimited(zr)
	default:
		return nil, fmt.Errorf("不支持的解压类型 %q", kind)
	}
}

func isReadableDecoded(b []byte) bool {
	if len(b) == 0 || !utf8.Valid(b) {
		return false
	}
	ctrl := 0
	for _, r := range string(b) {
		if r < 0x20 && r != '\n' && r != '\r' && r != '\t' {
			ctrl++
		}
	}
	return ctrl*10 <= len(b)
}

func prettyJSONOrRaw(b []byte) string {
	trimmed := bytes.TrimSpace(b)
	if len(trimmed) > 0 && (trimmed[0] == '{' || trimmed[0] == '[') && json.Valid(trimmed) {
		var out bytes.Buffer
		if err := json.Indent(&out, trimmed, "", "  "); err == nil {
			return out.String()
		}
	}
	return string(b)
}

func formatDecodedOutput(mode string, data []byte) string {
	var b strings.Builder
	if isReadableDecoded(data) {
		txt := prettyJSONOrRaw(data)
		fmt.Fprintf(&b, "mode=%s | bytes=%d | kind=text\n", mode, len(data))
		if len(txt) > decodeMaxPreviewBytes {
			fmt.Fprintf(&b, "%s\n…（输出超过 %d 字节已截断）", txt[:decodeMaxPreviewBytes], decodeMaxPreviewBytes)
		} else {
			b.WriteString(txt)
		}
		return b.String()
	}
	fmt.Fprintf(&b, "mode=%s | bytes=%d | kind=binary\n", mode, len(data))
	preview := data
	trunc := false
	if len(preview) > 2048 {
		preview = preview[:2048]
		trunc = true
	}
	fmt.Fprintf(&b, "hex: %s", hex.EncodeToString(preview))
	if trunc {
		fmt.Fprintf(&b, "\n…（仅展示前 2048 字节，总计 %d 字节）", len(data))
	}
	return b.String()
}
