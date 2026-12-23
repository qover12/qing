package uisrv

import (
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"qing/core/internal/ai"
	"qing/core/internal/grpcclient"
	"qing/core/internal/proxy"
)

const (
	streamItemTextMaxBytes        = 4 * 1024
	streamBinaryHeadMaxBytes      = 64
	streamSingleFrameDefaultBytes = 32 * 1024
	streamSingleFrameMaxBytes     = 256 * 1024
	protoDecodeMaxBytes           = 16 * 1024 * 1024
)

type streamWSMsg struct {
	Seq         int    `json:"seq"`
	Dir         string `json:"dir"`
	Kind        string `json:"kind"`
	Opcode      int    `json:"opcode,omitempty"`
	Size        int    `json:"size"`
	Text        string `json:"text,omitempty"`
	RawB64      string `json:"rawB64,omitempty"`
	CloseCode   int    `json:"closeCode,omitempty"`
	CloseReason string `json:"closeReason,omitempty"`
	Trunc       bool   `json:"trunc,omitempty"`
	FileOff     int64  `json:"fileOff,omitempty"`
	FileLen     int64  `json:"fileLen,omitempty"`
	Capped      bool   `json:"capped,omitempty"`
	Ts          int64  `json:"ts"`
	Zipped      bool   `json:"zipped,omitempty"`
	Opaque      bool   `json:"opaque,omitempty"`
	Injected    bool   `json:"injected,omitempty"`
	Dropped     bool   `json:"dropped,omitempty"`
}

func isHistorySource(src string) bool {
	return src != "" && src != "live" && !strings.HasPrefix(src, "file:")
}

func matchStreamDirection(dir, filter string) bool {
	if filter == "" || filter == "all" {
		return true
	}
	d := strings.ToLower(strings.TrimSpace(dir))
	switch filter {
	case "send":
		return d == "up" || d == "send" || d == "c2s"
	case "recv":
		return d == "down" || d == "recv" || d == "s2c"
	default:
		return true
	}
}

func capStreamText(s string, rawSize int) string {
	trimmed, cut := trimUTF8Prefix(s, streamItemTextMaxBytes)
	if !cut {
		return s
	}
	orig := len(s)
	if rawSize > orig {
		orig = rawSize
	}
	return fmt.Sprintf("%s…[已截断，原始 %d 字节]", trimmed, orig)
}

func formatBinarySummary(raw []byte, declaredSize int, fallbackHex string) string {
	size := len(raw)
	if declaredSize > size {
		size = declaredSize
	}
	var headHex string
	if len(raw) > 0 {
		h := raw
		if len(h) > streamBinaryHeadMaxBytes {
			h = h[:streamBinaryHeadMaxBytes]
		}
		headHex = hex.EncodeToString(h)
	} else if fallbackHex != "" {
		clean := strings.ReplaceAll(strings.TrimSpace(fallbackHex), " ", "")
		if len(clean) > streamBinaryHeadMaxBytes*2 {
			clean = clean[:streamBinaryHeadMaxBytes*2]
		}
		headHex = clean
	}
	return fmt.Sprintf("[binary, %d bytes, head64hex=%s]", size, headHex)
}

// aiToolGetFlowStream 统一分页读取流式会话或特殊协议报文（WS / SSE / TCP / DNS / CBOR），只读。
func (a *Server) aiToolGetFlowStream() ai.Tool {
	return ai.Tool{
		Name:        "get_flow_stream",
		Description: "分页读取流式会话或特殊协议报文（WebSocket 帧、SSE 事件、原始 TCP 分片、DNS 解析结果、CBOR 解码结果）。支持 live、导入文件标签与历史归档批次；支持 direction / query 过滤与 after 增量游标。读取 WebSocket 单帧完整载荷（突破列表 4KB 文本 / 64B 二进制摘要限制）时传入 seq（配合 offset / maxBytes / encoding）。",
		Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"flowId": map[string]any{
					"type":        "string",
					"description": "会话 id（必填，可从 list_flows / search_flows 获取）。",
				},
				"source": map[string]any{
					"type":        "string",
					"description": "数据源：live（默认）、file:... 或历史批次 id；省略时自动兜底查找。",
				},
				"kind": map[string]any{
					"type":        "string",
					"enum":        []string{"auto", "ws", "sse", "tcp", "dns", "cbor"},
					"description": "协议类型，默认 auto（按 ws -> sse -> tcp -> dns -> cbor 自动识别）。",
				},
				"side": map[string]any{
					"type":        "string",
					"enum":        []string{"req", "resp"},
					"description": "仅 kind=cbor 时生效，指定解码请求体或响应体，默认 resp。",
				},
				"after": map[string]any{
					"type":        "integer",
					"description": "分页游标（跳过前 after 条消息/事件/分片），默认 0。",
				},
				"limit": map[string]any{
					"type":        "integer",
					"description": "单页最多返回条数，默认 50，上限 200。",
				},
				"direction": map[string]any{
					"type":        "string",
					"enum":        []string{"all", "send", "recv"},
					"description": "仅 ws/tcp 生效，按方向过滤，默认 all。",
				},
				"query": map[string]any{
					"type":        "string",
					"description": "可选关键字过滤（大小写不敏感，仅对 ws/sse/tcp 文本负载生效）。",
				},
				"seq": map[string]any{
					"type":        "integer",
					"description": "仅 WebSocket 生效：指定单条消息序号（从 0 起），按需无损读取该帧完整内容（支持超大落盘帧与完整二进制帧）。",
				},
				"offset": map[string]any{
					"type":        "integer",
					"description": "仅传 seq 时生效：从该字节偏移开始续读，默认 0。",
				},
				"maxBytes": map[string]any{
					"type":        "integer",
					"description": "仅传 seq 时生效：单次最多读取原始字节数，默认 32768（32KB），上限 262144（256KB）。",
				},
				"encoding": map[string]any{
					"type":        "string",
					"enum":        []string{"auto", "utf8", "hex", "base64"},
					"description": "仅传 seq 时生效：输出编码格式，默认 auto（可读文本按 utf8，二进制/压缩帧按 hex）。",
				},
			},
			"required": []string{"flowId"},
		},
		Run: func(ctx context.Context, args json.RawMessage) (string, error) {
			var in struct {
				FlowID    string `json:"flowId"`
				Source    string `json:"source"`
				Kind      string `json:"kind"`
				Side      string `json:"side"`
				After     int    `json:"after"`
				Limit     int    `json:"limit"`
				Direction string `json:"direction"`
				Query     string `json:"query"`
				Seq       *int   `json:"seq"`
				Offset    int64  `json:"offset"`
				MaxBytes  int    `json:"maxBytes"`
				Encoding  string `json:"encoding"`
			}
			if err := json.Unmarshal(args, &in); err != nil {
				return "", fmt.Errorf("参数解析失败: %v", err)
			}
			f, resolvedSrc, err := a.resolveFlowByIDAndSource(in.FlowID, in.Source)
			if err != nil {
				return "", err
			}

			kind := strings.ToLower(strings.TrimSpace(in.Kind))
			if kind == "" {
				kind = "auto"
			}
			switch kind {
			case "auto", "ws", "sse", "tcp", "dns", "cbor":
			default:
				return "", fmt.Errorf("未知 kind %q（可选：auto | ws | sse | tcp | dns | cbor）", kind)
			}

			dir := strings.ToLower(strings.TrimSpace(in.Direction))
			if dir == "" {
				dir = "all"
			}
			switch dir {
			case "all", "send", "recv":
			default:
				return "", fmt.Errorf("未知 direction %q（可选：all | send | recv）", dir)
			}

			after := in.After
			if after < 0 {
				after = 0
			}
			limit := in.Limit
			if limit <= 0 {
				limit = 50
			}
			if limit > 200 {
				limit = 200
			}
			side := strings.ToLower(strings.TrimSpace(in.Side))
			if side != "req" {
				side = "resp"
			}
			qLower := strings.ToLower(strings.TrimSpace(in.Query))

			if kind == "auto" {
				detected := a.detectFlowStreamKind(f, resolvedSrc)
				if detected == "" {
					return "", fmt.Errorf("会话 %s 不含 WS / SSE / TCP / DNS / CBOR 流式或特殊协议数据，请改用 get_flow 或 get_raw 查看", f.ID)
				}
				kind = detected
			}

			switch kind {
			case "ws":
				if in.Seq != nil {
					return a.renderFlowStreamWSMsg(f, resolvedSrc, *in.Seq, in.Offset, in.MaxBytes, in.Encoding)
				}
				return a.renderFlowStreamWS(f, resolvedSrc, after, limit, dir, qLower)
			case "sse":
				if in.Seq != nil {
					return "", fmt.Errorf("seq 参数仅支持 WebSocket（kind=ws）单帧读取")
				}
				return a.renderFlowStreamSSE(f, resolvedSrc, after, limit, qLower)
			case "tcp":
				if in.Seq != nil {
					return "", fmt.Errorf("seq 参数仅支持 WebSocket（kind=ws）单帧读取")
				}
				return a.renderFlowStreamTCP(f, resolvedSrc, after, limit, dir, qLower)
			case "dns":
				return a.renderFlowStreamDNS(f, resolvedSrc)
			case "cbor":
				return a.renderFlowStreamCBOR(f, resolvedSrc, side)
			default:
				return "", fmt.Errorf("不支持的协议类型: %s", kind)
			}
		},
	}
}

