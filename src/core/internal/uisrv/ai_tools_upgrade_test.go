package uisrv

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/fxamacker/cbor/v2"
	"qing/core/internal/ai"
	"qing/core/internal/history"
	"qing/core/internal/mcpsrv"
	"qing/core/internal/proxy"
)

func testURL(scheme, host, path string) string {
	return scheme + "://" + host + path
}

func gzipBytesForTest(t *testing.T, plain []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	if _, err := zw.Write(plain); err != nil {
		t.Fatalf("gzip write: %v", err)
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("gzip close: %v", err)
	}
	return buf.Bytes()
}

// SPEC §7.2.1: get_flow / get_raw 覆盖 spool 落盘大正文（含 gzip 解压与 decoded=false）、offset 分段、Error/Notes/流摘要。
func TestUpgrade_GetFlowAndGetRaw_SpoolOffsetAndMeta(t *testing.T) {
	dir := t.TempDir()
	s := newAIServerIn(t, dir)
	histDir := filepath.Join(dir, "history")
	s.hist = history.New(histDir)
	store := newTestBodyStore(t)

	// 1) gzip 落盘响应体（通过历史批次落盘），测试 get_flow 解压 + 排障元信息 + 流摘要，以及 get_raw decoded=true/false + offset 分段
	plain := strings.Repeat("HELLO-SPOOL-LINE-", 1000) // ~17KB
	gz := gzipBytesForTest(t, []byte(plain))
	gzFile := filepath.Join(dir, "resp_gz.bin")
	if err := os.WriteFile(gzFile, gz, 0o644); err != nil {
		t.Fatalf("write gz spool: %v", err)
	}

	flowGZ := &proxy.Flow{
		ID:              "f-gz",
		Method:          "POST",
		URL:             testURL("https", "api.demo.local", "/v1/stream"),
		Host:            "api.demo.local",
		Path:            "/v1/stream",
		Protocol:        "h2",
		StatusCode:      502,
		StatusText:      "Bad Gateway",
		DurationMs:      88,
		Time:            time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC),
		ClientIP:        "10.0.0.8",
		DeviceName:      "Pixel-Test",
		AppName:         "demo.exe",
		Origin:          "ai-local",
		Error:           "upstream reset",
		Notes:           []string{"body_truncated_note"},
		GatewayAction:   "bypass",
		GatewayRule:     "gw-1",
		Interceptors:    []string{"rewrite"},
		InterceptorHits: []proxy.InterceptorHit{{Kind: "rewrite", ID: "r1", Name: "改写头", Count: 2}},
		Highlight:       "red",
		Remark:          "关键故障请求",
		IsWebSocket:     true,
		IsGRPC:          true,
		GRPCStatus:      "14",
		ReqHeaders:      [][2]string{{"Content-Type", "application/json"}},
		RespHeaders: [][2]string{
			{"Content-Type", "text/plain; charset=utf-8"},
			{"Content-Encoding", "gzip"},
		},
		RespBodySize: len(plain),
	}
	if _, _, err := s.hist.Save(history.SaveInput{
		AppRunID:  "batch-spool",
		StartedAt: 1700000000000,
		Flows: []history.FlowInput{{
			Flow:     flowGZ,
			BodyPath: gzFile,
		}},
	}); err != nil {
		t.Fatalf("hist.Save: %v", err)
	}

	ctx := context.Background()
	getFlow := s.aiToolGetFlow(store)
	out, err := getFlow.Run(ctx, json.RawMessage(`{"flowId":"f-gz","source":"batch-spool"}`))
	if err != nil {
		t.Fatalf("get_flow: %v", err)
	}
	for _, want := range []string{
		"clientIP=10.0.0.8", "deviceName=Pixel-Test", "appName=demo.exe", "origin=ai-local",
		"gateway=bypass(gw-1)", "highlight=red", "remark=关键故障请求",
		"error: upstream reset", "notes: body_truncated_note", "rewrite:改写头(x2)",
		"[流式协议] WebSocket", "[Protobuf/gRPC]", "HELLO-SPOOL-LINE-", "完整内容已落盘",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("get_flow 输出缺少 %q：\n%s", want, out)
		}
	}

	// get_raw: decoded=true 分段续读
	getRaw := s.aiToolGetRaw()
	rawPage1, err := getRaw.Run(ctx, json.RawMessage(`{"flowId":"f-gz","source":"batch-spool","side":"resp","part":"body","limit":4096,"offset":0,"decoded":true}`))
	if err != nil {
		t.Fatalf("get_raw page1: %v", err)
	}
	if !strings.Contains(rawPage1, "HELLO-SPOOL-LINE-") || !strings.Contains(rawPage1, "续读请传 offset=4096") {
		t.Fatalf("get_raw decoded page1 不符合预期:\n%s", rawPage1)
	}
	rawPage2, err := getRaw.Run(ctx, json.RawMessage(`{"flowId":"f-gz","source":"batch-spool","side":"resp","part":"body","limit":4096,"offset":4096,"decoded":true}`))
	if err != nil {
		t.Fatalf("get_raw page2: %v", err)
	}
	if !strings.Contains(rawPage2, "offset=4096") || !strings.Contains(rawPage2, "续读请传 offset=8192") {
		t.Fatalf("get_raw decoded page2 不符合预期:\n%s", rawPage2)
	}

	// get_raw: decoded=false 返回原始 gzip 魔数 1f 8b
	rawHex, err := getRaw.Run(ctx, json.RawMessage(`{"flowId":"f-gz","source":"batch-spool","side":"resp","part":"body","format":"hex","limit":64,"decoded":false}`))
	if err != nil {
		t.Fatalf("get_raw decoded=false: %v", err)
	}
	if !strings.Contains(rawHex, "1f 8b") {
		t.Fatalf("get_raw decoded=false hex 应包含 gzip 魔数 1f 8b:\n%s", rawHex)
	}

	// 2) >16MB 未压缩 spool 正文：get_flow 不应二次拷贝到 BodyStore，只内联前 8KB 并引导 get_raw(offset=8192)
	hugeFile := filepath.Join(dir, "huge.bin")
	fh, err := os.Create(hugeFile)
	if err != nil {
		t.Fatalf("create huge: %v", err)
	}
	chunk := bytes.Repeat([]byte("A"), 1024*1024)
	for i := 0; i < 17; i++ {
		if _, err := fh.Write(chunk); err != nil {
			_ = fh.Close()
			t.Fatalf("write huge: %v", err)
		}
	}
	_ = fh.Close()

	hugeFlow := &proxy.Flow{
		ID:           "f-huge",
		Method:       "GET",
		URL:          testURL("https", "cdn.demo.local", "/big.txt"),
		Protocol:     "HTTP/1.1",
		StatusCode:   200,
		RespHeaders:  [][2]string{{"Content-Type", "text/plain"}},
		RespBodyFile: hugeFile,
		RespBodySize: 17 << 20,
	}
	hugeOut := s.renderFlowDetailFromSource(hugeFlow, "live", store)
	if !strings.Contains(hugeOut, "超 16MB 未二次落盘") || !strings.Contains(hugeOut, "get_raw") {
		t.Fatalf(">16MB spool 应触发不二次落盘护栏并引导 get_raw:\n%s", hugeOut)
	}
	if strings.Contains(hugeOut, "完整内容已落盘") {
		t.Fatalf(">16MB spool 不应再二次写入 BodyStore:\n%s", hugeOut)
	}
	if _, err := os.Stat(filepath.Join(store.Dir(), "f-huge")); !os.IsNotExist(err) {
		t.Fatalf("BodyStore 不应为 >16MB spool 创建副本目录")
	}
}

