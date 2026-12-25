package uisrv

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"qing/core/internal/history"
	"qing/core/internal/proxy"
)

func TestLiteFlowDetail_ZeroByteStrictStripAndSniff(t *testing.T) {
	pngMagic := []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d}
	cases := []struct {
		name      string
		flow      *proxy.Flow
		wantReqS  string
		wantRespS string
		wantReqL  bool
		wantRespL bool
	}{
		{
			name: "tiny_json_stripped",
			flow: &proxy.Flow{
				ID:          "f-1",
				ReqHeaders:  [][2]string{{"Content-Type", "application/json"}},
				ReqBody:     `{"a":1}`,
				RespHeaders: [][2]string{{"Content-Type", "text/plain"}},
				RespBody:    `{"ok":true}`,
			},
			wantReqS:  "json",
			wantRespS: "json",
			wantReqL:  true,
			wantRespL: true,
		},
		{
			name: "html_and_svg_sniffed",
			flow: &proxy.Flow{
				ID:          "f-2",
				ReqHeaders:  [][2]string{{"Content-Type", "text/plain"}},
				ReqBody:     "<!DOCTYPE html><html></html>",
				RespHeaders: [][2]string{{"Content-Type", "image/svg+xml"}},
				RespBody:    "<svg></svg>",
			},
			wantReqS:  "html",
			wantRespS: "svg",
			wantReqL:  true,
			wantRespL: true,
		},
		{
			name: "form_and_image_b64_stripped",
			flow: &proxy.Flow{
				ID:             "f-3",
				ReqHeaders:     [][2]string{{"Content-Type", "text/plain"}},
				ReqBody:        "foo=1&bar=2",
				RespHeaders:    [][2]string{{"Content-Type", "application/octet-stream"}},
				RespBodyBase64: base64.StdEncoding.EncodeToString(pngMagic),
			},
			wantReqS:  "form",
			wantRespS: "image",
			wantReqL:  true,
			wantRespL: true,
		},
		{
			name: "empty_bodies_stay_non_lite",
			flow: &proxy.Flow{
				ID:          "f-4",
				ReqHeaders:  [][2]string{{"Host", "example.com"}},
				RespHeaders: [][2]string{{"Server", "test"}},
			},
			wantReqL:  false,
			wantRespL: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			origReq := tc.flow.ReqBody
			origResp := tc.flow.RespBody
			lite := liteFlowDetail(tc.flow)

			if tc.flow.ReqBody != origReq || tc.flow.RespBody != origResp {
				t.Fatalf("liteFlowDetail mutated original flow")
			}
			if lite.ReqBody != "" || lite.ReqBodyBase64 != "" || lite.ReqBodyRawB64 != "" {
				t.Fatalf("request body not stripped: %+v", lite)
			}
			if lite.RespBody != "" || lite.RespBodyBase64 != "" {
				t.Fatalf("response body not stripped: %+v", lite)
			}
			if lite.ReqBodyLite != tc.wantReqL || lite.RespBodyLite != tc.wantRespL {
				t.Fatalf("lite flags = (%v,%v), want (%v,%v)", lite.ReqBodyLite, lite.RespBodyLite, tc.wantReqL, tc.wantRespL)
			}
			if lite.ReqBodySniff != tc.wantReqS || lite.RespBodySniff != tc.wantRespS {
				t.Fatalf("sniff = (%q,%q), want (%q,%q)", lite.ReqBodySniff, lite.RespBodySniff, tc.wantReqS, tc.wantRespS)
			}
		})
	}
}

func TestLiteFlowDetail_BreakpointSnapshotsAndDecoded(t *testing.T) {
	origBody := `{"from":"upstream"}`
	draftBody := `{"from":"draft"}`
	f := &proxy.Flow{
		ID:          "bp-1",
		URL:         "https://example.com/api",
		Path:        "/api",
		RespHeaders: [][2]string{{"Content-Type", "application/json"}},
		RespBody:    `{"from":"final"}`,
		RespOrig: &proxy.RespSnapshot{
			StatusCode:  200,
			Headers:     [][2]string{{"Content-Type", "application/json"}},
			Body:        origBody,
			ContentType: "application/json",
		},
		RespDraft: &proxy.RespSnapshot{
			StatusCode:  201,
			Headers:     [][2]string{{"Content-Type", "application/json"}},
			Body:        draftBody,
			ContentType: "application/json",
		},
	}

	lite := liteFlowDetail(f)
	if lite.RespOrig == nil || !lite.RespOrig.BodyLite || lite.RespOrig.Body != "" || lite.RespOrig.BodySniff != "json" {
		t.Fatalf("unexpected lite RespOrig: %+v", lite.RespOrig)
	}
	if lite.RespDraft == nil || !lite.RespDraft.BodyLite || lite.RespDraft.Body != "" || lite.RespDraft.BodySniff != "json" {
		t.Fatalf("unexpected lite RespDraft: %+v", lite.RespDraft)
	}
	if f.RespOrig.Body != origBody || f.RespDraft.Body != draftBody {
		t.Fatalf("liteFlowDetail mutated original snapshots")
	}

	for _, tc := range []struct {
		name string
		snap *proxy.RespSnapshot
		want string
	}{
		{"orig", f.RespOrig, origBody},
		{"draft", f.RespDraft, draftBody},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodGet, "/api/flow/bp-1/body/decoded?side="+tc.name, nil)
			serveRespSnapshotDecoded(rec, req, tc.snap, "", f.URL, f.Path)
			if rec.Code != http.StatusOK {
				t.Fatalf("status = %d, want 200 (body=%s)", rec.Code, rec.Body.String())
			}
			if rec.Body.String() != tc.want {
				t.Fatalf("body = %q, want %q", rec.Body.String(), tc.want)
			}
		})
	}
}