func (a *Server) detectFlowStreamKind(f *proxy.Flow, source string) string {
	if f == nil {
		return ""
	}
	if f.IsWebSocket || f.WS != nil {
		return "ws"
	}
	if isHistorySource(source) && a.hist != nil {
		if _, err := a.hist.WS(source, f.ID); err == nil {
			return "ws"
		}
	}
	if f.IsSSE || f.SSE != nil || strings.Contains(strings.ToLower(respMIME(f)), "text/event-stream") {
		return "sse"
	}
	if isHistorySource(source) && a.hist != nil {
		if _, err := a.hist.SSE(source, f.ID); err == nil {
			return "sse"
		}
	}
	if f.TCP != nil || f.TCPChunkCount > 0 || strings.EqualFold(f.Scheme, "tcp") || strings.EqualFold(f.Protocol, "tcp") || (f.AppProto != "" && !strings.EqualFold(f.AppProto, "dns")) {
		return "tcp"
	}
	if isHistorySource(source) && a.hist != nil {
		if _, err := a.hist.TCP(source, f.ID); err == nil {
			return "tcp"
		}
	}
	if isFlowDNS(f) {
		return "dns"
	}
	if strings.Contains(strings.ToLower(respMIME(f)), "cbor") || strings.Contains(strings.ToLower(reqMIME(f)), "cbor") {
		return "cbor"
	}
	return ""
}

func (a *Server) loadWSMessages(f *proxy.Flow, source string) (msgs []streamWSMsg, open bool, total, dropped int, err error) {
	if f.WS != nil {
		rawMsgs, isOpen, tot, drop := f.SnapshotWS(0)
		b, merr := json.Marshal(rawMsgs)
		if merr != nil {
			return nil, false, 0, 0, merr
		}
		var out []streamWSMsg
		if uerr := json.Unmarshal(b, &out); uerr != nil {
			return nil, false, 0, 0, uerr
		}
		return out, isOpen, tot, drop, nil
	}
	if isHistorySource(source) && a.hist != nil {
		raw, herr := a.hist.WS(source, f.ID)
		if herr == nil && len(raw) > 0 {
			var snap struct {
				Messages []streamWSMsg `json:"messages"`
				Open     bool          `json:"open"`
				Total    int           `json:"total"`
				Dropped  int           `json:"dropped"`
			}
			if uerr := json.Unmarshal(raw, &snap); uerr != nil {
				return nil, false, 0, 0, fmt.Errorf("解析历史 WS 快照失败: %v", uerr)
			}
			tot := snap.Total
			if tot < len(snap.Messages) {
				tot = len(snap.Messages)
			}
			return snap.Messages, snap.Open, tot, snap.Dropped, nil
		}
	}
	if f.IsWebSocket {
		return nil, false, 0, 0, fmt.Errorf("会话 %s 没有可用的 WebSocket 帧数据（历史快照或导入文件未保留实时 WS 帧）", f.ID)
	}
	return nil, false, 0, 0, fmt.Errorf("会话 %s 不是 WebSocket 会话（无 WS 实时流数据）", f.ID)
}

func (a *Server) renderFlowStreamWS(f *proxy.Flow, source string, after, limit int, dir, qLower string) (string, error) {
	msgs, open, _, dropped, err := a.loadWSMessages(f, source)
	if err != nil {
		return "", err
	}
	filtered := make([]streamWSMsg, 0, len(msgs))
	for _, m := range msgs {
		if !matchStreamDirection(m.Dir, dir) {
			continue
		}
		if qLower != "" {
			if !strings.Contains(strings.ToLower(m.Text), qLower) && !strings.Contains(strings.ToLower(m.CloseReason), qLower) {
				continue
			}
		}
		filtered = append(filtered, m)
	}
	total := len(filtered)
	var b strings.Builder
	if after >= total {
		fmt.Fprintf(&b, "kind=ws | open=%v | total=%d | dropped=%d | returned=0 | nextAfter=%d\n已到末尾（total=%d）\n",
			open, total, dropped, total, total)
		return b.String(), nil
	}
	end := after + limit
	if end > total {
		end = total
	}
	page := filtered[after:end]
	fmt.Fprintf(&b, "kind=ws | open=%v | total=%d | dropped=%d | returned=%d | nextAfter=%d\n",
		open, total, dropped, len(page), end)
	for _, m := range page {
		dirLabel := m.Dir
		if dirLabel == "up" {
			dirLabel = "send(up)"
		} else if dirLabel == "down" {
			dirLabel = "recv(down)"
		}
		ts := ""
		if m.Ts > 0 {
			ts = time.UnixMilli(m.Ts).Format("15:04:05.000")
		}
		var payload string
		needFullHint := false
		if m.Kind == "binary" || m.Opaque {
			var raw []byte
			if m.RawB64 != "" {
				raw, _ = base64.StdEncoding.DecodeString(m.RawB64)
			} else if m.Text != "" {
				raw = []byte(m.Text)
			}
			payload = formatBinarySummary(raw, m.Size, "")
			if m.Size > 0 {
				needFullHint = true
			}
		} else if m.Kind == "close" {
			payload = fmt.Sprintf("close(code=%d, reason=%q)", m.CloseCode, m.CloseReason)
		} else {
			payload = capStreamText(m.Text, m.Size)
			if m.Trunc || len(m.Text) > streamItemTextMaxBytes || m.Size > streamItemTextMaxBytes {
				needFullHint = true
			}
		}
		if needFullHint {
			payload += fmt.Sprintf("（完整内容请传 seq=%d 读取）", m.Seq)
		}
		fmt.Fprintf(&b, "#%d [%s] %s (%s, %dB) %s\n", m.Seq, dirLabel, m.Kind, ts, m.Size, payload)
	}
	if end < total {
		fmt.Fprintf(&b, "\n…（还有 %d 条未返回，续读请传 after=%d）\n", total-end, end)
	}
	return b.String(), nil
}