// SPEC §7.2.2: list_sources / list_flows / search_flows / get_stats 覆盖多源、过滤、分页、正则、deep、budgetMs 与历史读盘。
func TestUpgrade_SourcesListSearchStats(t *testing.T) {
	dir := t.TempDir()
	s := newAIServerIn(t, dir)
	s.hist = history.New(filepath.Join(dir, "history"))
	ctx := context.Background()

	// 导入文件标签
	impItems, _ := json.Marshal([]map[string]any{
		{
			"id":          "imp-1",
			"method":      "GET",
			"url":         testURL("https", "shop.local", "/items"),
			"statusCode":  200,
			"protocol":    "h2",
			"deviceName":  "PhoneA",
			"appName":     "Mall",
			"respHeaders": [][2]string{{"Content-Type", "application/json"}},
			"respBody":    `{"msg":"\u4e2d\u6587token"}`,
		},
		{
			"id":         "imp-2",
			"method":     "POST",
			"url":        testURL("https", "shop.local", "/pay"),
			"statusCode": 502,
			"protocol":   "http/1.1",
			"deviceName": "PhoneB",
			"appPackage": "com.pay.app",
			"error":      "timeout",
			"respBody":   "gateway err",
		},
	})
	tab, err := s.importTabs.OpenMemory(string(impItems), "shop.flow", "flow")
	if err != nil {
		t.Fatalf("OpenMemory: %v", err)
	}

	// 历史批次
	if _, _, err := s.hist.Save(history.SaveInput{
		AppRunID:  "run-search-1",
		StartedAt: 1700000010000,
		Flows: []history.FlowInput{
			{Flow: &proxy.Flow{
				ID: "hf-1", Method: "POST", URL: testURL("https", "hist.local", "/order"), StatusCode: 200, Protocol: "h2",
				ReqHeaders:  [][2]string{{"X-Trace", "trace-999"}},
				RespHeaders: [][2]string{{"Content-Type", "application/json"}},
				RespBody:    `{"secret":"needle-in-history-body"}`,
			}},
			{Flow: &proxy.Flow{
				ID: "hf-2", Method: "GET", URL: testURL("https", "hist.local", "/health"), StatusCode: 200, Protocol: "HTTP/1.1",
				RespBody: `{"ok":true}`,
			}},
		},
	}); err != nil {
		t.Fatalf("hist.Save: %v", err)
	}

	// 1) list_sources：空参、null 容错 + 返回 live / importTabs / historyBatches
	listSrc := s.aiToolListSources()
	if _, err := listSrc.Run(ctx, nil); err != nil {
		t.Fatalf("list_sources(nil): %v", err)
	}
	srcOut, err := listSrc.Run(ctx, json.RawMessage(`{"limit":5}`))
	if err != nil {
		t.Fatalf("list_sources: %v", err)
	}
	for _, want := range []string{`"live"`, tab.ID, "shop.flow", "run-search-1"} {
		if !strings.Contains(srcOut, want) {
			t.Fatalf("list_sources 缺 %q:\n%s", want, srcOut)
		}
	}

	// 2) list_flows：source + status + device + app + offset 分页
	listFlows := s.aiToolListFlows()
	lfOut, err := listFlows.Run(ctx, json.RawMessage(`{"source":"`+tab.ID+`","status":"502","app":"com.pay.app"}`))
	if err != nil {
		t.Fatalf("list_flows filter: %v", err)
	}
	if !strings.Contains(lfOut, "/pay") || !strings.Contains(lfOut, "[error]") || strings.Contains(lfOut, "/items") {
		t.Fatalf("list_flows 过滤结果不对:\n%s", lfOut)
	}
	lfPage, err := listFlows.Run(ctx, json.RawMessage(`{"source":"`+tab.ID+`","offset":1,"limit":1}`))
	if err != nil {
		t.Fatalf("list_flows offset: %v", err)
	}
	if !strings.Contains(lfPage, "offset=1") || !strings.Contains(lfPage, "/items") {
		t.Fatalf("list_flows offset 分页结果不对:\n%s", lfPage)
	}

	// 3) get_stats 支持 source
	statsTool := s.aiToolGetStats()
	stOut, err := statsTool.Run(ctx, json.RawMessage(`{"source":"`+tab.ID+`"}`))
	if err != nil || !strings.Contains(stOut, "共 2 条会话") || !strings.Contains(stOut, "shop.local") {
		t.Fatalf("get_stats(source) 失败: %v\n%s", err, stOut)
	}

	// 4) search_flows：正则校验、未知字段校验、deep Unicode 反转义、历史批次正文读盘
	searchTool := s.aiToolSearchFlows()
	if _, err := searchTool.Run(ctx, json.RawMessage(`{"query":"   "}`)); err == nil {
		t.Fatal("空 query 应报错")
	}
	if _, err := searchTool.Run(ctx, json.RawMessage(`{"query":"[unclosed","op":"regex"}`)); err == nil || !strings.Contains(err.Error(), "正则表达式无效") {
		t.Fatalf("非法正则应报错，实际: %v", err)
	}
	if _, err := searchTool.Run(ctx, json.RawMessage(`{"query":"x","fields":["badField"]}`)); err == nil || !strings.Contains(err.Error(), "未知字段") {
		t.Fatalf("未知字段应报错，实际: %v", err)
	}
	if _, err := searchTool.Run(ctx, json.RawMessage(`{"query":"x","source":"not-exist-batch"}`)); err == nil || !strings.Contains(err.Error(), "list_sources") {
		t.Fatalf("不存在的 source 应提示 list_sources，实际: %v", err)
	}

	// deep=true 在导入标签中搜索 \u4e2d\u6587 -> "中文"
	deepOut, err := searchTool.Run(ctx, json.RawMessage(`{"query":"中文token","source":"`+tab.ID+`","fields":["respBody"],"deep":true}`))
	if err != nil || !strings.Contains(deepOut, "/items") {
		t.Fatalf("deep Unicode 反转义搜索失败: %v\n%s", err, deepOut)
	}

	// 历史批次搜正文（需走 FlowNoLock 读盘）+ regex
	histSearchOut, err := searchTool.Run(ctx, json.RawMessage(`{"query":"needle-in-.*-body","op":"regex","source":"run-search-1","fields":["respBody"]}`))
	if err != nil || !strings.Contains(histSearchOut, "hf-1") || !strings.Contains(histSearchOut, "读盘") {
		t.Fatalf("历史批次正文搜索失败: %v\n%s", err, histSearchOut)
	}
}

