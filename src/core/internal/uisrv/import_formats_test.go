package uisrv

import (
	"archive/zip"
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"qing/core/internal/certmgr"
	"qing/core/internal/i18n"
	"qing/core/internal/proxy"
	"strings"
	"testing"
	"time"
)

func buildTestSAZ(t *testing.T, entries map[string][]byte, encrypt bool, method uint16) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, content := range entries {
		var (
			w   ioWriterCloser
			err error
		)
		if encrypt || method != 0 {
			m := method
			if m == 0 || m == zipMethodWinAES {
				m = zip.Store
			}
			flags := uint16(0)
			if encrypt {
				flags = 0x1
			}
			fh := &zip.FileHeader{Name: name, Method: m, Flags: flags}
			w, err = zw.CreateHeader(fh)
		} else {
			w, err = zw.Create(name)
		}
		if err != nil {
			t.Fatalf("zip create %s: %v", name, err)
		}
		if _, err := w.Write(content); err != nil {
			t.Fatalf("zip write %s: %v", name, err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("zip close: %v", err)
	}
	raw := buf.Bytes()
	if method == zipMethodWinAES {
		// archive/zip.Writer 不支持直接写出 WinZip AES(99)，先按 Store 写出再改写本地头与中央目录头中的 Method 字段。
		raw = append([]byte(nil), raw...)
		for i := 0; i+12 <= len(raw); i++ {
			if raw[i] == 'P' && raw[i+1] == 'K' && raw[i+2] == 0x03 && raw[i+3] == 0x04 {
				raw[i+8] = byte(zipMethodWinAES)
				raw[i+9] = 0
			} else if raw[i] == 'P' && raw[i+1] == 'K' && raw[i+2] == 0x01 && raw[i+3] == 0x02 {
				raw[i+10] = byte(zipMethodWinAES)
				raw[i+11] = 0
			}
		}
	}
	return raw
}

type ioWriterCloser interface {
	Write([]byte) (int, error)
}

func gzipBytes(t *testing.T, src []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	gw := gzip.NewWriter(&buf)
	if _, err := gw.Write(src); err != nil {
		t.Fatal(err)
	}
	if err := gw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestParseSAZ_NormalNumericOrderSkipConnectGzipBOMAndWarnings(t *testing.T) {
	gzResp := gzipBytes(t, []byte(`{"gzip":true}`))
	var resp10 bytes.Buffer
	resp10.WriteString("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Encoding: gzip\r\n\r\n")
	resp10.Write(gzResp)

	bom := []byte{0xEF, 0xBB, 0xBF}
	raw := buildTestSAZ(t, map[string][]byte{
		"raw/1_c.txt":  []byte("CONNECT demo.test:443 HTTP/1.1\r\nHost: demo.test:443\r\n\r\n"),
		"raw/1_s.txt":  []byte("HTTP/1.1 200 Connection Established\r\n\r\n"),
		"raw/10_c.txt": append(append([]byte(nil), bom...), []byte("GET /ten HTTP/1.1\r\nHost: demo.test\r\n\r\n")...),
		"raw/10_s.txt": resp10.Bytes(),
		"raw/2_c.txt":  []byte("GET /two HTTP/1.1\r\nHost: demo.test\r\n\r\n"),
		"raw/2_s.txt":  []byte("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 15\r\n\r\n{\"ok\":true,\"n\":1}"),
		"raw/2_m.xml":  []byte(`<Session SID="2"><PipeInfo ServerIP="93.184.216.34"/><Timers ClientBeginRequest="2026-12-23T08:00:00.000Z" ServerDoneResponse="2026-12-23T08:00:00.120Z"/></Session>`),
		"raw/3_c.txt":  []byte("NOT_AN_HTTP_REQUEST"),
	}, false, 0)

	flows, kind, warns, err := parseImportContent(raw, "")
	if err != nil {
		t.Fatalf("parseImportContent failed: %v", err)
	}
	if kind != "saz" {
		t.Fatalf("expected kind=saz, got %q", kind)
	}
	if len(flows) != 2 {
		t.Fatalf("expected 2 flows after skipping CONNECT & bad entry, got %d", len(flows))
	}
	if flows[0].Path != "/two" || flows[1].Path != "/ten" {
		t.Fatalf("expected numeric order [/two, /ten], got [%s, %s]", flows[0].Path, flows[1].Path)
	}
	if flows[0].Host != "demo.test" || flows[0].StatusCode != 200 || flows[0].ServerIP != "93.184.216.34" || flows[0].DurationMs != 120 {
		t.Fatalf("unexpected flow[0]: %+v", flows[0])
	}
	if flows[1].RespBody != `{"gzip":true}` {
		t.Fatalf("expected gzip resp decoded to json, got %q", flows[1].RespBody)
	}
	if len(warns) == 0 {
		t.Fatalf("expected warnings for invalid entry")
	}
}

func TestParseSAZ_EncryptedRejectedWithDedicatedKey(t *testing.T) {
	rawFlag := buildTestSAZ(t, map[string][]byte{
		"raw/0001_c.txt": []byte("GET / HTTP/1.1\r\nHost: demo.test\r\n\r\n"),
	}, true, 0)
	_, _, _, err := parseImportContent(rawFlag, "saz")
	if err == nil {
		t.Fatalf("expected error for encrypted saz (flag 0x1)")
	}
	wantMsg := i18n.TActive(i18n.KeyCoreImpSazEncrypted)
	if err.Error() != wantMsg {
		t.Fatalf("expected %q, got %q", wantMsg, err.Error())
	}

	rawAES := buildTestSAZ(t, map[string][]byte{
		"raw/0001_c.txt": []byte("GET / HTTP/1.1\r\nHost: demo.test\r\n\r\n"),
	}, false, zipMethodWinAES)
	_, _, _, errAES := parseImportContent(rawAES, "")
	if errAES == nil || errAES.Error() != wantMsg {
		t.Fatalf("expected %q for WinZip AES method=99, got %v", wantMsg, errAES)
	}
}

func TestParseCHLSJ_WrappedAndNativeArrayFormats(t *testing.T) {
	binBytes := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0xFF}
	binB64 := base64.StdEncoding.EncodeToString(binBytes)
	wrapped := []byte(`{
  "sessions": [
    {
      "method": "POST",
      "scheme": "https",
      "host": "api.test",
      "path": "/v1/items",
      "protocol": "HTTP/1.1",
      "responseCode": 201,
      "status": "201 Created",
      "serverAddress": "1.2.3.4",
      "durations": {"total": 45},
      "request": {
        "headers": [{"name": "Content-Type", "value": "application/json"}],
        "body": {"text": "{\"a\":1}"}
      },
      "response": {
        "headers": [{"name": "Content-Type", "value": "application/json"}],
        "body": {"text": "eyJvayI6dHJ1ZX0=", "encoded": "base64"}
      }
    },
    {
      "method": "GET",
      "scheme": "https",
      "host": "img.test",
      "path": "/a.png",
      "responseCode": 200,
      "response": {
        "headers": [{"name": "Content-Type", "value": "image/png"}],
        "body": {"text": "` + binB64 + `", "encoded": true}
      }
    },
    {
      "method": "GET",
      "path": "/missing-host"
    }
  ]
}`)
	flows, kind, warns, err := parseImportContent(wrapped, "")
	if err != nil {
		t.Fatalf("parseCHLSJ wrapped failed: %v", err)
	}
	if kind != "chlsj" {
		t.Fatalf("expected kind=chlsj, got %q", kind)
	}
	if len(flows) != 2 {
		t.Fatalf("expected 2 flows, got %d", len(flows))
	}
	if flows[0].RespBody != `{"ok":true}` || flows[0].DurationMs != 45 || flows[0].StatusCode != 201 {
		t.Fatalf("unexpected chlsj flow[0]: %+v", flows[0])
	}
	if flows[1].RespBodyBase64 != binB64 {
		t.Fatalf("expected image RespBodyBase64=%q, got %q", binB64, flows[1].RespBodyBase64)
	}
	if len(warns) != 1 {
		t.Fatalf("expected 1 warning, got %v", warns)
	}

	native := []byte(`[
  {
    "status": "COMPLETE",
    "method": "GET",
    "protocolVersion": "HTTP/2.0",
    "scheme": "https",
    "host": "native.test",
    "actualPort": 8443,
    "path": "/search",
    "query": "q=qing&p=1",
    "remoteAddress": "10.0.0.8",
    "times": {"start": "2026-12-23T08:00:00.000Z"},
    "durations": {"total": 77},
    "request": {
      "header": {"headers": [{"name": "Accept", "value": "application/json"}]}
    },
    "response": {
      "status": 200,
      "mimeType": "application/json",
      "header": {"firstLine": "HTTP/2.0 200 OK", "headers": [{"name": "Content-Type", "value": "application/json"}]},
      "body": {"text": "eyJoZWxsbyI6IndvcmxkIn0=", "encoded": true}
    }
  }
]`)
	nFlows, nKind, nWarns, nErr := parseImportContent(native, "")
	if nErr != nil {
		t.Fatalf("parseCHLSJ native array failed: %v", nErr)
	}
	if nKind != "chlsj" || len(nFlows) != 1 || len(nWarns) != 0 {
		t.Fatalf("unexpected native result: kind=%q len=%d warns=%v", nKind, len(nFlows), nWarns)
	}
	got := nFlows[0]
	wantURL := "https" + "://native.test:8443/search?q=qing&p=1"
	if got.URL != wantURL || got.StatusCode != 200 || got.RespBody != `{"hello":"world"}` || got.ServerIP != "10.0.0.8" || got.Protocol != "HTTP/2.0" {
		t.Fatalf("unexpected native chlsj flow: %+v", got)
	}

	flowArr := []byte(`[{"id":"f1","method":"GET","url":"http` + `://flow.test/x","host":"flow.test","path":"/x","statusCode":200,"reqHeaders":[["Host","flow.test"]],"respHeaders":[]}]`)
	_, fKind, _, fErr := parseImportContent(flowArr, "")
	if fErr != nil || fKind != "flow" {
		t.Fatalf("expected qing .flow array recognized as flow, got kind=%q err=%v", fKind, fErr)
	}
}

func TestImportTabOpen_DataBase64SAZ(t *testing.T) {
	raw := buildTestSAZ(t, map[string][]byte{
		"raw/0001_c.txt": []byte("GET /ok HTTP/1.1\r\nHost: b64.test\r\n\r\n"),
		"raw/0001_s.txt": []byte("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\nhello-saz"),
	}, false, 0)
	payload, _ := json.Marshal(map[string]any{
		"dataBase64": base64.StdEncoding.EncodeToString(raw),
		"name":       "dropped.saz",
		"kind":       "saz",
	})
	srv := &Server{importTabs: newImportTabStore()}
	req := httptest.NewRequest(http.MethodPost, "/api/import/tab/open", bytes.NewReader(payload))
	rec := httptest.NewRecorder()
	srv.handleImportTabOpen(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var resp struct {
		OK    bool   `json:"ok"`
		Kind  string `json:"kind"`
		Count int    `json:"count"`
		Error string `json:"error"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &resp)
	if !resp.OK || resp.Kind != "saz" || resp.Count != 1 {
		t.Fatalf("unexpected base64 saz open response: %+v", resp)
	}
}

func TestImportTabStore_ReloadSamePathAndExternalOpenNoDuplicateRace(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "sample.chlsj")
	if err := os.WriteFile(p, []byte(`{"sessions":[{"method":"GET","scheme":"http","host":"a.test","path":"/1","responseCode":200}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	store := newImportTabStore()
	tab1, missing, err := store.OpenPath("", p, "")
	if err != nil || missing || len(tab1.Flows) != 1 || tab1.Flows[0].Host != "a.test" {
		t.Fatalf("open 1 failed: tab=%+v missing=%v err=%v", tab1, missing, err)
	}
	if err := os.WriteFile(p, []byte(`{"sessions":[{"method":"GET","scheme":"http","host":"b.test","path":"/2","responseCode":200}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	tab2, missing, err := store.OpenPath("", p, "")
	if err != nil || missing || tab2.ID != tab1.ID || tab2.Flows[0].Host != "b.test" {
		t.Fatalf("open 2 reload failed: tab1=%s tab2=%s host=%s err=%v", tab1.ID, tab2.ID, tab2.Flows[0].Host, err)
	}

	_ = DrainExternalOpenFiles()

	EnqueueExternalOpenFiles([]string{p, p})
	srv := &Server{}
	srv.autoDebugSuppressed.Store(true)
	req := httptest.NewRequest(http.MethodGet, "/api/import/open-pending", nil)
	rec := httptest.NewRecorder()
	srv.handleExternalOpenPending(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "sample.chlsj") {
		t.Fatalf("unexpected pending response: %d %s", rec.Code, rec.Body.String())
	}
	var parsed struct {
		OK                  bool     `json:"ok"`
		Paths               []string `json:"paths"`
		AutoDebugSuppressed bool     `json:"autoDebugSuppressed"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &parsed)
	if !parsed.OK || len(parsed.Paths) != 1 || !parsed.AutoDebugSuppressed {
		t.Fatalf("expected 1 deduped path & autoDebugSuppressed=true, got %+v", parsed)
	}
	rec2 := httptest.NewRecorder()
	srv.handleExternalOpenPending(rec2, httptest.NewRequest(http.MethodGet, "/api/import/open-pending", nil))
	var parsed2 struct {
		OK                  bool     `json:"ok"`
		Paths               []string `json:"paths"`
		AutoDebugSuppressed bool     `json:"autoDebugSuppressed"`
	}
	_ = json.Unmarshal(rec2.Body.Bytes(), &parsed2)
	if len(parsed2.Paths) != 0 || parsed2.AutoDebugSuppressed {
		t.Fatalf("expected empty pending on 2nd drain, got %+v", parsed2)
	}

	sub := subscribeExternalOpen()
	defer unsubscribeExternalOpen(sub)
	EnqueueExternalOpenFiles([]string{p})
	select {
	case ev := <-sub:
		if len(ev.Paths) != 1 || ev.Paths[0] != p {
			t.Fatalf("unexpected sse open-file event: %+v", ev)
		}
	case <-time.After(time.Second):
		t.Fatalf("expected sse open-file event")
	}
	if left := DrainExternalOpenFiles(); len(left) != 0 {
		t.Fatalf("expected pending queue empty when SSE delivered, got %v", left)
	}
}

func TestSuppressAutoDebugOnExternalLaunch_DoesNotMutatePersistedConfig(t *testing.T) {
	cfgDir := t.TempDir()
	t.Setenv("QING_CONFIG_DIR", cfgDir)
	cfgPath := filepath.Join(cfgDir, "config.json")
	if err := os.WriteFile(cfgPath, []byte(`{"autoDebug":true,"capturing":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	certDir := t.TempDir()
	cm, err := certmgr.NewManager(certDir)
	if err != nil {
		t.Fatal(err)
	}
	pSrv := proxy.New("127.0.0.1:0", cm)

	SuppressAutoDebugOnNextLaunch()
	srv := New(pSrv, cm, Config{
		ProxyType: "http",
		ListenIP:  "127.0.0.1",
		Port:      0,
		AutoDebug: false,
		Capturing: false,
	})
	cur := srv.CurrentConfig()
	if cur.Capturing {
		t.Fatalf("expected Capturing=false when suppressed on external file launch")
	}
	if !cur.AutoDebug {
		t.Fatalf("expected persisted AutoDebug=true preserved in config")
	}
	if !srv.autoDebugSuppressed.Load() {
		t.Fatalf("expected autoDebugSuppressed=true when original AutoDebug was true")
	}
	if !srv.bootSuppressAutoDebug {
		t.Fatalf("expected bootSuppressAutoDebug=true when suppressed on external file launch")
	}
}

func TestSuppressAutoDebugOnExternalLaunch_SkipsInitialListenAndReportsStopped(t *testing.T) {
	cfgDir := t.TempDir()
	t.Setenv("QING_CONFIG_DIR", cfgDir)
	cfgPath := filepath.Join(cfgDir, "config.json")
	if err := os.WriteFile(cfgPath, []byte(`{"autoDebug":true,"capturing":true,"systemProxy":true,"sysProxyAuto":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	certDir := t.TempDir()
	cm, err := certmgr.NewManager(certDir)
	if err != nil {
		t.Fatal(err)
	}
	pSrv := proxy.New("127.0.0.1:0", cm)

	SuppressAutoDebugOnNextLaunch()
	srv := New(pSrv, cm, Config{
		ProxyType: "http",
		ListenIP:  "127.0.0.1",
		Port:      0,
		AutoDebug: false,
		Capturing: false,
	})
	srv.ApplyInitialListen()

	if running, _ := pSrv.Status(); running {
		t.Fatalf("expected proxy listener stopped when cold-launched with external file")
	}

	// 消费一次性 toast 标记后，再次调用 ApplyInitialListen 仍不得误启监听。
	pendRec := httptest.NewRecorder()
	srv.handleExternalOpenPending(pendRec, httptest.NewRequest(http.MethodGet, "/api/import/open-pending", nil))
	var pend struct {
		AutoDebugSuppressed bool `json:"autoDebugSuppressed"`
	}
	if err := json.Unmarshal(pendRec.Body.Bytes(), &pend); err != nil {
		t.Fatalf("decode open-pending: %v", err)
	}
	if !pend.AutoDebugSuppressed {
		t.Fatalf("expected first open-pending to report autoDebugSuppressed=true")
	}
	srv.cfgMu.Lock()
	srv.cfg.Capturing = true
	srv.cfgMu.Unlock()
	srv.ApplyInitialListen()
	if running, _ := pSrv.Status(); running {
		t.Fatalf("expected proxy listener to stay stopped even after open-pending consumed")
	}

	capRec := httptest.NewRecorder()
	srv.handleCapturing(capRec, httptest.NewRequest(http.MethodGet, "/api/capturing", nil))
	var capBody struct {
		Capturing   bool `json:"capturing"`
		LiveRunning bool `json:"liveRunning"`
	}
	if err := json.Unmarshal(capRec.Body.Bytes(), &capBody); err != nil {
		t.Fatalf("decode /api/capturing: %v", err)
	}
	if capBody.Capturing || capBody.LiveRunning {
		t.Fatalf("expected /api/capturing false, got %+v", capBody)
	}
}