// renderFlowStreamWSMsg 按序号无损分段读取单条 WebSocket 帧完整载荷（兼容 live 日志、历史归档日志与内存 RawB64/Text）。
func (a *Server) renderFlowStreamWSMsg(f *proxy.Flow, source string, seq int, offset int64, maxBytes int, encoding string) (string, error) {
	if seq < 0 {
		return "", fmt.Errorf("seq 不能为负数: %d", seq)
	}
	if offset < 0 {
		offset = 0
	}
	if maxBytes <= 0 {
		maxBytes = streamSingleFrameDefaultBytes
	}
	if maxBytes > streamSingleFrameMaxBytes {
		maxBytes = streamSingleFrameMaxBytes
	}
	enc := strings.ToLower(strings.TrimSpace(encoding))
	if enc == "" {
		enc = "auto"
	}
	switch enc {
	case "auto", "utf8", "hex", "base64":
	default:
		return "", fmt.Errorf("未知 encoding %q（可选：auto | utf8 | hex | base64）", encoding)
	}

	var (
		msg     streamWSMsg
		found   bool
		logPath string
	)
	if f.WS != nil {
		if rawMsg, ok := f.WSMessageBySeq(seq); ok {
			b, err := json.Marshal(rawMsg)
			if err != nil {
				return "", err
			}
			if err := json.Unmarshal(b, &msg); err != nil {
				return "", err
			}
			found = true
			if msg.FileLen > 0 && a.srv != nil {
				if p, ok := a.srv.WSLogFilePath(f.ID); ok {
					logPath = p
				}
			}
		}
	}
	if !found && isHistorySource(source) && a.hist != nil {
		msgs, _, _, _, err := a.loadWSMessages(f, source)
		if err != nil {
			return "", err
		}
		for _, m := range msgs {
			if m.Seq == seq {
				msg = m
				found = true
				break
			}
		}
		if found && msg.FileLen > 0 {
			if p, ok := a.hist.WSLogPath(source, f.ID); ok {
				logPath = p
			}
		}
	}
	if !found {
		return "", fmt.Errorf("未找到会话 %s 的 WebSocket 帧 seq=%d", f.ID, seq)
	}

	var (
		chunk       []byte
		totalBytes  int64
		logFallback bool
	)
	if msg.FileLen > 0 && logPath != "" {
		fh, err := os.Open(logPath)
		if err == nil {
			defer fh.Close()
			totalBytes = msg.FileLen
			if offset < totalBytes {
				sec := io.NewSectionReader(fh, msg.FileOff+offset, totalBytes-offset)
				chunk, err = io.ReadAll(io.LimitReader(sec, int64(maxBytes)))
				if err != nil {
					return "", fmt.Errorf("读取 WS 日志分段失败: %v", err)
				}
			}
		} else {
			logFallback = true
		}
	}
	if totalBytes == 0 && (msg.FileLen <= 0 || logPath == "" || logFallback) {
		var raw []byte
		if msg.RawB64 != "" {
			if dec, err := base64.StdEncoding.DecodeString(msg.RawB64); err == nil {
				raw = dec
			}
		}
		if raw == nil {
			raw = []byte(msg.Text)
		}
		totalBytes = int64(len(raw))
		if offset < totalBytes {
			end := offset + int64(maxBytes)
			if end > totalBytes {
				end = totalBytes
			}
			chunk = raw[offset:end]
		}
		if msg.FileLen > 0 {
			logFallback = true
		}
	}

	effEnc := enc
	if effEnc == "auto" {
		if msg.Kind != "binary" && !msg.Opaque && utf8.Valid(chunk) {
			effEnc = "utf8"
		} else {
			effEnc = "hex"
		}
	}

	dirLabel := msg.Dir
	if dirLabel == "up" {
		dirLabel = "send(up)"
	} else if dirLabel == "down" {
		dirLabel = "recv(down)"
	}
	var b strings.Builder
	fmt.Fprintf(&b, "kind=ws_msg | seq=%d | dir=%s | msgKind=%s | opcode=%d | size=%d | totalBytes=%d | offset=%d | returned=%d | encoding=%s",
		msg.Seq, dirLabel, msg.Kind, msg.Opcode, msg.Size, totalBytes, offset, len(chunk), effEnc)
	if msg.Ts > 0 {
		fmt.Fprintf(&b, " | ts=%s", time.UnixMilli(msg.Ts).Format("15:04:05.000"))
	}
	if msg.Zipped {
		b.WriteString(" | zipped=true")
	}
	if msg.Opaque {
		b.WriteString(" | opaque=true")
	}
	if msg.Capped {
		b.WriteString(" | capped=true")
	}
	if msg.Kind == "close" {
		fmt.Fprintf(&b, " | closeCode=%d | closeReason=%q", msg.CloseCode, msg.CloseReason)
	}
	b.WriteByte('\n')
	if logFallback {
		b.WriteString("（提示：磁盘消息日志已清理或不可用，当前仅返回内存保留的预览片段）\n")
	}
	if offset >= totalBytes {
		fmt.Fprintf(&b, "已到该帧末尾（totalBytes=%d）\n", totalBytes)
		return b.String(), nil
	}

	switch effEnc {
	case "utf8":
		b.WriteString(strings.ToValidUTF8(string(chunk), "\uFFFD"))
	case "hex":
		b.WriteString(hex.EncodeToString(chunk))
	case "base64":
		b.WriteString(base64.StdEncoding.EncodeToString(chunk))
	}
	b.WriteByte('\n')

	nextOffset := offset + int64(len(chunk))
	if nextOffset < totalBytes {
		fmt.Fprintf(&b, "\n…（剩余 %d 字节未返回，续读请传 seq=%d, offset=%d）\n", totalBytes-nextOffset, msg.Seq, nextOffset)
	}
	if enc == "auto" && effEnc == "hex" {
		b.WriteString("（提示：如需 Base64 形式可传 encoding=\"base64\"，或交由 decode_data / decode_protobuf 进一步解码）\n")
	}
	return b.String(), nil
}

func (a *Server) loadSSEEvents(f *proxy.Flow, source string) (events []proxy.SSEEvent, open bool, total, dropped int, err error) {
	if f.SSE != nil {
		evs, isOpen, tot, drop := f.SnapshotSSE(0)
		return evs, isOpen, tot, drop, nil
	}
	if isHistorySource(source) && a.hist != nil {
		if raw, herr := a.hist.SSE(source, f.ID); herr == nil && len(raw) > 0 {
			var snap struct {
				Events  []proxy.SSEEvent `json:"events"`
				Open    bool             `json:"open"`
				Total   int              `json:"total"`
				Dropped int              `json:"dropped"`
			}
			if uerr := json.Unmarshal(raw, &snap); uerr != nil {
				return nil, false, 0, 0, fmt.Errorf("解析历史 SSE 快照失败: %v", uerr)
			}
			tot := snap.Total
			if tot < len(snap.Events) {
				tot = len(snap.Events)
			}
			return snap.Events, snap.Open, tot, snap.Dropped, nil
		}
	}
	// 回落解析文本响应体（兼容旧历史批次 / 导入文件标签 / 已结束 SSE 会话）
	if f.IsSSE || strings.Contains(strings.ToLower(respMIME(f)), "text/event-stream") {
		raw, _, rerr := a.readFlowBodyBytes(f, source, "resp", true)
		if rerr == nil && len(raw) > 0 {
			evs := proxy.ParseSSEBody(string(raw))
			return evs, false, len(evs), 0, nil
		}
		return []proxy.SSEEvent{}, false, 0, 0, nil
	}
	return nil, false, 0, 0, fmt.Errorf("会话 %s 不是 SSE 会话（无 text/event-stream 事件数据）", f.ID)
}

func (a *Server) renderFlowStreamSSE(f *proxy.Flow, source string, after, limit int, qLower string) (string, error) {
	events, open, _, dropped, err := a.loadSSEEvents(f, source)
	if err != nil {
		return "", err
	}
	filtered := make([]proxy.SSEEvent, 0, len(events))
	for _, ev := range events {
		if qLower != "" {
			if !strings.Contains(strings.ToLower(ev.Data), qLower) &&
				!strings.Contains(strings.ToLower(ev.Event), qLower) &&
				!strings.Contains(strings.ToLower(ev.ID), qLower) {
				continue
			}
		}
		filtered = append(filtered, ev)
	}
	total := len(filtered)
	var b strings.Builder
	if after >= total {
		fmt.Fprintf(&b, "kind=sse | open=%v | total=%d | dropped=%d | returned=0 | nextAfter=%d\n已到末尾（total=%d）\n",
			open, total, dropped, total, total)
		return b.String(), nil
	}
	end := after + limit
	if end > total {
		end = total
	}
	page := filtered[after:end]
	fmt.Fprintf(&b, "kind=sse | open=%v | total=%d | dropped=%d | returned=%d | nextAfter=%d\n",
		open, total, dropped, len(page), end)
	for _, ev := range page {
		evName := ev.Event
		if evName == "" {
			evName = "message"
		}
		idPart := ""
		if ev.ID != "" {
			idPart = " id=" + ev.ID
		}
		fmt.Fprintf(&b, "#%d event=%s%s (%dB): %s\n", ev.Seq, evName, idPart, ev.Size, capStreamText(ev.Data, ev.Size))
	}
	if end < total {
		fmt.Fprintf(&b, "\n…（还有 %d 条未返回，续读请传 after=%d）\n", total-end, end)
	}
	return b.String(), nil
}

func (a *Server) loadTCPChunks(f *proxy.Flow, source string) (chunks []proxy.TCPChunk, open bool, total, dropped int, appProto, appSummary string, err error) {
	if f.TCP != nil {
		cs, isOpen, tot, drop, proto, sum := f.SnapshotTCP(0)
		return cs, isOpen, tot, drop, proto, sum, nil
	}
	if isHistorySource(source) && a.hist != nil {
		if raw, herr := a.hist.TCP(source, f.ID); herr == nil && len(raw) > 0 {
			var snap struct {
				Chunks     []proxy.TCPChunk `json:"chunks"`
				Open       bool             `json:"open"`
				Total      int              `json:"total"`
				Dropped    int              `json:"dropped"`
				AppProto   string           `json:"appProto"`
				AppSummary string           `json:"appSummary"`
			}
			if uerr := json.Unmarshal(raw, &snap); uerr != nil {
				return nil, false, 0, 0, "", "", fmt.Errorf("解析历史 TCP 快照失败: %v", uerr)
			}
			tot := snap.Total
			if tot < len(snap.Chunks) {
				tot = len(snap.Chunks)
			}
			if snap.AppProto == "" {
				snap.AppProto = f.AppProto
			}
			return snap.Chunks, snap.Open, tot, snap.Dropped, snap.AppProto, snap.AppSummary, nil
		}
	}
	if f.TCPChunkCount > 0 || strings.EqualFold(f.Scheme, "tcp") || strings.EqualFold(f.Protocol, "tcp") {
		return nil, false, 0, 0, f.AppProto, "", fmt.Errorf("会话 %s 没有可用的 TCP 实时分片数据（历史快照未保留 TCP 分片）", f.ID)
	}
	return nil, false, 0, 0, "", "", fmt.Errorf("会话 %s 不是原始 TCP 会话（无 TCP 分片数据）", f.ID)
}