// SPEC §7.2.3: replay 同名头大小写不敏感替换（无重复头）、removeHeaders、返回 newFlowId、includeBody=true、支持多源。
func TestUpgrade_ReplayHeadersAndIncludeBody(t *testing.T) {
	// 纯函数验证大小写不敏感替换与 removeHeaders
	orig := [][2]string{
		{"Authorization", "Bearer old1"},
		{"authorization", "Bearer old2"},
		{"X-Remove-Me", "bye"},
		{"X-Keep", "stay"},
	}
	got := applyReplayHeaderOverrides(orig, []string{"x-remove-me"}, map[string]string{"Authorization": "Bearer new"})
	authCount := 0
	for _, kv := range got {
		if strings.EqualFold(kv[0], "X-Remove-Me") {
			t.Fatalf("removeHeaders 未删除 X-Remove-Me: %+v", got)
		}
		if strings.EqualFold(kv[0], "Authorization") {
			authCount++
			if kv[1] != "Bearer new" {
				t.Fatalf("Authorization 值不对: %+v", kv)
			}
		}
	}
	if authCount != 1 {
		t.Fatalf("同名 Authorization 应精确保留 1 条，实际 %d: %+v", authCount, got)
	}

	// 端到端重放（从导入文件标签 source 重放到本地 httptest 上游）
	var gotAuth []string
	var gotDrop string
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = append([]string(nil), r.Header.Values("Authorization")...)
		gotDrop = r.Header.Get("X-Drop")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"replayed":true,"note":"ok-preview"}`))
	}))
	defer up.Close()

	s := newAIServerIn(t, t.TempDir())
	rawImport, _ := json.Marshal([]map[string]any{{
		"id":     "orig-1",
		"method": "GET",
		"url":    up.URL + "/echo",
		"reqHeaders": [][2]string{
			{"authorization", "Bearer stale"},
			{"X-Drop", "must-remove"},
			{"X-Keep", "1"},
		},
	}})
	tab, err := s.importTabs.OpenMemory(string(rawImport), "replay.flow", "flow")
	if err != nil {
		t.Fatalf("OpenMemory: %v", err)
	}

	tool := s.aiToolReplay()
	args, _ := json.Marshal(map[string]any{
		"flowId":        "f-1",
		"source":        tab.ID,
		"headers":       map[string]string{"Authorization": "Bearer fresh"},
		"removeHeaders": []string{"x-drop"},
		"includeBody":   true,
	})
	out, err := tool.Run(context.Background(), args)
	if err != nil {
		t.Fatalf("replay.Run: %v", err)
	}
	if len(gotAuth) != 1 || gotAuth[0] != "Bearer fresh" {
		t.Fatalf("上游收到的 Authorization 应唯一且为新值，实际: %v", gotAuth)
	}
	if gotDrop != "" {
		t.Fatalf("上游不应收到已删除头 X-Drop，实际: %q", gotDrop)
	}
	for _, want := range []string{"newFlowId=", "200", "ok-preview"} {
		if !strings.Contains(out, want) {
			t.Fatalf("replay 返回缺 %q:\n%s", want, out)
		}
	}
}

// SPEC §7.2.4: get_flow_stream 覆盖 WS / SSE / TCP / DNS / CBOR 增量游标、方向过滤、单条截断与历史归档。
func TestUpgrade_GetFlowStream_AllProtocols(t *testing.T) {
	dir := t.TempDir()
	s := newAIServerIn(t, dir)
	s.hist = history.New(filepath.Join(dir, "history"))
	ctx := context.Background()

	longText := strings.Repeat("Z", 5000)
	wsJSON, _ := json.Marshal(map[string]any{
		"open":    false,
		"total":   3,
		"dropped": 0,
		"messages": []map[string]any{
			{"seq": 0, "dir": "up", "kind": "text", "size": 5, "text": "hello"},
			{"seq": 1, "dir": "down", "kind": "text", "size": len(longText), "text": longText},
			{"seq": 2, "dir": "down", "kind": "binary", "size": 4, "rawB64": base64.StdEncoding.EncodeToString([]byte{0xde, 0xad, 0xbe, 0xef})},
		},
	})
	sseJSON, _ := json.Marshal(map[string]any{
		"open":    false,
		"total":   2,
		"dropped": 0,
		"events": []proxy.SSEEvent{
			{Seq: 0, Event: "delta", Data: "chunk-1", Size: 7},
			{Seq: 1, Event: "done", Data: "[DONE]", Size: 6},
		},
	})
	tcpJSON, _ := json.Marshal(map[string]any{
		"open":       false,
		"total":      2,
		"dropped":    0,
		"appProto":   "redis",
		"appSummary": "PING/PONG",
		"chunks": []proxy.TCPChunk{
			{Seq: 0, Dir: "up", Size: 6, Text: "PING\r\n"},
			{Seq: 1, Dir: "down", Size: 7, Text: "+PONG\r\n"},
		},
	})
	cborBytes, err := cbor.Marshal(map[string]any{"user": "alice", "role": "admin"})
	if err != nil {
		t.Fatalf("cbor.Marshal: %v", err)
	}
	// 最小合法 DNS 查询报文（demo.local A）
	dnsQuery := []byte{
		0x12, 0x34, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
		4, 'd', 'e', 'm', 'o', 5, 'l', 'o', 'c', 'a', 'l', 0,
		0x00, 0x01, 0x00, 0x01,
	}

	if _, _, err := s.hist.Save(history.SaveInput{
		AppRunID:  "batch-stream",
		StartedAt: 1700000020000,
		Flows: []history.FlowInput{
			{Flow: &proxy.Flow{ID: "ws-1", Method: "GET", URL: testURL("wss", "ws.local", "/chat"), IsWebSocket: true}, WSJSON: wsJSON},
			{Flow: &proxy.Flow{ID: "sse-1", Method: "POST", URL: testURL("https", "ai.local", "/sse"), IsSSE: true}, SSEJSON: sseJSON},
			{Flow: &proxy.Flow{ID: "tcp-1", Method: "TCP", Scheme: "tcp", URL: testURL("tcp", "127.0.0.1:6379", ""), TCPChunkCount: 2, AppProto: "redis"}, TCPJSON: tcpJSON},
			{Flow: &proxy.Flow{ID: "cbor-1", Method: "POST", URL: testURL("https", "iot.local", "/cbor"), RespHeaders: [][2]string{{"Content-Type", "application/cbor"}}, RespBodyBase64: base64.StdEncoding.EncodeToString(cborBytes)}},
			{Flow: &proxy.Flow{ID: "dns-1", Method: "POST", URL: testURL("https", "dns.local", "/dns-query"), ReqHeaders: [][2]string{{"Content-Type", "application/dns-message"}}, ReqBodyRawB64: base64.StdEncoding.EncodeToString(dnsQuery)}},
			{Flow: &proxy.Flow{ID: "plain-1", Method: "GET", URL: testURL("https", "plain.local", "/ok"), RespBody: "plain"}},
		},
	}); err != nil {
		t.Fatalf("hist.Save: %v", err)
	}

	tool := s.aiToolGetFlowStream()

	// WS：分页 + 截断 + 方向过滤 + 二进制摘要 + 越界游标
	wsOut, err := tool.Run(ctx, json.RawMessage(`{"flowId":"ws-1","source":"batch-stream","kind":"auto","direction":"recv","after":0,"limit":2}`))
	if err != nil {
		t.Fatalf("ws stream: %v", err)
	}
	if !strings.Contains(wsOut, "kind=ws") || !strings.Contains(wsOut, "截断") || !strings.Contains(wsOut, "deadbeef") || strings.Contains(wsOut, "hello") {
		t.Fatalf("ws 方向过滤/截断/二进制摘要异常:\n%s", wsOut)
	}
	wsEnd, err := tool.Run(ctx, json.RawMessage(`{"flowId":"ws-1","source":"batch-stream","kind":"ws","after":99}`))
	if err != nil || !strings.Contains(wsEnd, "已到末尾") {
		t.Fatalf("after 越界应返回已到末尾而非报错: %v\n%s", err, wsEnd)
	}

	// SSE：增量游标
	sseOut, err := tool.Run(ctx, json.RawMessage(`{"flowId":"sse-1","source":"batch-stream","after":1,"limit":10}`))
	if err != nil || !strings.Contains(sseOut, "kind=sse") || !strings.Contains(sseOut, "[DONE]") || strings.Contains(sseOut, "chunk-1") {
		t.Fatalf("sse 游标分页异常: %v\n%s", err, sseOut)
	}

	// TCP：方向过滤 + appProto
	tcpOut, err := tool.Run(ctx, json.RawMessage(`{"flowId":"tcp-1","source":"batch-stream","direction":"send"}`))
	if err != nil || !strings.Contains(tcpOut, "appProto=redis") || !strings.Contains(tcpOut, "PING") || strings.Contains(tcpOut, "+PONG") {
		t.Fatalf("tcp 流输出异常: %v\n%s", err, tcpOut)
	}

	// CBOR
	cborOut, err := tool.Run(ctx, json.RawMessage(`{"flowId":"cbor-1","source":"batch-stream","kind":"auto"}`))
	if err != nil || !strings.Contains(cborOut, "alice") || !strings.Contains(cborOut, "admin") {
		t.Fatalf("cbor 解码异常: %v\n%s", err, cborOut)
	}

	// DNS
	dnsOut, err := tool.Run(ctx, json.RawMessage(`{"flowId":"dns-1","source":"batch-stream","kind":"dns"}`))
	if err != nil || !strings.Contains(dnsOut, "demo.local") {
		t.Fatalf("dns 解码异常: %v\n%s", err, dnsOut)
	}

	// 非流式普通 HTTP 走 kind=auto 应报错并提示改用 get_flow
	if _, err := tool.Run(ctx, json.RawMessage(`{"flowId":"plain-1","source":"batch-stream"}`)); err == nil || !strings.Contains(err.Error(), "get_flow") {
		t.Fatalf("普通 HTTP 会话 kind=auto 应报错并提示 get_flow，实际: %v", err)
	}
}

// SPEC §7.2.5: decode_protobuf / proto_schema 覆盖 raw_wire 回退、Schema 匹配解码、示例生成、脱敏预览与 fetch_reflection 自环拦截。
func TestUpgrade_DecodeProtobufAndProtoSchema(t *testing.T) {
	s := newAIServerIn(t, t.TempDir())
	s.SetAPIAddr("127.0.0.1:19001")
	ctx := context.Background()

	decTool := s.aiToolDecodeProtobuf()
	schemaTool := s.aiToolProtoSchema()

	// 1) 构造一条极简 proto3 wire 字节：field 1 (string) = "qing" => 0x0a 0x04 'q' 'i' 'n' 'g'
	wire := []byte{0x0a, 0x04, 'q', 'i', 'n', 'g'}
	wireHex := hex.EncodeToString(wire)

	// 无 Schema 时自动降级为 raw_wire
	rawOut, err := decTool.Run(ctx, json.RawMessage(`{"rawHex":"`+wireHex+`","format":"raw"}`))
	if err != nil {
		t.Fatalf("decode_protobuf raw_wire: %v", err)
	}
	if !strings.Contains(rawOut, `"mode": "raw_wire"`) || !strings.Contains(rawOut, "fetch_reflection") {
		t.Fatalf("无 Schema 时应降级为 raw_wire 并提示 fetch_reflection:\n%s", rawOut)
	}

	// 互斥参数校验：同时传 rawHex 与 rawB64 应报错
	if _, err := decTool.Run(ctx, json.RawMessage(`{"rawHex":"0a0471696e67","rawB64":"CgRxaW5n"}`)); err == nil {
		t.Fatal("同时传多个输入源应报错")
	}

	// 2) 加载 inline .proto Schema + 绑定规则
	st := s.srv.ProtoRegistry().Load(proxy.ProtoSchemaConfig{
		Inline: []proxy.InlineProto{{
			Name:    "demo.proto",
			Content: `syntax="proto3"; package demo; message GreetResp { string msg = 1; } service Greeter { rpc Say(GreetResp) returns (GreetResp); }`,
		}},
		Rules: []proxy.ProtoMatchRule{{
			ID:          "r1",
			Enabled:     true,
			HostPattern: "grpc.demo.local",
			PathPattern: "/demo.Greeter/*",
			ReqMessage:  "demo.GreetResp",
			RespMessage: "demo.GreetResp",
		}},
	})
	if len(st.Errors) > 0 {
		t.Fatalf("ProtoRegistry.Load errors: %v", st.Errors)
	}

	// 构造 gRPC 5 字节帧头 + wire
	grpcFrame := make([]byte, 5+len(wire))
	grpcFrame[0] = 0
	binary.BigEndian.PutUint32(grpcFrame[1:5], uint32(len(wire)))
	copy(grpcFrame[5:], wire)

	schemaOut, err := decTool.Run(ctx, json.RawMessage(`{"rawB64":"`+base64.StdEncoding.EncodeToString(grpcFrame)+`","format":"grpc","host":"grpc.demo.local","path":"/demo.Greeter/Say"}`))
	if err != nil {
		t.Fatalf("decode_protobuf schema: %v", err)
	}
	if !strings.Contains(schemaOut, `"mode": "schema"`) || !strings.Contains(schemaOut, `"demo.GreetResp"`) || !strings.Contains(schemaOut, `"qing"`) {
		t.Fatalf("Schema 匹配解码结果不对:\n%s", schemaOut)
	}

	// 3) proto_schema 权限分级 + list / match / sample
	if schemaTool.MutatingFromArgs(json.RawMessage(`{"action":"list"}`)) ||
		schemaTool.MutatingFromArgs(json.RawMessage(`{"action":"match","path":"/demo.Greeter/Say"}`)) ||
		schemaTool.MutatingFromArgs(json.RawMessage(`{"action":"sample","message":"demo.GreetResp"}`)) {
		t.Fatal("proto_schema list/match/sample 必须是只读")
	}
	if !schemaTool.MutatingFromArgs(json.RawMessage(`{"action":"fetch_reflection","target":"grpc.demo.local:443"}`)) {
		t.Fatal("proto_schema fetch_reflection 必须是写操作")
	}

	listOut, err := schemaTool.Run(ctx, json.RawMessage(`{"action":"list"}`))
	if err != nil || !strings.Contains(listOut, "demo.GreetResp") {
		t.Fatalf("proto_schema list 失败: %v\n%s", err, listOut)
	}
	matchOut, err := schemaTool.Run(ctx, json.RawMessage(`{"action":"match","host":"grpc.demo.local","path":"/demo.Greeter/Say"}`))
	if err != nil || !strings.Contains(matchOut, "demo.GreetResp") {
		t.Fatalf("proto_schema match 失败: %v\n%s", err, matchOut)
	}
	sampleOut, err := schemaTool.Run(ctx, json.RawMessage(`{"action":"sample","message":"demo.GreetResp"}`))
	if err != nil || !strings.Contains(sampleOut, `"msg"`) {
		t.Fatalf("proto_schema sample 失败: %v\n%s", err, sampleOut)
	}

	// 4) Preview 脱敏红线：不得回显 metadata 的凭证值
	prev := schemaTool.Preview(json.RawMessage(`{"action":"fetch_reflection","target":"grpc.demo.local:443","metadata":{"authorization":"Bearer TOP_SECRET_TOKEN","x-env":"staging"}}`))
	if strings.Contains(prev, "TOP_SECRET_TOKEN") || strings.Contains(prev, "staging") {
		t.Fatalf("proto_schema Preview 泄漏了 metadata 值: %q", prev)
	}
	if !strings.Contains(prev, "authorization") || !strings.Contains(prev, "x-env") {
		t.Fatalf("proto_schema Preview 应列出 metadata 键名: %q", prev)
	}

	// 5) fetch_reflection 自环拦截（指向管理 API 端口）
	if _, err := schemaTool.Run(ctx, json.RawMessage(`{"action":"fetch_reflection","target":"127.0.0.1:19001","protocol":"grpc-h2c"}`)); err == nil {
		t.Fatal("指向管理 API 端口的 fetch_reflection 应被自环拦截")
	}
}

// SPEC §7.2.6: breakpoint_pending 覆盖权限分级、挂起 list/get/extend/resume 改写放行、阶段错配保护及消失后明确报错。
func TestUpgrade_BreakpointPending_LifecycleAndErrors(t *testing.T) {
	ui, srv, _ := newTestUISrvWithHistory(t)
	go func() { _ = srv.Start() }()
	defer srv.Shutdown()

	for i := 0; i < 40; i++ {
		if tc, err := net.DialTimeout("tcp", srv.Addr, 100*time.Millisecond); err == nil {
			_ = tc.Close()
			break
		}
		time.Sleep(25 * time.Millisecond)
	}

	var gotHeader, gotBody string
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotHeader = r.Header.Get("X-AI-Edited")
		b, _ := io.ReadAll(r.Body)
		gotBody = string(b)
		w.WriteHeader(200)
		_, _ = w.Write([]byte("upstream-ok"))
	}))
	defer up.Close()

	// 配置请求断点
	srv.SetBreakpoints(&proxy.BreakpointStore{
		Enabled: true,
		Items: []*proxy.Breakpoint{{
			ID:         "bp-rule-1",
			Name:       "拦测试接口",
			Enabled:    true,
			URLPattern: "*/bp-hit",
			OnRequest:  true,
		}},
	})

	bpTool := ui.aiToolBreakpointPending()
	if bpTool.MutatingFromArgs(json.RawMessage(`{"action":"list"}`)) || bpTool.MutatingFromArgs(json.RawMessage(`{"action":"get","id":"x"}`)) {
		t.Fatal("breakpoint_pending list/get 应为只读")
	}
	for _, act := range []string{"extend", "resume", "abort"} {
		if !bpTool.MutatingFromArgs(json.RawMessage(`{"action":"` + act + `","id":"x"}`)) {
			t.Fatalf("breakpoint_pending %s 应为写操作", act)
		}
	}

	// 通过代理发起会被断点拦下的请求
	proxyURL, _ := url.Parse("http://" + srv.Addr)
	client := &http.Client{
		Transport: &http.Transport{Proxy: http.ProxyURL(proxyURL)},
		Timeout:   10 * time.Second,
	}
	respCh := make(chan string, 1)
	errCh := make(chan error, 1)
	go func() {
		resp, err := client.Post(up.URL+"/bp-hit", "text/plain", strings.NewReader("before-edit"))
		if err != nil {
			errCh <- err
			return
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		respCh <- string(b)
	}()

	// 等待挂起断点出现
	var pendID string
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		ps := srv.Pendings()
		if len(ps) > 0 {
			pendID = ps[0].ID
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	if pendID == "" {
		t.Fatal("未观察到挂起断点")
	}

	ctx := context.Background()
	// list（轻量不含正文）
	listOut, err := bpTool.Run(ctx, json.RawMessage(`{"action":"list"}`))
	if err != nil || !strings.Contains(listOut, pendID) || strings.Contains(listOut, "before-edit") {
		t.Fatalf("breakpoint_pending list 异常: %v\n%s", err, listOut)
	}
	// get（含正文）
	getOut, err := bpTool.Run(ctx, json.RawMessage(`{"action":"get","id":"`+pendID+`"}`))
	if err != nil || !strings.Contains(getOut, "before-edit") {
		t.Fatalf("breakpoint_pending get 异常: %v\n%s", err, getOut)
	}
	// 阶段错配保护：request 阶段传 statusCode 应拒绝
	if _, err := bpTool.Run(ctx, json.RawMessage(`{"action":"resume","id":"`+pendID+`","statusCode":201}`)); err == nil {
		t.Fatal("request 阶段传入 statusCode 应报错")
	}
	// extend 延长超时
	extOut, err := bpTool.Run(ctx, json.RawMessage(`{"action":"extend","id":"`+pendID+`"}`))
	if err != nil || !strings.Contains(extOut, pendID) {
		t.Fatalf("breakpoint_pending extend 失败: %v\n%s", err, extOut)
	}
	// resume 修改请求头与请求体并放行
	resArgs, _ := json.Marshal(map[string]any{
		"action":     "resume",
		"id":         pendID,
		"reqHeaders": [][]string{{"X-AI-Edited", "yes-from-ai"}, {"Content-Type", "text/plain"}},
		"reqBody":    "after-ai-edit",
	})
	if _, err := bpTool.Run(ctx, resArgs); err != nil {
		t.Fatalf("breakpoint_pending resume 失败: %v", err)
	}

	select {
	case err := <-errCh:
		t.Fatalf("代理请求失败: %v", err)
	case body := <-respCh:
		if body != "upstream-ok" {
			t.Fatalf("响应不对: %q", body)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("等待放行响应超时")
	}
	if gotHeader != "yes-from-ai" || gotBody != "after-ai-edit" {
		t.Fatalf("上游收到的改写报文不对: header=%q body=%q", gotHeader, gotBody)
	}

	// 已消失的挂起断点再次操作必须返回明确错误，严禁静默成功
	if _, err := bpTool.Run(ctx, json.RawMessage(`{"action":"abort","id":"`+pendID+`"}`)); err == nil || !strings.Contains(err.Error(), "已不存在") {
		t.Fatalf("已消失断点应明确报错，实际: %v", err)
	}
}

// SPEC §7.2.7 & §7.2.8: hosts_rules_crud 热生效、规则别名/Preview/setActive/防呆、buildAISystemPrompt、spawn_agent 只读工具集。
func TestUpgrade_HostsCRUD_RuleHardening_And_SpawnAgent(t *testing.T) {
	dir := t.TempDir()
	s := newAIServerIn(t, dir)
	ctx := context.Background()
	sub := s.subscribeConfigChanged()
	defer s.unsubscribeConfigChanged(sub)

	// 1) hosts_rules_crud 完整 CRUD + 校验 + 热生效 + 别名 rule + Preview
	hostsTool := s.aiToolHosts()
	if hostsTool.MutatingFromArgs(json.RawMessage(`{"action":"list"}`)) {
		t.Fatal("hosts_rules_crud list 应为只读")
	}
	if !hostsTool.MutatingFromArgs(json.RawMessage(`{"action":"add"}`)) {
		t.Fatal("hosts_rules_crud add 应为写操作")
	}
	if prev := hostsTool.Preview(json.RawMessage(`{"action":"add","rule":{"name":"开发","rules":"127.0.0.1 api.dev.local"}}`)); !strings.Contains(prev, "开发") {
		t.Fatalf("hosts Preview 为空或异常: %q", prev)
	}
	// 非法 IP 必须拒绝且不落盘
	if _, err := hostsTool.Run(ctx, json.RawMessage(`{"action":"add","item":{"name":"bad","rules":"999.1.1.1 a.local"}}`)); err == nil {
		t.Fatal("非法 IP 的 Hosts 规则应被拒绝")
	}
	// 全局 setScope 禁止 inherit
	if _, err := hostsTool.Run(ctx, json.RawMessage(`{"action":"setScope","deviceScope":"inherit"}`)); err == nil {
		t.Fatal("全局 setScope 不应允许 inherit")
	}
	// 使用兼容别名 rule 新增方案
	if _, err := hostsTool.Run(ctx, json.RawMessage(`{"action":"add","rule":{"id":"h-dev","name":"开发服","rules":"127.0.0.1:8080 api.dev.local"}}`)); err != nil {
		t.Fatalf("hosts add 失败: %v", err)
	}
	if ev := waitConfigEvent(t, sub); ev.Domain != "hosts" {
		t.Fatalf("hosts add 广播域 = %q, want hosts", ev.Domain)
	}
	if _, err := hostsTool.Run(ctx, json.RawMessage(`{"action":"setEnabled","enabled":true}`)); err != nil {
		t.Fatalf("hosts setEnabled: %v", err)
	}
	_ = waitConfigEvent(t, sub)
	if target, ok := s.srv.HostsTargetFor("127.0.0.1", "api.dev.local", "80"); !ok || target != "127.0.0.1:8080" {
		t.Fatalf("Hosts 规则未热生效: target=%q ok=%v", target, ok)
	}
	if _, err := hostsTool.Run(ctx, json.RawMessage(`{"action":"update","id":"h-dev","item":{"name":"开发服2"}}`)); err != nil {
		t.Fatalf("hosts update: %v", err)
	}
	_ = waitConfigEvent(t, sub)
	if _, err := hostsTool.Run(ctx, json.RawMessage(`{"action":"delete","id":"h-dev"}`)); err != nil {
		t.Fatalf("hosts delete: %v", err)
	}
	_ = waitConfigEvent(t, sub)

	// 2) throttle setActive + Preview + 别名 rule
	thTool := s.aiToolThrottle()
	if prev := thTool.Preview(json.RawMessage(`{"action":"add","rule":{"name":"3G","host":"*.a.local","mode":"3g"}}`)); strings.TrimSpace(prev) == "" {
		t.Fatal("throttle Preview 不能为空")
	}
	if _, err := thTool.Run(ctx, json.RawMessage(`{"action":"add","rule":{"id":"t1","name":"方案1","host":"a.local","mode":"3g"}}`)); err != nil {
		t.Fatalf("throttle add t1: %v", err)
	}
	_ = waitConfigEvent(t, sub)
	if _, err := thTool.Run(ctx, json.RawMessage(`{"action":"add","item":{"id":"t2","name":"方案2","host":"b.local","mode":"2g"}}`)); err != nil {
		t.Fatalf("throttle add t2: %v", err)
	}
	_ = waitConfigEvent(t, sub)
	if _, err := thTool.Run(ctx, json.RawMessage(`{"action":"setActive","id":"t1"}`)); err != nil {
		t.Fatalf("throttle setActive by id: %v", err)
	}
	_ = waitConfigEvent(t, sub)
	if s.srv.ThrottleConfig().Index != 0 {
		t.Fatalf("setActive(t1) 后 Index = %d, want 0", s.srv.ThrottleConfig().Index)
	}
	if _, err := thTool.Run(ctx, json.RawMessage(`{"action":"setActive","index":1}`)); err != nil {
		t.Fatalf("throttle setActive by index: %v", err)
	}
	_ = waitConfigEvent(t, sub)
	if s.srv.ThrottleConfig().Index != 1 {
		t.Fatalf("setActive(1) 后 Index = %d, want 1", s.srv.ThrottleConfig().Index)
	}

	// 3) 规则防呆校验 + Preview 非空 + 别名兼容
	bpTool := s.aiToolBreakpoints()
	if _, err := bpTool.Run(ctx, json.RawMessage(`{"action":"add","item":{"name":"no-match"}}`)); err == nil {
		t.Fatal("断点缺少 urlPattern/filter 应报错")
	}
	mirTool := s.aiToolExtRule(proxy.AIFeatureMirror)
	mirPrevArgs, _ := json.Marshal(map[string]any{
		"action": "add",
		"rule": map[string]any{
			"name":   "m",
			"url":    testURL("https", "a.local", "/*"),
			"target": testURL("http", "127.0.0.1:8080", ""),
		},
	})
	if prev := mirTool.Preview(mirPrevArgs); !strings.Contains(prev, "镜像规则") {
		t.Fatalf("mirror Preview 不符合预期: %q", prev)
	}
	mirNoTargetArgs, _ := json.Marshal(map[string]any{
		"action": "add",
		"item":   map[string]any{"name": "no-target", "url": testURL("https", "a.local", "/*")},
	})
	if _, err := mirTool.Run(ctx, mirNoTargetArgs); err == nil {
		t.Fatal("镜像缺少 target 应报错")
	}
	scrTool := s.aiToolExtRule(proxy.AIFeatureScript)
	scrPrevArgs, _ := json.Marshal(map[string]any{
		"action": "add",
		"rule":   map[string]any{"name": "s", "url": testURL("https", "a.local", "/*"), "file": "sign.py"},
	})
	if prev := scrTool.Preview(scrPrevArgs); !strings.Contains(prev, "脚本规则") {
		t.Fatalf("script Preview 不符合预期: %q", prev)
	}
	scrNoFileArgs, _ := json.Marshal(map[string]any{
		"action": "add",
		"item":   map[string]any{"name": "no-script", "url": testURL("https", "a.local", "/*")},
	})
	if _, err := scrTool.Run(ctx, scrNoFileArgs); err == nil {
		t.Fatal("脚本缺少 script/file 应报错")
	}
	// rewrite 兼容 item 别名，ssl_proxying 兼容 item 别名
	rwTool := s.aiToolRewriteRules()
	if _, err := rwTool.Run(ctx, json.RawMessage(`{"action":"add","item":{"name":"rw-alias","type":"replaceResponse","urlPattern":"*alias.local*","bodyValue":"ok"}}`)); err != nil {
		t.Fatalf("rewrite_rules_crud 应兼容 item 别名: %v", err)
	}
	_ = waitConfigEvent(t, sub)
	sslTool := s.aiToolSSLProxying()
	if _, err := sslTool.Run(ctx, json.RawMessage(`{"action":"add","item":{"name":"ssl-alias","mode":"include","rules":["*.alias.local"]}}`)); err != nil {
		t.Fatalf("ssl_proxying_crud 应兼容 item 别名: %v", err)
	}
	_ = waitConfigEvent(t, sub)

	// 4) buildAISystemPrompt 快照含 Hosts / TUN / 反向代理
	prompt := s.buildAISystemPrompt()
	for _, want := range []string{"Hosts(", "TUN(", "反向代理("} {
		if !strings.Contains(prompt, want) {
			t.Fatalf("buildAISystemPrompt 缺少 %q:\n%s", want, prompt)
		}
	}

	// 5) spawn_agent 只读工具集断言
	subReg := s.subAgentRegistry(t.TempDir(), ai.PublicConfig{MaxSteps: 5})
	mustHaveReadTools := []string{
		"list_sources", "list_flows", "search_flows", "get_flow", "get_raw",
		"get_flow_stream", "get_stats", "decode_data", "decode_protobuf",
		"get_app_config", "list_devices", "read_other_flows",
	}
	for _, name := range mustHaveReadTools {
		tl, ok := subReg.Get(name)
		if !ok {
			t.Fatalf("subAgentRegistry 缺少只读工具 %q（现有: %v）", name, subReg.Names())
		}
		if tl.Mutating {
			t.Fatalf("subAgentRegistry 中 %q 不应是 Mutating", name)
		}
	}
	forbiddenInSub := []string{
		"spawn_agent", "shell", "write_file", "edit_file", "replay",
		"rewrite_rules_crud", "breakpoint_rules_crud", "breakpoint_pending",
		"hosts_rules_crud", "ssl_proxying_crud", "capture_control", "proto_schema",
	}
	for _, bad := range forbiddenInSub {
		if _, ok := subReg.Get(bad); ok {
			t.Fatalf("subAgentRegistry 绝不能包含 %q", bad)
		}
	}
	_ = mcpsrv.InlineBodyLimit
}

// 回归测试：修复 P0（跨源 spool 串读、throttle 丢全局 DeviceScope/DeviceIDs、list_flows 协议重叠）
// 与 P1（非 gRPC HTTP Protobuf 自动解压 Content-Encoding、UTF-8 安全截断、非 live 超大报文续读 source 提示、tunCtrl 并发安全）。
func TestUpgrade_AuditFixes_P0AndP1(t *testing.T) {
	s, srv, _ := newTestUISrvWithHistory(t)
	srv.SetBodySpool(filepath.Join(t.TempDir(), "spool"), true, 64<<20, 256<<20)
	go func() { _ = srv.Start() }()
	defer srv.Shutdown()

	for i := 0; i < 40; i++ {
		if tc, err := net.DialTimeout("tcp", srv.Addr, 100*time.Millisecond); err == nil {
			_ = tc.Close()
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	ctx := context.Background()

	// 1) P0-1: 跨数据源不串读 live 的落盘正文（同名 flowId）
	liveBigBody := "LIVE-SPOOL-SECRET-" + strings.Repeat("L", 600*1024)
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = io.WriteString(w, liveBigBody)
	}))
	defer ts.Close()

	proxyURL, _ := url.Parse("http://" + srv.Addr)
	pcli := &http.Client{
		Transport: &http.Transport{Proxy: http.ProxyURL(proxyURL)},
		Timeout:   10 * time.Second,
	}
	resp, err := pcli.Get(ts.URL + "/live-big")
	if err != nil {
		t.Fatalf("代理请求造 live 大正文会话失败: %v", err)
	}
	_, _ = io.ReadAll(resp.Body)
	_ = resp.Body.Close()

	var liveFlow *proxy.Flow
	for i := 0; i < 40; i++ {
		for _, fl := range s.srv.Flows() {
			if fl != nil && strings.Contains(fl.URL, "/live-big") {
				liveFlow = fl
				break
			}
		}
		if liveFlow != nil {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if liveFlow == nil {
		t.Fatal("未在 live 列表找到 /live-big 会话")
	}
	if _, ok := s.srv.BodyFilePath(liveFlow.ID); !ok {
		t.Fatalf("预期 live flow %s 已写入 BodyFilePath", liveFlow.ID)
	}

	// 导入标签中放一条与 live 同 ID 的会话
	impJSON, _ := json.Marshal([]map[string]any{{
		"id":          liveFlow.ID,
		"method":      "GET",
		"url":         testURL("https", "import.local", "/same-id"),
		"statusCode":  200,
		"protocol":    "HTTP/1.1",
		"respHeaders": [][2]string{{"Content-Type", "text/plain"}},
		"respBody":    "IMPORT-OWN-BODY-ONLY",
	}})
	tab, err := s.importTabs.OpenMemory(string(impJSON), "collide.flow", "flow")
	if err != nil {
		t.Fatalf("OpenMemory: %v", err)
	}
	// 历史批次中也放一条与 live 同 ID 的会话（不写独立 resp.bin，仅内存正文）
	if _, _, err := s.hist.Save(history.SaveInput{
		AppRunID:  "batch-collide",
		StartedAt: 1700000090000,
		Flows: []history.FlowInput{{
			Flow: &proxy.Flow{
				ID:          liveFlow.ID,
				Method:      "GET",
				URL:         testURL("https", "hist.local", "/same-id"),
				StatusCode:  200,
				Protocol:    "HTTP/1.1",
				RespHeaders: [][2]string{{"Content-Type", "text/plain"}},
				RespBody:    "HISTORY-OWN-BODY-ONLY",
			},
		}},
	}); err != nil {
		t.Fatalf("hist.Save: %v", err)
	}

	getRaw := s.aiToolGetRaw()
	rawImp, err := getRaw.Run(ctx, json.RawMessage(`{"flowId":"`+liveFlow.ID+`","source":"`+tab.ID+`","side":"resp"}`))
	if err != nil {
		t.Fatalf("get_raw(importTab): %v", err)
	}
	if !strings.Contains(rawImp, "IMPORT-OWN-BODY-ONLY") || strings.Contains(rawImp, "LIVE-SPOOL-SECRET") {
		t.Fatalf("导入标签串读了 live spool 正文:\n%s", rawImp)
	}
	rawHist, err := getRaw.Run(ctx, json.RawMessage(`{"flowId":"`+liveFlow.ID+`","source":"batch-collide","side":"resp"}`))
	if err != nil {
		t.Fatalf("get_raw(history): %v", err)
	}
	if !strings.Contains(rawHist, "HISTORY-OWN-BODY-ONLY") || strings.Contains(rawHist, "LIVE-SPOOL-SECRET") {
		t.Fatalf("历史批次串读了 live spool 正文:\n%s", rawHist)
	}

	// 2) P0-2: throttle_rules_crud 所有写操作必须保留全局 DeviceScope / DeviceIDs
	s.srv.SetThrottleConfig(&proxy.ThrottleConfig{
		Enabled:     false,
		Index:       -1,
		DeviceScope: proxy.ThrottleDeviceSelected,
		DeviceIDs:   []string{"ip:10.0.0.99"},
	})
	assertThrottleScopeIntact := func(step string) {
		t.Helper()
		cfg := s.srv.ThrottleConfig()
		if cfg.DeviceScope != proxy.ThrottleDeviceSelected || len(cfg.DeviceIDs) != 1 || cfg.DeviceIDs[0] != "ip:10.0.0.99" {
			t.Fatalf("throttle %s 后全局设备范围丢失: scope=%q ids=%v", step, cfg.DeviceScope, cfg.DeviceIDs)
		}
	}
	thTool := s.aiToolThrottle()
	if _, err := thTool.Run(ctx, json.RawMessage(`{"action":"add","item":{"id":"th-1","name":"P1","host":"a.local","mode":"3g"}}`)); err != nil {
		t.Fatalf("throttle add: %v", err)
	}
	assertThrottleScopeIntact("add")
	if _, err := thTool.Run(ctx, json.RawMessage(`{"action":"setEnabled","enabled":true}`)); err != nil {
		t.Fatalf("throttle setEnabled: %v", err)
	}
	assertThrottleScopeIntact("setEnabled")
	if _, err := thTool.Run(ctx, json.RawMessage(`{"action":"setActive","id":"th-1"}`)); err != nil {
		t.Fatalf("throttle setActive: %v", err)
	}
	assertThrottleScopeIntact("setActive")
	if _, err := thTool.Run(ctx, json.RawMessage(`{"action":"update","id":"th-1","item":{"name":"P1-mod"}}`)); err != nil {
		t.Fatalf("throttle update: %v", err)
	}
	assertThrottleScopeIntact("update")
	if _, err := thTool.Run(ctx, json.RawMessage(`{"action":"delete","id":"th-1"}`)); err != nil {
		t.Fatalf("throttle delete: %v", err)
	}
	assertThrottleScopeIntact("delete")

	// 独立模式下 setActive 报错文案清晰
	s.srv.SetAIEnabled(true)
	s.srv.SetAIFeature(proxy.AIFeatureThrottle, true)
	if _, err := thTool.Run(ctx, json.RawMessage(`{"action":"setActive","id":"th-1"}`)); err == nil || !strings.Contains(err.Error(), "独立模式下限速规则") {
		t.Fatalf("独立模式 throttle setActive 报错文案不符预期: %v", err)
	}
	s.srv.SetAIFeature(proxy.AIFeatureThrottle, false)
	s.srv.SetAIEnabled(false)

	// 3) P0-3: list_flows 的 protocol 精确区分 http vs https、ws vs wss
	protoFlows := []*proxy.Flow{
		{ID: "p-http", Method: "GET", Scheme: "http", Protocol: "HTTP/1.1", URL: testURL("http", "a.local", "/plain"), StatusCode: 200},
		{ID: "p-https", Method: "GET", Scheme: "https", Protocol: "HTTP/1.1", URL: testURL("https", "a.local", "/tls"), StatusCode: 200},
		{ID: "p-ws", Method: "GET", Scheme: "http", Protocol: "HTTP/1.1", URL: testURL("ws", "a.local", "/ws"), StatusCode: 101, IsWebSocket: true},
		{ID: "p-wss-https", Method: "GET", Scheme: "https", Protocol: "HTTP/1.1", URL: testURL("wss", "a.local", "/wss1"), StatusCode: 101, IsWebSocket: true},
		{ID: "p-wss-wss", Method: "GET", Scheme: "wss", Protocol: "HTTP/1.1", URL: testURL("wss", "a.local", "/wss2"), StatusCode: 101, IsWebSocket: true},
	}
	onlyHTTP := listFlowsTextWithOpts(protoFlows, listFlowsOpts{Protocol: "http"})
	if !strings.Contains(onlyHTTP, "p-http") || strings.Contains(onlyHTTP, "p-https") {
		t.Fatalf("protocol=http 不应命中 HTTPS/1.1:\n%s", onlyHTTP)
	}
	onlyWS := listFlowsTextWithOpts(protoFlows, listFlowsOpts{Protocol: "ws"})
	if !strings.Contains(onlyWS, "p-ws") || strings.Contains(onlyWS, "p-wss-https") || strings.Contains(onlyWS, "p-wss-wss") {
		t.Fatalf("protocol=ws 不应命中 WSS:\n%s", onlyWS)
	}
	onlyWSS := listFlowsTextWithOpts(protoFlows, listFlowsOpts{Protocol: "wss"})
	if !strings.Contains(onlyWSS, "p-wss-https") || !strings.Contains(onlyWSS, "p-wss-wss") || strings.Contains(onlyWSS, "p-ws ") {
		t.Fatalf("protocol=wss 应命中全部 WSS 且不含 WS:\n%s", onlyWSS)
	}

	// 4) P1-1: decode_protobuf 对非 gRPC 普通 HTTP Protobuf 自动解压 Content-Encoding: gzip
	// 裸 Protobuf wire: field 1 (string) = "hello-pb" => tag 0x0a, len 0x08, "hello-pb"
	rawPB := append([]byte{0x0a, 0x08}, []byte("hello-pb")...)
	gzPB := gzipBytesForTest(t, rawPB)
	if _, _, err := s.hist.Save(history.SaveInput{
		AppRunID:  "batch-pb-gz",
		StartedAt: 1700000095000,
		Flows: []history.FlowInput{{
			Flow: &proxy.Flow{
				ID:     "pb-gz-1",
				Method: "POST",
				URL:    testURL("https", "api.pb.local", "/user"),
				Host:   "api.pb.local",
				Path:   "/user",
				RespHeaders: [][2]string{
					{"Content-Type", "application/x-protobuf"},
					{"Content-Encoding", "gzip"},
				},
				RespBodyBase64: base64.StdEncoding.EncodeToString(gzPB),
			},
		}},
	}); err != nil {
		t.Fatalf("hist.Save pb-gz: %v", err)
	}
	decTool := s.aiToolDecodeProtobuf()
	decOut, err := decTool.Run(ctx, json.RawMessage(`{"flowId":"pb-gz-1","source":"batch-pb-gz","side":"resp"}`))
	if err != nil {
		t.Fatalf("decode_protobuf(gzip HTTP protobuf) 失败: %v", err)
	}
	if !strings.Contains(decOut, "hello-pb") {
		t.Fatalf("decode_protobuf 未正确解压并还原字段:\n%s", decOut)
	}

	// 5) P1-2 & P1-3: UTF-8 安全截断 + 非 live 源超 16MB 续读提示携带 source
	cnStr := strings.Repeat("汉", 2000) // 6000 字节，在 4096 / 2000 / 8192 等非 3 的倍数处截断
	trimmedStr, cut := trimUTF8Prefix(cnStr, 4096)
	if !cut || len(trimmedStr) > 4096 || !utf8.ValidString(trimmedStr) {
		t.Fatalf("trimUTF8Prefix 截断非法: cut=%v len=%d valid=%v", cut, len(trimmedStr), utf8.ValidString(trimmedStr))
	}
	capped := capStreamText(cnStr, len(cnStr))
	if !utf8.ValidString(capped) {
		t.Fatalf("capStreamText 截断后出现非法 UTF-8")
	}
	overHint := renderOversizedBody("f-big", "batch-big", "resp", "text/plain", []byte("abc"), 20<<20)
	if !strings.Contains(overHint, `source="batch-big"`) || !strings.Contains(overHint, `offset=3`) {
		t.Fatalf("非 live 源超 16MB 提示应携带 source 与精确 offset:\n%s", overHint)
	}
	liveOverHint := renderOversizedBody("f-big", "live", "resp", "text/plain", []byte("abc"), 20<<20)
	if strings.Contains(liveOverHint, `source=`) {
		t.Fatalf("live 源超 16MB 提示无需赘余 source:\n%s", liveOverHint)
	}

	// 6) P1-4: appConfigTUN 并发懒初始化安全
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = s.appConfigTUN()
		}()
	}
	wg.Wait()
}

// 回归测试：get_flow_stream 单帧完整读取（seq / offset / maxBytes / encoding）与列表模式 seq 提示。
func TestUpgrade_GetFlowStream_SingleWSMsg(t *testing.T) {
	dir := t.TempDir()
	s := newAIServerIn(t, dir)
	s.hist = history.New(filepath.Join(dir, "history"))
	ctx := context.Background()

	longText := "HEAD-" + strings.Repeat("A", 5000) + "-TAIL"
	binPayload := []byte{0x01, 0x02, 0xde, 0xad, 0xbe, 0xef, 0xfe, 0xed}
	wsJSON, _ := json.Marshal(map[string]any{
		"open":    false,
		"total":   2,
		"dropped": 0,
		"messages": []map[string]any{
			{"seq": 0, "dir": "down", "kind": "text", "size": len(longText), "text": longText},
			{"seq": 1, "dir": "down", "kind": "binary", "size": len(binPayload), "rawB64": base64.StdEncoding.EncodeToString(binPayload)},
		},
	})
	if _, _, err := s.hist.Save(history.SaveInput{
		AppRunID:  "batch-ws-single",
		StartedAt: 1700000090000,
		Flows: []history.FlowInput{
			{Flow: &proxy.Flow{ID: "ws-full-1", Method: "GET", URL: testURL("wss", "ws.local", "/full"), IsWebSocket: true}, WSJSON: wsJSON},
		},
	}); err != nil {
		t.Fatalf("hist.Save: %v", err)
	}

	tool := s.aiToolGetFlowStream()

	// 1. 列表模式应对超长文本帧与二进制帧提示传 seq=N 读取完整内容
	listOut, err := tool.Run(ctx, json.RawMessage(`{"flowId":"ws-full-1","source":"batch-ws-single","kind":"ws"}`))
	if err != nil {
		t.Fatalf("list ws: %v", err)
	}
	for _, want := range []string{"seq=0", "seq=1"} {
		if !strings.Contains(listOut, want) {
			t.Fatalf("列表摘要缺少 %q 完整读取提示:\n%s", want, listOut)
		}
	}

	// 2. 单帧模式：读取完整超长文本（含 TAIL），并支持 offset/maxBytes 分段续读
	part1, err := tool.Run(ctx, json.RawMessage(`{"flowId":"ws-full-1","source":"batch-ws-single","seq":0,"offset":0,"maxBytes":2048}`))
	if err != nil {
		t.Fatalf("seq=0 part1: %v", err)
	}
	if !strings.Contains(part1, "kind=ws_msg") || !strings.Contains(part1, "HEAD-") || !strings.Contains(part1, "offset=2048") {
		t.Fatalf("seq=0 part1 输出异常:\n%s", part1)
	}
	partFull, err := tool.Run(ctx, json.RawMessage(`{"flowId":"ws-full-1","source":"batch-ws-single","seq":0,"offset":0,"maxBytes":32768}`))
	if err != nil {
		t.Fatalf("seq=0 full: %v", err)
	}
	if !strings.Contains(partFull, "HEAD-") || !strings.Contains(partFull, "-TAIL") {
		t.Fatalf("seq=0 未返回完整首尾:\n%s", partFull)
	}

	// 3. 单帧模式：二进制帧 auto(hex) 与 base64 均无损还原
	binHex, err := tool.Run(ctx, json.RawMessage(`{"flowId":"ws-full-1","source":"batch-ws-single","seq":1}`))
	if err != nil {
		t.Fatalf("seq=1 auto: %v", err)
	}
	if !strings.Contains(binHex, "encoding=hex") || !strings.Contains(binHex, "0102deadbeeffeed") {
		t.Fatalf("seq=1 hex 输出异常:\n%s", binHex)
	}
	binB64, err := tool.Run(ctx, json.RawMessage(`{"flowId":"ws-full-1","source":"batch-ws-single","seq":1,"encoding":"base64"}`))
	if err != nil {
		t.Fatalf("seq=1 base64: %v", err)
	}
	wantB64 := base64.StdEncoding.EncodeToString(binPayload)
	if !strings.Contains(binB64, "encoding=base64") || !strings.Contains(binB64, wantB64) {
		t.Fatalf("seq=1 base64 输出异常:\n%s", binB64)
	}
}
