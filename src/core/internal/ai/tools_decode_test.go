package ai

import (
	"bytes"
	"compress/flate"
	"compress/gzip"
	"compress/zlib"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/url"
	"strings"
	"testing"
)

func TestDecodeDataTool(t *testing.T) {
	tools := DecodeTools()
	if len(tools) != 1 || tools[0].Name != "decode_data" {
		t.Fatalf("DecodeTools 异常: %+v", tools)
	}
	dt := tools[0]
	if dt.Mutating {
		t.Fatal("decode_data 必须是只读工具（Mutating=false）")
	}
	ctx := context.Background()

	// 1. Base64 + JSON 自动美化
	sampleB64 := base64.StdEncoding.EncodeToString([]byte(`{"v":"V3","u":233043655,"t":1797917342,"a":"web"}`))
	out, err := dt.Run(ctx, mustJSON(t, map[string]any{"input": sampleB64}))
	if err != nil {
		t.Fatalf("auto base64: %v", err)
	}
	if !strings.Contains(out, `"v": "V3"`) || !strings.Contains(out, `"t": 1797917342`) {
		t.Fatalf("base64 解码异常:\n%s", out)
	}

	// 2. 批量时间戳（秒 + 毫秒）
	tsOut, err := dt.Run(ctx, mustJSON(t, map[string]any{
		"input": "(1797917342, 1797918867, 1702396414000)",
	}))
	if err != nil {
		t.Fatalf("timestamp: %v", err)
	}
	if !strings.Contains(tsOut, "mode=timestamp") || !strings.Contains(tsOut, "count=3") || !strings.Contains(tsOut, "UTC:") {
		t.Fatalf("timestamp 输出异常:\n%s", tsOut)
	}

	// 3. JWT 自动识别 + 时间声明解析
	jwtHdr := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"HS256","typ":"JWT"}`))
	jwtPay := base64.RawURLEncoding.EncodeToString([]byte(`{"sub":"alice","iat":1700000000,"exp":1700003600}`))
	jwtStr := "Bearer " + jwtHdr + "." + jwtPay + ".sig_demo"
	jwtOut, err := dt.Run(ctx, mustJSON(t, map[string]any{"input": jwtStr}))
	if err != nil {
		t.Fatalf("jwt: %v", err)
	}
	if !strings.Contains(jwtOut, "mode=jwt") || !strings.Contains(jwtOut, `"sub": "alice"`) || !strings.Contains(jwtOut, "exp=1700003600") {
		t.Fatalf("jwt 输出异常:\n%s", jwtOut)
	}

	// 4. 链式解码：url -> base64 -> gzip
	var gzBuf bytes.Buffer
	gw := gzip.NewWriter(&gzBuf)
	_, _ = gw.Write([]byte(`{"ok":true,"msg":"你好世界"}`))
	_ = gw.Close()
	chainedInput := url.QueryEscape(base64.StdEncoding.EncodeToString(gzBuf.Bytes()))
	chainOut, err := dt.Run(ctx, mustJSON(t, map[string]any{
		"input": chainedInput,
		"steps": []string{"url", "base64", "gzip"},
	}))
	if err != nil {
		t.Fatalf("chained url->base64->gzip: %v", err)
	}
	if !strings.Contains(chainOut, `"msg": "你好世界"`) {
		t.Fatalf("链式解码输出异常:\n%s", chainOut)
	}

	// 5. zlib 与 raw deflate
	var zlBuf bytes.Buffer
	zw := zlib.NewWriter(&zlBuf)
	_, _ = zw.Write([]byte("zlib-hello"))
	_ = zw.Close()
	zlOut, err := dt.Run(ctx, mustJSON(t, map[string]any{
		"input": base64.StdEncoding.EncodeToString(zlBuf.Bytes()),
		"mode":  "zlib",
	}))
	if err != nil || !strings.Contains(zlOut, "zlib-hello") {
		t.Fatalf("zlib 解压异常: err=%v out=%s", err, zlOut)
	}

	var flBuf bytes.Buffer
	fw, _ := flate.NewWriter(&flBuf, flate.DefaultCompression)
	_, _ = fw.Write([]byte("deflate-hello"))
	_ = fw.Close()
	flOut, err := dt.Run(ctx, mustJSON(t, map[string]any{
		"input": base64.StdEncoding.EncodeToString(flBuf.Bytes()),
		"mode":  "deflate",
	}))
	if err != nil || !strings.Contains(flOut, "deflate-hello") {
		t.Fatalf("deflate 解压异常: err=%v out=%s", err, flOut)
	}

	// 6. Unicode（含代理对）与 Hex
	uniOut, err := dt.Run(ctx, mustJSON(t, map[string]any{"input": `\u4f60\u597d\uD83D\uDE00`}))
	if err != nil || !strings.Contains(uniOut, "你好😀") {
		t.Fatalf("unicode 解码异常: err=%v out=%s", err, uniOut)
	}
	hexOut, err := dt.Run(ctx, mustJSON(t, map[string]any{"input": "68 65 6c 6c 6f", "mode": "hex"}))
	if err != nil || !strings.Contains(hexOut, "hello") {
		t.Fatalf("hex 解码异常: err=%v out=%s", err, hexOut)
	}
}

func mustJSON(t *testing.T, v any) json.RawMessage {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("json.Marshal: %v", err)
	}
	return b
}