func (a *Server) renderFlowStreamTCP(f *proxy.Flow, source string, after, limit int, dir, qLower string) (string, error) {
	chunks, open, _, dropped, appProto, appSummary, err := a.loadTCPChunks(f, source)
	if err != nil {
		return "", err
	}
	filtered := make([]proxy.TCPChunk, 0, len(chunks))
	for _, c := range chunks {
		if !matchStreamDirection(c.Dir, dir) {
			continue
		}
		if qLower != "" {
			if !strings.Contains(strings.ToLower(c.Text), qLower) && !strings.Contains(strings.ToLower(c.Summary), qLower) {
				continue
			}
		}
		filtered = append(filtered, c)
	}
	total := len(filtered)
	var b strings.Builder
	protoExtra := ""
	if appProto != "" {
		protoExtra = " | appProto=" + appProto
	}
	if appSummary != "" {
		protoExtra += " (" + appSummary + ")"
	}
	if after >= total {
		fmt.Fprintf(&b, "kind=tcp%s | open=%v | total=%d | dropped=%d | returned=0 | nextAfter=%d\n已到末尾（total=%d）\n",
			protoExtra, open, total, dropped, total, total)
		return b.String(), nil
	}
	end := after + limit
	if end > total {
		end = total
	}
	page := filtered[after:end]
	fmt.Fprintf(&b, "kind=tcp%s | open=%v | total=%d | dropped=%d | returned=%d | nextAfter=%d\n",
		protoExtra, open, total, dropped, len(page), end)
	for _, c := range page {
		dirLabel := c.Dir
		if dirLabel == "up" {
			dirLabel = "send(up)"
		} else if dirLabel == "down" {
			dirLabel = "recv(down)"
		}
		var payload string
		if c.Text != "" {
			payload = capStreamText(c.Text, c.Size)
		} else {
			var raw []byte
			if c.B64 != "" {
				raw, _ = base64.StdEncoding.DecodeString(c.B64)
			}
			payload = formatBinarySummary(raw, c.Size, c.Hex)
		}
		if c.Summary != "" {
			fmt.Fprintf(&b, "#%d [%s] (%dB) {%s} %s\n", c.Seq, dirLabel, c.Size, c.Summary, payload)
		} else {
			fmt.Fprintf(&b, "#%d [%s] (%dB) %s\n", c.Seq, dirLabel, c.Size, payload)
		}
	}
	if end < total {
		fmt.Fprintf(&b, "\n…（还有 %d 条未返回，续读请传 after=%d）\n", total-end, end)
	}
	return b.String(), nil
}

func (a *Server) renderFlowStreamDNS(f *proxy.Flow, source string) (string, error) {
	reqRaw, _, _ := a.readFlowBodyBytes(f, source, "req", false)
	respRaw, _, _ := a.readFlowBodyBytes(f, source, "resp", false)
	if len(reqRaw) == 0 {
		if qBytes, ok := proxy.ExtractDoHQueryParam(f.URL); ok {
			reqRaw = qBytes
		}
	}
	if len(reqRaw) == 0 && len(respRaw) == 0 {
		return "", fmt.Errorf("会话 %s 不含可解析的 DNS 请求或响应字节", f.ID)
	}
	isTCP := strings.EqualFold(f.Scheme, "tcp")
	res := proxy.DecodeFlowDNS(reqRaw, respRaw, isTCP)
	if res == nil || (res.Query == nil && res.Response == nil) {
		errMsg := "非有效 DNS 报文"
		if res != nil && res.Error != "" {
			errMsg = res.Error
		}
		return "", fmt.Errorf("DNS 解析失败: %s", errMsg)
	}
	data, err := json.MarshalIndent(res, "", "  ")
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("kind=dns | open=false | total=1 | dropped=0 | returned=1 | nextAfter=1\n%s", string(data)), nil
}

func (a *Server) renderFlowStreamCBOR(f *proxy.Flow, source, side string) (string, error) {
	raw, _, err := a.readFlowBodyBytes(f, source, side, true)
	if err != nil {
		return "", err
	}
	if len(raw) == 0 {
		return "", fmt.Errorf("会话 %s 的 %s 正文为空，无法执行 CBOR 解码", f.ID, side)
	}
	val, err := proxy.DecodeCBOR(raw)
	if err != nil {
		return "", fmt.Errorf("CBOR 解码失败: %v", err)
	}
	data, err := json.MarshalIndent(val, "", "  ")
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("kind=cbor | side=%s | open=false | total=1 | dropped=0 | returned=1 | nextAfter=1\n%s", side, string(data)), nil
}