func TestHistoryFlowLite_SkipsFlowJSONWhenSummarySufficient(t *testing.T) {
	dir := t.TempDir()
	hs := history.New(dir)
	f := &proxy.Flow{
		ID:           "hf-1",
		Method:       http.MethodPost,
		URL:          "https://example.com/item",
		Path:         "/item",
		ReqHeaders:   [][2]string{{"Content-Type", "application/json"}, {"Cookie", "sid=abc"}},
		ReqBody:      `{"req":true}`,
		RespHeaders:  [][2]string{{"Content-Type", "application/json"}, {"Server", "qing-test"}},
		RespBody:     `{"resp":true}`,
		ReqBodySize:  len(`{"req":true}`),
		RespBodySize: len(`{"resp":true}`),
		StatusCode:   200,
	}
	b, _, err := hs.Save(history.SaveInput{
		Reason: "test",
		Flows:  []history.FlowInput{{Flow: f}},
	})
	if err != nil {
		t.Fatalf("history.Save: %v", err)
	}

	// 删除 flow.json，验证 FlowLite 直接从批次索引 ArchiveSummary 零读盘返回完整头与轻元信息。
	flowJSON := filepath.Join(dir, "batches", b.ID, "flows", f.ID, "flow.json")
	if err := os.Remove(flowJSON); err != nil {
		t.Fatalf("remove flow.json: %v", err)
	}

	got, err := hs.FlowLite(b.ID, f.ID)
	if err != nil {
		t.Fatalf("FlowLite failed after removing flow.json: %v", err)
	}
	if len(got.ReqHeaders) != 2 || len(got.RespHeaders) != 2 {
		t.Fatalf("FlowLite missing headers: req=%+v resp=%+v", got.ReqHeaders, got.RespHeaders)
	}
	lite := liteFlowDetail(got)
	if !lite.ReqBodyLite || !lite.RespBodyLite || lite.ReqBody != "" || lite.RespBody != "" {
		t.Fatalf("unexpected lite flow: %+v", lite)
	}
	if lite.ReqBodySniff != "json" || lite.RespBodySniff != "json" {
		t.Fatalf("unexpected sniff: req=%q resp=%q", lite.ReqBodySniff, lite.RespBodySniff)
	}
}

func TestImportTabFlowLite_ZeroByteStrip(t *testing.T) {
	srv := newTestServerWithProxy(t)
	if srv.importTabs == nil {
		t.Skip("importTabs store not initialized in test server")
	}
	har := `{"log":{"version":"1.2","entries":[{"request":{"method":"GET","url":"https://example.com/hello","headers":[]},"response":{"status":200,"statusText":"OK","headers":[{"name":"Content-Type","value":"application/json"}],"content":{"mimeType":"application/json","text":"{\"msg\":\"hi\"}"}}}]}}`
	tab, err := srv.importTabs.OpenMemory(har, "test.har", "har")
	if err != nil {
		t.Fatalf("OpenMemory import tab: %v", err)
	}
	if len(tab.Flows) == 0 {
		t.Fatalf("import tab has no flows")
	}
	fid := tab.Flows[0].ID

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/import-tabs/"+tab.ID+"/flow/"+fid+"?lite=1", nil)
	srv.handleImportTabFlow(rec, req, tab.ID, fid)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	var got proxy.Flow
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if !got.RespBodyLite || got.RespBody != "" || got.RespBodySniff != "json" {
		t.Fatalf("unexpected import tab lite flow: %+v", got)
	}

	recDec := httptest.NewRecorder()
	reqDec := httptest.NewRequest(http.MethodGet, "/api/import-tabs/"+tab.ID+"/flow/"+fid+"/body/decoded", nil)
	srv.handleImportTabBodyDecoded(recDec, reqDec, tab.ID, fid)
	if recDec.Code != http.StatusOK {
		t.Fatalf("decoded status = %d, want 200", recDec.Code)
	}
	if recDec.Body.String() != `{"msg":"hi"}` {
		t.Fatalf("decoded body = %q, want %q", recDec.Body.String(), `{"msg":"hi"}`)
	}
}