// aiToolDecodeProtobuf 解码 Protobuf / gRPC / gRPC-Web 报文（支持会话回源或裸 Hex/Base64），只读。
func (a *Server) aiToolDecodeProtobuf() ai.Tool {
	return ai.Tool{
		Name:        "decode_protobuf",
		Description: "解码 Protobuf / gRPC / gRPC-Web 报文（支持按 flowId 读取会话正文，或直接传入 rawHex / rawB64，三选一互斥）。有匹配 Schema 时按字段名还原，无 Schema 时自动降级为 raw_wire 字段号结构。",
		Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"flowId": map[string]any{
					"type":        "string",
					"description": "会话 id（与 rawHex / rawB64 三选一）。",
				},
				"source": map[string]any{
					"type":        "string",
					"description": "配合 flowId 使用的数据源：live（默认）、file:... 或历史批次 id。",
				},
				"side": map[string]any{
					"type":        "string",
					"enum":        []string{"req", "resp"},
					"description": "配合 flowId 使用，指定解码请求体还是响应体，默认 resp。",
				},
				"rawHex": map[string]any{
					"type":        "string",
					"description": "裸十六进制字节串（自动忽略空白、冒号、连字符；与 flowId / rawB64 三选一）。",
				},
				"rawB64": map[string]any{
					"type":        "string",
					"description": "裸 Base64 字节串（与 flowId / rawHex 三选一）。",
				},
				"message": map[string]any{
					"type":        "string",
					"description": "可选，显式指定 Protobuf Message 全名（如 pkg.UserResp）；不传则按 host/path 自动匹配。",
				},
				"format": map[string]any{
					"type":        "string",
					"enum":        []string{"auto", "raw", "grpc", "grpc-web", "grpc-web-text"},
					"description": "封装格式，默认 auto。",
				},
				"contentType": map[string]any{
					"type":        "string",
					"description": "裸字节模式可选补充 Content-Type（如 application/grpc）。",
				},
				"grpcEncoding": map[string]any{
					"type":        "string",
					"description": "裸字节模式可选补充 grpc-encoding（如 gzip）。",
				},
				"host": map[string]any{
					"type":        "string",
					"description": "裸字节模式可选补充 host，用于自动匹配 Schema 规则。",
				},
				"path": map[string]any{
					"type":        "string",
					"description": "裸字节模式可选补充 path（如 /pkg.Svc/Method），用于自动匹配 Schema。",
				},
			},
			"required": []string{},
		},
		Run: func(ctx context.Context, args json.RawMessage) (string, error) {
			var in struct {
				FlowID       string `json:"flowId"`
				Source       string `json:"source"`
				Side         string `json:"side"`
				RawHex       string `json:"rawHex"`
				RawB64       string `json:"rawB64"`
				Message      string `json:"message"`
				Format       string `json:"format"`
				ContentType  string `json:"contentType"`
				GRPCEncoding string `json:"grpcEncoding"`
				Host         string `json:"host"`
				Path         string `json:"path"`
			}
			if err := json.Unmarshal(args, &in); err != nil {
				return "", fmt.Errorf("参数解析失败: %v", err)
			}

			hasFlow := strings.TrimSpace(in.FlowID) != ""
			hasHex := strings.TrimSpace(in.RawHex) != ""
			hasB64 := strings.TrimSpace(in.RawB64) != ""
			srcCount := 0
			if hasFlow {
				srcCount++
			}
			if hasHex {
				srcCount++
			}
			if hasB64 {
				srcCount++
			}
			if srcCount == 0 {
				return "", fmt.Errorf("请提供 flowId、rawHex 或 rawB64 之一")
			}
			if srcCount > 1 {
				return "", fmt.Errorf("flowId / rawHex / rawB64 只能提供一个")
			}

			fmtName := strings.ToLower(strings.TrimSpace(in.Format))
			if fmtName == "" {
				fmtName = "auto"
			}
			switch fmtName {
			case "auto", "raw", "grpc", "grpc-web", "grpc-web-text":
			default:
				return "", fmt.Errorf("未知 format %q（可选：auto | raw | grpc | grpc-web | grpc-web-text）", fmtName)
			}

			side := strings.ToLower(strings.TrimSpace(in.Side))
			if side != "req" {
				side = "resp"
			}

			// 显式指定了 message 时，先校验注册表中是否存在，避免静默降级误导模型
			explicitMsg := strings.TrimSpace(in.Message)
			if explicitMsg != "" && a.srv != nil {
				reg := a.srv.ProtoRegistry()
				found := false
				for _, m := range reg.Status().Messages {
					if m == explicitMsg {
						found = true
						break
					}
				}
				if !found {
					return "", fmt.Errorf("未在已加载的 Protobuf Schema 中找到消息类型 %q，请先调用 proto_schema(action=\"list\") 查看可用类型", explicitMsg)
				}
			}

			req := protoDecodeReq{
				FlowID:       strings.TrimSpace(in.FlowID),
				Source:       strings.TrimSpace(in.Source),
				Side:         side,
				Message:      explicitMsg,
				Format:       fmtName,
				ContentType:  strings.TrimSpace(in.ContentType),
				GRPCEncoding: strings.TrimSpace(in.GRPCEncoding),
				Host:         strings.TrimSpace(in.Host),
				Path:         strings.TrimSpace(in.Path),
				OmitMessages: true,
			}

			var raw []byte
			var flowTrailers [][2]string
			var grpcStatus, grpcMessage string

			if hasHex {
				cleaned := strings.Map(func(r rune) rune {
					if r == ' ' || r == '\t' || r == '\r' || r == '\n' || r == ':' || r == '-' {
						return -1
					}
					return r
				}, in.RawHex)
				if len(cleaned) > protoDecodeMaxBytes*2 {
					return "", fmt.Errorf("rawHex 超过 16MB 体积上限")
				}
				b, err := hex.DecodeString(cleaned)
				if err != nil {
					return "", fmt.Errorf("rawHex 解码失败: %v", err)
				}
				raw = b
			} else if hasB64 {
				cleaned := strings.Map(func(r rune) rune {
					if r == ' ' || r == '\t' || r == '\r' || r == '\n' {
						return -1
					}
					return r
				}, in.RawB64)
				if len(cleaned) > (protoDecodeMaxBytes*4)/3+16 {
					return "", fmt.Errorf("rawB64 超过 16MB 体积上限")
				}
				b, err := base64.StdEncoding.DecodeString(cleaned)
				if err != nil {
					return "", fmt.Errorf("rawB64 解码失败: %v", err)
				}
				raw = b
			} else {
				f, resolvedSrc, err := a.resolveFlowByIDAndSource(in.FlowID, in.Source)
				if err != nil {
					return "", err
				}
				if req.Host == "" {
					req.Host = f.Host
				}
				if req.Path == "" {
					req.Path = f.Path
				}
				if side == "req" {
					if req.ContentType == "" {
						req.ContentType = headerValue(f.ReqHeaders, "Content-Type")
					}
					if req.GRPCEncoding == "" {
						req.GRPCEncoding = headerValue(f.ReqHeaders, "Grpc-Encoding")
					}
					flowTrailers = f.ReqTrailers
				} else {
					if req.ContentType == "" {
						req.ContentType = f.RespContentType
						if req.ContentType == "" {
							req.ContentType = headerValue(f.RespHeaders, "Content-Type")
						}
					}
					if req.GRPCEncoding == "" {
						req.GRPCEncoding = headerValue(f.RespHeaders, "Grpc-Encoding")
					}
					flowTrailers = f.RespTrailers
					grpcStatus, grpcMessage = proxy.ExtractGRPCStatus(f.RespTrailers, f.RespHeaders)
				}
				// 检查 16MB 防线
				if p := a.flowSpoolPath(f, resolvedSrc, side); p != "" {
					if st, serr := os.Stat(p); serr == nil && st.Size() > protoDecodeMaxBytes {
						return "", fmt.Errorf("会话 %s 的 %s 正文大小 %s 超过 16MB 解码上限", f.ID, side, humanBytes(st.Size()))
					}
				}
				// gRPC/gRPC-Web 由帧级 grpc-encoding 解压，保持原始字节；
				// 非 gRPC 的普通 HTTP Protobuf 若含 HTTP Content-Encoding（如 gzip/br/zstd）则先按 HTTP 层解压。
				isGRPCFmt := fmtName == "grpc" || fmtName == "grpc-web" || fmtName == "grpc-web-text" ||
					(fmtName == "auto" && (proxy.IsGRPCContentType(req.ContentType) || f.IsGRPC))
				httpEnc := headerValue(f.RespHeaders, "Content-Encoding")
				if side == "req" {
					httpEnc = headerValue(f.ReqHeaders, "Content-Encoding")
				}
				needHTTPDecode := !isGRPCFmt && strings.TrimSpace(httpEnc) != ""
				b, _, rerr := a.readFlowBodyBytes(f, resolvedSrc, side, needHTTPDecode)
				if rerr != nil {
					return "", rerr
				}
				if len(b) > protoDecodeMaxBytes {
					return "", fmt.Errorf("会话 %s 的 %s 正文超过 16MB 解码上限", f.ID, side)
				}
				raw = b
				if len(raw) == 0 {
					return "", fmt.Errorf("会话 %s 的 %s 正文为空", f.ID, side)
				}
			}

			if len(raw) > protoDecodeMaxBytes {
				return "", fmt.Errorf("输入数据超过 16MB 体积上限")
			}

			res, err := a.decodeProtoPayload(raw, req, flowTrailers, grpcStatus, grpcMessage)
			if err != nil {
				// 尽可能保留响应头/Trailers 中的 grpcStatus/grpcMessage
				if res != nil && (res.GRPCStatus != "" || res.GRPCMessage != "") {
					return "", fmt.Errorf("Protobuf/gRPC 解码失败: %v（grpcStatus=%s %s, grpcMessage=%q）",
						err, res.GRPCStatus, res.GRPCStatusName, res.GRPCMessage)
				}
				return "", fmt.Errorf("Protobuf/gRPC 解码失败: %v", err)
			}

			mode := "raw_wire"
			messageName := ""
			for _, fr := range res.Decoded.Frames {
				if fr.SchemaMatched {
					mode = "schema"
					if messageName == "" {
						messageName = fr.MessageType
					}
				}
			}

			payload := map[string]any{
				"mode":          mode,
				"matchedBy":     res.Decoded.MatchedBy,
				"messageName":   messageName,
				"isGrpc":        res.Decoded.IsGRPC,
				"isGrpcWeb":     res.Decoded.IsGRPCWeb,
				"isGrpcWebText": res.Decoded.IsGRPCWebText,
				"grpcEncoding":  res.Decoded.GRPCEncoding,
				"grpcStatus":    res.GRPCStatus,
				"grpcMessage":   res.GRPCMessage,
				"rawSize":       res.RawSize,
				"frames":        res.Decoded.Frames,
			}
			if res.GRPCStatusName != "" {
				payload["grpcStatusName"] = res.GRPCStatusName
			}
			if len(res.Trailers) > 0 {
				payload["trailers"] = res.Trailers
			}
			if res.Decoded.Warning != "" {
				payload["warning"] = res.Decoded.Warning
			}
			if mode == "raw_wire" && explicitMsg == "" {
				payload["hint"] = "当前未命中 .proto Schema，已自动降级为 raw_wire 字段号视图；可调用 proto_schema(action=\"fetch_reflection\") 拉取服务端 Schema 后重解。"
			}
			data, err := json.MarshalIndent(payload, "", "  ")
			if err != nil {
				return "", err
			}
			return string(data), nil
		},
	}
}

// aiToolProtoSchema 查询已加载 Protobuf Schema / 反射缓存、匹配规则、生成示例或在线拉取 gRPC Reflection。
func (a *Server) aiToolProtoSchema() ai.Tool {
	return ai.Tool{
		Name:        "proto_schema",
		Description: "查询当前已加载的 Protobuf Schema 与反射缓存、按 host/path 匹配消息类型、生成示例 JSON，或向目标 gRPC 服务在线拉取 Server Reflection Schema。list/match/sample 为只读；fetch_reflection 会发外网请求并落盘缓存。",
		Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"action": map[string]any{
					"type":        "string",
					"enum":        []string{"list", "match", "sample", "fetch_reflection"},
					"description": "操作类型：list 查看已加载 Schema 与反射缓存；match 按 host/path 匹配消息类型；sample 生成示例 JSON；fetch_reflection 在线拉取 gRPC 反射 Schema。",
				},
				"host": map[string]any{
					"type":        "string",
					"description": "match 时提供（可选，配合 path 匹配规则）。",
				},
				"path": map[string]any{
					"type":        "string",
					"description": "match 时提供（如 /pkg.Service/Method）。",
				},
				"message": map[string]any{
					"type":        "string",
					"description": "sample 时必填，Protobuf Message 全名。",
				},
				"target": map[string]any{
					"type":        "string",
					"description": "fetch_reflection 时必填，gRPC 服务地址（如 grpc.example.com:443）。",
				},
				"protocol": map[string]any{
					"type":        "string",
					"enum":        []string{"grpc", "grpc-h2c"},
					"description": "fetch_reflection 可选，默认 grpc（TLS）；明文 HTTP/2 传 grpc-h2c。",
				},
				"insecure": map[string]any{
					"type":        "boolean",
					"description": "fetch_reflection 可选，是否跳过 TLS 证书校验，默认 false。",
				},
				"useLocalProxy": map[string]any{
					"type":        "boolean",
					"description": "fetch_reflection 可选，是否经由本地 qing 代理发出，默认 false。",
				},
				"metadata": map[string]any{
					"type":                 "object",
					"additionalProperties": map[string]any{"type": "string"},
					"description":          "fetch_reflection 可选，附加 gRPC 请求元数据（如 authorization）。",
				},
				"timeoutMs": map[string]any{
					"type":        "integer",
					"description": "fetch_reflection 可选，超时毫秒数，默认 15000，上限 30000。",
				},
			},
			"required": []string{"action"},
		},
		MutatingFromArgs: func(args json.RawMessage) bool {
			var in struct {
				Action string `json:"action"`
			}
			_ = json.Unmarshal(args, &in)
			return in.Action == "fetch_reflection"
		},
		Scope: func(args json.RawMessage) string {
			var in struct {
				Action string `json:"action"`
				Target string `json:"target"`
			}
			_ = json.Unmarshal(args, &in)
			if in.Action == "fetch_reflection" && strings.TrimSpace(in.Target) != "" {
				return "proto_reflection:" + strings.TrimSpace(in.Target)
			}
			return "proto_schema"
		},
		Preview: func(args json.RawMessage) string {
			var in struct {
				Action        string            `json:"action"`
				Target        string            `json:"target"`
				Protocol      string            `json:"protocol"`
				Insecure      bool              `json:"insecure"`
				UseLocalProxy bool              `json:"useLocalProxy"`
				Metadata      map[string]string `json:"metadata"`
			}
			_ = json.Unmarshal(args, &in)
			if in.Action != "fetch_reflection" {
				return fmt.Sprintf("查询 Protobuf Schema (%s)", in.Action)
			}
			proto := in.Protocol
			if proto == "" {
				proto = "grpc"
			}
			var b strings.Builder
			fmt.Fprintf(&b, "拉取 gRPC Reflection Schema: target=%s protocol=%s insecure=%v useLocalProxy=%v",
				in.Target, proto, in.Insecure, in.UseLocalProxy)
			// 脱敏红线：仅展示 metadata 键名列表，绝不回显 token/凭证值
			if len(in.Metadata) > 0 {
				fmt.Fprintf(&b, " metadataKeys=[%s]", strings.Join(sortedStringKeys(in.Metadata), ", "))
			}
			return b.String()
		},
		Run: func(ctx context.Context, args json.RawMessage) (string, error) {
			var in struct {
				Action        string            `json:"action"`
				Host          string            `json:"host"`
				Path          string            `json:"path"`
				Message       string            `json:"message"`
				Target        string            `json:"target"`
				Protocol      string            `json:"protocol"`
				Insecure      bool              `json:"insecure"`
				UseLocalProxy bool              `json:"useLocalProxy"`
				Metadata      map[string]string `json:"metadata"`
				TimeoutMs     int               `json:"timeoutMs"`
			}
			if err := json.Unmarshal(args, &in); err != nil {
				return "", fmt.Errorf("参数解析失败: %v", err)
			}
			reg := a.srv.ProtoRegistry()
			switch in.Action {
			case "list":
				st := reg.Status()
				a.protoReflMu.Lock()
				refl := make([]proxy.ReflectionCacheSummary, 0, len(a.protoReflCache))
				for _, entry := range a.protoReflCache {
					refl = append(refl, entry.Summary())
				}
				a.protoReflMu.Unlock()
				sort.Slice(refl, func(i, j int) bool { return refl[i].Target < refl[j].Target })
				data, err := json.MarshalIndent(map[string]any{
					"status":          st,
					"reflectionCache": refl,
				}, "", "  ")
				if err != nil {
					return "", err
				}
				return string(data), nil

			case "match":
				host := strings.TrimSpace(in.Host)
				path := strings.TrimSpace(in.Path)
				if host == "" && path == "" {
					return "", fmt.Errorf("match 需要提供 path 或 host")
				}
				reqMsg, respMsg, matchedReq, matchedResp := reg.MatchRule(host, path)
				data, err := json.Marshal(map[string]any{
					"host":        host,
					"path":        path,
					"reqMessage":  reqMsg,
					"respMessage": respMsg,
					"matchedReq":  matchedReq,
					"matchedResp": matchedResp,
				})
				if err != nil {
					return "", err
				}
				return string(data), nil

			case "sample":
				msg := strings.TrimSpace(in.Message)
				if msg == "" {
					return "", fmt.Errorf("sample 需要提供 message 全名")
				}
				sample, err := reg.SampleJSON(msg)
				if err != nil {
					return "", fmt.Errorf("生成示例 JSON 失败: %v（可先调用 proto_schema(action=\"list\") 查看可用消息类型）", err)
				}
				return sample, nil

			case "fetch_reflection":
				if strings.TrimSpace(in.Target) == "" {
					return "", fmt.Errorf("fetch_reflection 需要提供 target（如 grpc.example.com:443）")
				}
				var mdPairs [][2]string
				for _, k := range sortedStringKeys(in.Metadata) {
					mdPairs = append(mdPairs, [2]string{k, in.Metadata[k]})
				}
				opts := grpcclient.TransportOptions{
					Target:             strings.TrimSpace(in.Target),
					Protocol:           grpcclient.NormalizeProtocol(in.Protocol),
					InsecureSkipVerify: in.Insecure,
					UseLocalProxy:      in.UseLocalProxy,
					Metadata:           mdPairs,
					TimeoutMs:          in.TimeoutMs,
				}
				if opts.Protocol != "grpc-h2c" {
					opts.Protocol = "grpc"
				}
				scheme, hostPort, err := grpcclient.NormalizeTarget(opts.Target, opts.Protocol, false)
				if err != nil {
					return "", fmt.Errorf("target 格式无效: %v", err)
				}
				if u, perr := url.Parse(scheme + "://" + hostPort); perr == nil {
					if msg := selfLoopReason(u, a.APIAddr()); msg != "" {
						return "", fmt.Errorf("%s", msg)
					}
					a.cfgMu.Lock()
					pAddr := listenAddr(a.cfg)
					a.cfgMu.Unlock()
					if msg := selfLoopReason(u, pAddr); msg != "" {
						return "", fmt.Errorf("目标指向 qing 代理监听端口（%s），已拦截以防自环", pAddr)
					}
				}
				if opts.UseLocalProxy && strings.TrimSpace(opts.LocalProxyAddr) == "" {
					opts.LocalProxyAddr = a.localProxyAddr()
				}
				timeoutMs := opts.TimeoutMs
				if timeoutMs <= 0 {
					timeoutMs = 15000
				}
				if timeoutMs < 1000 {
					timeoutMs = 1000
				}
				if timeoutMs > 30000 {
					timeoutMs = 30000
				}
				opts.TimeoutMs = timeoutMs
				client, err := grpcclient.BuildHTTPClient(opts)
				if err != nil {
					return "", fmt.Errorf("构建 gRPC 客户端失败: %v", err)
				}
				defer client.CloseIdleConnections()

				entry, err := proxy.FetchReflection(ctx, client, proxy.ReflectionRequest{
					Target:   hostPort,
					Protocol: opts.Protocol,
					Metadata: grpcclient.ApplyAuthToMetadata(opts.Auth, opts.Metadata),
					Timeout:  time.Duration(timeoutMs) * time.Millisecond,
				})
				if err != nil {
					errMsg := err.Error()
					low := strings.ToLower(errMsg)
					switch {
					case strings.Contains(low, "unimplemented"):
						return "", fmt.Errorf("目标服务 %s 未开启 gRPC Server Reflection（%s）；请改用本地导入 .proto / .desc 文件", hostPort, errMsg)
					case strings.Contains(low, "x509") || strings.Contains(low, "certificate") || strings.Contains(low, "tls"):
						return "", fmt.Errorf("TLS 证书校验失败（%s）；若为自签名测试环境可重试并传 insecure=true，明文 HTTP/2 请传 protocol=\"grpc-h2c\"", errMsg)
					default:
						return "", fmt.Errorf("拉取 gRPC Reflection 失败: %v", err)
					}
				}

				a.protoReflMu.Lock()
				if a.protoReflCache == nil {
					a.protoReflCache = map[string]proxy.ReflectionCacheEntry{}
				}
				a.protoReflCache[entry.Target] = *entry
				a.protoReflSeq++
				seq := a.protoReflSeq
				snap := cloneReflectionCacheMap(a.protoReflCache)
				a.protoReflMu.Unlock()

				st, errSave := a.commitReflectionCache(snap, seq)
				a.broadcastConfigChanged("proto")

				resp := map[string]any{
					"ok":     true,
					"item":   entry.Summary(),
					"status": st,
				}
				if errSave != nil {
					resp["saveWarning"] = fmt.Sprintf("反射 Schema 已加载到内存，但写盘缓存失败: %v", errSave)
				}
				data, err := json.MarshalIndent(resp, "", "  ")
				if err != nil {
					return "", err
				}
				return string(data), nil

			default:
				return "", fmt.Errorf("未知 action %q（可选：list | match | sample | fetch_reflection）", in.Action)
			}
		},
	}
}

// aiToolBreakpointPending 查看与处置当前被断点规则拦下的挂起请求/响应。
func (a *Server) aiToolBreakpointPending() ai.Tool {
	return ai.Tool{
		Name:        "breakpoint_pending",
		Description: "查看当前被断点规则拦下的挂起请求/响应，延长超时(+60s)，或修改报文后放行/中止。action=list|get 为只读；extend|resume|abort 为写操作。",
		Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"action": map[string]any{
					"type":        "string",
					"enum":        []string{"list", "get", "extend", "resume", "abort"},
					"description": "list 查看挂起队列摘要；get 查看单条挂起完整内容；extend 延长超时(+60s)；resume 修改或原样放行；abort 中止该请求。",
				},
				"id": map[string]any{
					"type":        "string",
					"description": "挂起项 id（get / extend / resume / abort 必填，从 list 获取）。",
				},
				"noEdits": map[string]any{
					"type":        "boolean",
					"description": "仅 resume 生效：true 表示忽略所有修改字段并原样放行，默认 false。",
				},
				"method": map[string]any{
					"type":        "string",
					"description": "resume 且 phase=request 时可选：覆盖 HTTP 方法。",
				},
				"url": map[string]any{
					"type":        "string",
					"description": "resume 且 phase=request 时可选：覆盖完整 URL。",
				},
				"reqHeaders": map[string]any{
					"type": "array",
					"items": map[string]any{
						"type":     "array",
						"items":    map[string]any{"type": "string"},
						"minItems": 2,
						"maxItems": 2,
					},
					"description": "resume 且 phase=request 时可选：整体替换请求头列表 [[name, value], ...]。",
				},
				"reqBody": map[string]any{
					"type":        "string",
					"description": "resume 且 phase=request 时可选：覆盖请求体（传空串表示清空正文，省略表示不修改）。",
				},
				"statusCode": map[string]any{
					"type":        "integer",
					"description": "resume 且 phase=response 时可选：覆盖 HTTP 状态码（100-599）。",
				},
				"statusText": map[string]any{
					"type":        "string",
					"description": "resume 且 phase=response 时可选：覆盖状态文本。",
				},
				"respHeaders": map[string]any{
					"type": "array",
					"items": map[string]any{
						"type":     "array",
						"items":    map[string]any{"type": "string"},
						"minItems": 2,
						"maxItems": 2,
					},
					"description": "resume 且 phase=response 时可选：整体替换响应头列表 [[name, value], ...]。",
				},
				"respBody": map[string]any{
					"type":        "string",
					"description": "resume 且 phase=response 时可选：覆盖响应体（传空串表示清空正文，省略表示不修改）。",
				},
			},
			"required": []string{"action"},
		},
		MutatingFromArgs: func(args json.RawMessage) bool {
			var in struct {
				Action string `json:"action"`
			}
			_ = json.Unmarshal(args, &in)
			return in.Action != "list" && in.Action != "get"
		},
		Scope: func(args json.RawMessage) string {
			var in struct {
				Action string `json:"action"`
				ID     string `json:"id"`
			}
			_ = json.Unmarshal(args, &in)
			if strings.TrimSpace(in.ID) != "" {
				return "breakpoint_pending:" + strings.TrimSpace(in.ID)
			}
			return "breakpoint_pending"
		},
		Preview: func(args json.RawMessage) string {
			var in struct {
				Action      string     `json:"action"`
				ID          string     `json:"id"`
				NoEdits     bool       `json:"noEdits"`
				Method      string     `json:"method"`
				URL         string     `json:"url"`
				ReqHeaders  [][]string `json:"reqHeaders"`
				ReqBody     *string    `json:"reqBody"`
				StatusCode  int        `json:"statusCode"`
				StatusText  string     `json:"statusText"`
				RespHeaders [][]string `json:"respHeaders"`
				RespBody    *string    `json:"respBody"`
			}
			_ = json.Unmarshal(args, &in)
			if in.Action == "list" || in.Action == "get" {
				return fmt.Sprintf("查询挂起断点 (%s id=%s)", in.Action, in.ID)
			}
			phase, targetURL := "", ""
			if p := a.findPendingBreakpoint(strings.TrimSpace(in.ID)); p != nil {
				phase = p.Phase
				targetURL = p.URL
			}
			var b strings.Builder
			fmt.Fprintf(&b, "挂起断点 %s id=%s", in.Action, in.ID)
			if phase != "" {
				fmt.Fprintf(&b, " phase=%s", phase)
			}
			if targetURL != "" {
				fmt.Fprintf(&b, " url=%s", targetURL)
			}
			b.WriteByte('\n')
			if in.Action == "resume" {
				if in.NoEdits {
					b.WriteString("模式: 原样放行（noEdits=true）\n")
				} else {
					if in.Method != "" {
						fmt.Fprintf(&b, "method -> %s\n", in.Method)
					}
					if in.URL != "" {
						fmt.Fprintf(&b, "url -> %s\n", in.URL)
					}
					if len(in.ReqHeaders) > 0 {
						fmt.Fprintf(&b, "reqHeaders: %d 项\n", len(in.ReqHeaders))
					}
					if in.ReqBody != nil {
						body, cut := trimUTF8Prefix(*in.ReqBody, 2048)
						if cut {
							body += "…"
						}
						fmt.Fprintf(&b, "reqBody(%d 字节):\n%s\n", len(*in.ReqBody), body)
					}
					if in.StatusCode != 0 {
						fmt.Fprintf(&b, "statusCode -> %d\n", in.StatusCode)
					}
					if in.StatusText != "" {
						fmt.Fprintf(&b, "statusText -> %s\n", in.StatusText)
					}
					if len(in.RespHeaders) > 0 {
						fmt.Fprintf(&b, "respHeaders: %d 项\n", len(in.RespHeaders))
					}
					if in.RespBody != nil {
						body, cut := trimUTF8Prefix(*in.RespBody, 2048)
						if cut {
							body += "…"
						}
						fmt.Fprintf(&b, "respBody(%d 字节):\n%s\n", len(*in.RespBody), body)
					}
				}
			}
			return strings.TrimRight(b.String(), "\n")
		},
		Run: func(ctx context.Context, args json.RawMessage) (string, error) {
			var in struct {
				Action      string     `json:"action"`
				ID          string     `json:"id"`
				NoEdits     bool       `json:"noEdits"`
				Method      string     `json:"method"`
				URL         string     `json:"url"`
				ReqHeaders  [][]string `json:"reqHeaders"`
				ReqBody     *string    `json:"reqBody"`
				StatusCode  int        `json:"statusCode"`
				StatusText  string     `json:"statusText"`
				RespHeaders [][]string `json:"respHeaders"`
				RespBody    *string    `json:"respBody"`
			}
			if err := json.Unmarshal(args, &in); err != nil {
				return "", fmt.Errorf("参数解析失败: %v", err)
			}

			nowMs := time.Now().UnixMilli()
			switch in.Action {
			case "list":
				pendings := a.srv.Pendings()
				items := make([]map[string]any, 0, len(pendings))
				for _, p := range pendings {
					if p == nil {
						continue
					}
					rem := (p.DeadlineMs - nowMs) / 1000
					if rem < 0 {
						rem = 0
					}
					items = append(items, map[string]any{
						"id":           p.ID,
						"seq":          p.Seq,
						"flowId":       p.Flow,
						"phase":        p.Phase,
						"ruleName":     p.RuleName,
						"method":       p.Method,
						"url":          p.URL,
						"statusCode":   p.StatusCode,
						"remainingSec": rem,
					})
				}
				data, err := json.MarshalIndent(map[string]any{
					"count": len(items),
					"items": items,
				}, "", "  ")
				if err != nil {
					return "", err
				}
				return string(data), nil

			case "get":
				id := strings.TrimSpace(in.ID)
				if id == "" {
					return "", fmt.Errorf("get 需要 id")
				}
				p := a.findPendingBreakpoint(id)
				if p == nil {
					return "", fmt.Errorf("挂起断点 %s 已不存在（可能已超时自动放行或已被人工处理）", id)
				}
				rem := (p.DeadlineMs - nowMs) / 1000
				if rem < 0 {
					rem = 0
				}
				const maxGetBody = 8 * 1024
				out := map[string]any{
					"id":           p.ID,
					"seq":          p.Seq,
					"flowId":       p.Flow,
					"phase":        p.Phase,
					"ruleId":       p.RuleID,
					"ruleName":     p.RuleName,
					"method":       p.Method,
					"url":          p.URL,
					"remainingSec": rem,
					"deadlineMs":   p.DeadlineMs,
				}
				if p.Phase == "request" {
					out["reqHeaders"] = p.ReqHeaders
					out["reqBodySize"] = p.ReqBodySize
					out["reqContentType"] = p.ReqContentType
					out["reqBodyKind"] = p.ReqBodyKind
					out["reqBodyInline"] = p.ReqBodyInline
					if p.ReqBodyInline || (p.ReqBody != "" && p.ReqBodySize == 0) {
						body, cut := trimUTF8Prefix(p.ReqBody, maxGetBody)
						out["reqBody"] = body
						if cut {
							out["reqBodyTruncated"] = true
						}
					} else if p.ReqBodySize > 0 {
						out["bodyNotice"] = fmt.Sprintf("请求体为非内联/二进制内容（%d 字节，%s）；resume 若传入 reqBody 字符串将替换原始二进制正文",
							p.ReqBodySize, orUnknown(p.ReqContentType))
					}
				} else {
					out["statusCode"] = p.StatusCode
					out["statusText"] = p.StatusText
					out["respHeaders"] = p.RespHeaders
					out["respBodySize"] = p.RespBodySize
					out["respContentType"] = p.RespContentType
					out["respBodyKind"] = p.RespBodyKind
					out["respBodyInline"] = p.RespBodyInline
					if p.RespBodyInline || (p.RespBody != "" && p.RespBodySize == 0) {
						body, cut := trimUTF8Prefix(p.RespBody, maxGetBody)
						out["respBody"] = body
						if cut {
							out["respBodyTruncated"] = true
						}
					} else if p.RespBodySize > 0 {
						out["bodyNotice"] = fmt.Sprintf("响应体为非内联/二进制内容（%d 字节，%s）；resume 若传入 respBody 字符串将替换原始二进制正文",
							p.RespBodySize, orUnknown(p.RespContentType))
					}
				}
				data, err := json.MarshalIndent(out, "", "  ")
				if err != nil {
					return "", err
				}
				return string(data), nil

			case "extend":
				id := strings.TrimSpace(in.ID)
				if id == "" {
					return "", fmt.Errorf("extend 需要 id")
				}
				deadline, capped, ok := a.srv.ExtendPending(id)
				if !ok {
					return "", fmt.Errorf("挂起断点 %s 已不存在（可能已超时自动放行或已被人工处理）", id)
				}
				rem := (deadline - time.Now().UnixMilli()) / 1000
				if rem < 0 {
					rem = 0
				}
				if capped {
					return fmt.Sprintf("已延长挂起断点 %s，但已达到累计 5 分钟上限（当前剩余 %d 秒，deadlineMs=%d）", id, rem, deadline), nil
				}
				return fmt.Sprintf("已延长挂起断点 %s 超时 +60s（当前剩余 %d 秒，deadlineMs=%d）", id, rem, deadline), nil

			case "abort":
				id := strings.TrimSpace(in.ID)
				if id == "" {
					return "", fmt.Errorf("abort 需要 id")
				}
				if !a.srv.ResolvePending(id, &proxy.BreakpointAction{Action: "abort"}) {
					return "", fmt.Errorf("挂起断点 %s 已不存在（可能已超时自动放行或已被人工处理）", id)
				}
				return fmt.Sprintf("已中止挂起断点 %s", id), nil

			case "resume":
				id := strings.TrimSpace(in.ID)
				if id == "" {
					return "", fmt.Errorf("resume 需要 id")
				}
				p := a.findPendingBreakpoint(id)
				if p == nil {
					return "", fmt.Errorf("挂起断点 %s 已不存在（可能已超时自动放行或已被人工处理）", id)
				}
				hasReqEdits := strings.TrimSpace(in.Method) != "" || strings.TrimSpace(in.URL) != "" || len(in.ReqHeaders) > 0 || in.ReqBody != nil
				hasRespEdits := in.StatusCode != 0 || strings.TrimSpace(in.StatusText) != "" || len(in.RespHeaders) > 0 || in.RespBody != nil
				if !in.NoEdits {
					if p.Phase == "request" && hasRespEdits {
						return "", fmt.Errorf("阶段不匹配：挂起断点 %s 处于 request 阶段，不能传入响应侧字段（statusCode/statusText/respHeaders/respBody）", id)
					}
					if p.Phase == "response" && hasReqEdits {
						return "", fmt.Errorf("阶段不匹配：挂起断点 %s 处于 response 阶段，不能传入请求侧字段（method/url/reqHeaders/reqBody）", id)
					}
				}
				if in.StatusCode != 0 && (in.StatusCode < 100 || in.StatusCode > 599) {
					return "", fmt.Errorf("statusCode 必须在 100-599 之间，实际 %d", in.StatusCode)
				}
				reqPairs, err := parseHeaderPairsArg("reqHeaders", in.ReqHeaders)
				if err != nil {
					return "", err
				}
				respPairs, err := parseHeaderPairsArg("respHeaders", in.RespHeaders)
				if err != nil {
					return "", err
				}

				act := &proxy.BreakpointAction{
					Action:      "resume",
					NoEdits:     in.NoEdits,
					Method:      strings.TrimSpace(in.Method),
					URL:         strings.TrimSpace(in.URL),
					ReqHeaders:  reqPairs,
					ReqBody:     in.ReqBody,
					StatusCode:  in.StatusCode,
					StatusText:  in.StatusText,
					RespHeaders: respPairs,
					RespBody:    in.RespBody,
				}
				if !a.srv.ResolvePending(id, act) {
					return "", fmt.Errorf("挂起断点 %s 已不存在（可能已超时自动放行或已被人工处理）", id)
				}
				if in.NoEdits {
					return fmt.Sprintf("已原样放行挂起断点 %s（phase=%s）", id, p.Phase), nil
				}
				return fmt.Sprintf("已放行挂起断点 %s（phase=%s）", id, p.Phase), nil

			default:
				return "", fmt.Errorf("未知 action %q（可选：list | get | extend | resume | abort）", in.Action)
			}
		},
	}
}

func (a *Server) findPendingBreakpoint(id string) *proxy.PendingBreakpoint {
	if a == nil || a.srv == nil || id == "" {
		return nil
	}
	for _, p := range a.srv.Pendings() {
		if p != nil && p.ID == id {
			return p
		}
	}
	return nil
}

func parseHeaderPairsArg(field string, raw [][]string) ([][2]string, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	out := make([][2]string, 0, len(raw))
	for i, kv := range raw {
		if len(kv) != 2 || strings.TrimSpace(kv[0]) == "" {
			return nil, fmt.Errorf("%s 第 %d 项必须为非空键名的 [name, value] 二元组", field, i+1)
		}
		out = append(out, [2]string{strings.TrimSpace(kv[0]), kv[1]})
	}
	return out, nil
}
