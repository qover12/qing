package uisrv

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"qing/core/internal/ai"
	"qing/core/internal/certmgr"
	"qing/core/internal/grpcclient"
	"qing/core/internal/history"
	"qing/core/internal/proxy"
	"qing/core/internal/rest"
)

func newDataTransferTestServer(t *testing.T, base string) *Server {
	t.Helper()
	cfgDir := filepath.Join(base, "cfg")
	certDir := filepath.Join(base, "certs")
	histDir := filepath.Join(base, "history")
	if err := os.MkdirAll(cfgDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(certDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(histDir, "batches"), 0o755); err != nil {
		t.Fatal(err)
	}
	cm, err := certmgr.NewManager(certDir)
	if err != nil {
		t.Fatalf("certmgr.NewManager: %v", err)
	}
	srv := proxy.New("127.0.0.1:0", cm)
	s := &Server{
		srv:        srv,
		certMgr:    cm,
		configPath: filepath.Join(cfgDir, "config.json"),
		hist:       history.New(histDir),
		aiStore:    ai.NewStoreInDir(cfgDir),
		restStore:  rest.NewStore(cfgDir),
		grpcStore:  grpcclient.NewStore(cfgDir),
	}
	s.aiConvStore = newAIConvStore(cfgDir)
	return s
}

func makeMultipartZipRequest(t *testing.T, target string, zipBytes []byte, optionsJSON string) *http.Request {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	fw, err := mw.CreateFormFile("file", "bundle.zip")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fw.Write(zipBytes); err != nil {
		t.Fatal(err)
	}
	if optionsJSON != "" {
		if err := mw.WriteField("options", optionsJSON); err != nil {
			t.Fatal(err)
		}
	}
	if err := mw.Close(); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, target, &body)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	return req
}

func readZipEntries(t *testing.T, raw []byte) map[string][]byte {
	t.Helper()
	zr, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil {
		t.Fatalf("zip.NewReader: %v", err)
	}
	out := make(map[string][]byte, len(zr.File))
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		b, err := io.ReadAll(rc)
		rc.Close()
		if err != nil {
			t.Fatal(err)
		}
		out[f.Name] = b
	}
	return out
}

func TestDataTransfer_ExportExcludesCAAndMachineFields(t *testing.T) {
	src := newDataTransferTestServer(t, t.TempDir())
	cfgDir := src.dtConfigDir()
	certDir := src.dtCertDir()

	// Seed config with machine-bound and secret fields
	src.cfg = Config{
		Theme:              "light",
		Accent:             "#112233",
		ProxyAuthUser:      "alice",
		ProxyAuthPass:      "secret-pass",
		StoragePath:        `E:\src-storage`,
		HistoryDir:         `E:\src-hist`,
		DesktopID:          "desk-src",
		DesktopMachineHash: "hash-src",
		CollabToken:        "tok-src",
		SysProxyWritten:    "127.0.0.1:9000",
		SystemProxy:        true,
		Capturing:          true,
		UpstreamCAFile:     `C:\src\ca.pem`,
	}
	src.saveConfig()

	// Seed rules + forbidden CA files
	_ = os.WriteFile(filepath.Join(certDir, "rules.json"), []byte(`[{"name":"r1"}]`), 0o644)
	_ = os.WriteFile(filepath.Join(certDir, "collab-ca-meta.json"), []byte(`{"id":"ca"}`), 0o644)
	_ = os.WriteFile(filepath.Join(certDir, "custom.pem"), []byte("PEM"), 0o644)
	// Seed scripts, REST, AI
	_ = os.MkdirAll(filepath.Join(cfgDir, "scripts"), 0o755)
	_ = os.WriteFile(filepath.Join(cfgDir, "scripts", "demo.py"), []byte("print(1)"), 0o644)
	_ = os.MkdirAll(filepath.Join(cfgDir, "rest"), 0o755)
	_ = os.WriteFile(filepath.Join(cfgDir, "rest", "collections.json"), []byte(`[{"id":"c1"}]`), 0o600)
	_ = os.WriteFile(filepath.Join(cfgDir, "rest", "cookies.json"), []byte(`[{"name":"sid"}]`), 0o600)

	if _, err := src.aiStore.Update(ai.UpdateInput{
		WorkDir: ptrStr(`D:\src-work`),
		Profiles: &[]ai.Profile{{
			ID:      "p1",
			Name:    "Test",
			BaseURL: "https://example.com/v1",
			Model:   "gpt-test",
			APIKey:  "sk-secret-123",
		}},
	}); err != nil {
		t.Fatalf("aiStore.Update: %v", err)
	}

	// 1. Export with includeSecrets=false
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/data-transfer/export", strings.NewReader(`{"includeSecrets":false}`))
	src.handleDataTransferExport(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("export status=%d body=%s", rec.Code, rec.Body.String())
	}
	entries := readZipEntries(t, rec.Body.Bytes())
	for name := range entries {
		lower := strings.ToLower(name)
		if strings.Contains(lower, "qing-ca") || strings.Contains(lower, "collab-ca-meta") || strings.HasSuffix(lower, ".pem") || strings.HasSuffix(lower, ".key") {
			t.Fatalf("forbidden CA/key file leaked into zip: %s", name)
		}
	}
	if _, ok := entries["manifest.json"]; !ok {
		t.Fatal("missing manifest.json")
	}
	if _, ok := entries["rules/rules.json"]; !ok {
		t.Fatal("missing rules/rules.json")
	}
	if _, ok := entries["scripts/demo.py"]; !ok {
		t.Fatal("missing scripts/demo.py")
	}
	if _, ok := entries["rest/cookies.json"]; ok {
		t.Fatal("cookies.json must be excluded when includeSecrets=false")
	}

	var exportedCfg Config
	if err := json.Unmarshal(entries["config/config.json"], &exportedCfg); err != nil {
		t.Fatal(err)
	}
	if exportedCfg.StoragePath != "" || exportedCfg.HistoryDir != "" || exportedCfg.DesktopID != "" || exportedCfg.DesktopMachineHash != "" || exportedCfg.CollabToken != "" || exportedCfg.SysProxyWritten != "" || exportedCfg.SystemProxy || exportedCfg.Capturing || exportedCfg.UpstreamCAFile != "" {
		t.Fatalf("machine-bound/runtime fields leaked: %+v", exportedCfg)
	}
	if exportedCfg.ProxyAuthPass != "" {
		t.Fatalf("proxyAuthPass must be redacted when includeSecrets=false")
	}
	var exportedAI ai.Config
	if err := json.Unmarshal(entries["ai/ai.json"], &exportedAI); err != nil {
		t.Fatal(err)
	}
	if exportedAI.WorkDir != "" {
		t.Fatalf("ai workDir must be cleared on export, got %q", exportedAI.WorkDir)
	}
	if len(exportedAI.Profiles) != 1 || exportedAI.Profiles[0].APIKey != "" {
		t.Fatalf("ai apiKey must be redacted when includeSecrets=false: %+v", exportedAI.Profiles)
	}

	// 2. Export with includeSecrets=true and import into dst preserving dst machine fields
	rec2 := httptest.NewRecorder()
	req2 := httptest.NewRequest(http.MethodPost, "/api/data-transfer/export", strings.NewReader(`{"includeSecrets":true}`))
	src.handleDataTransferExport(rec2, req2)
	if rec2.Code != http.StatusOK {
		t.Fatalf("export2 status=%d", rec2.Code)
	}
	entries2 := readZipEntries(t, rec2.Body.Bytes())
	if _, ok := entries2["rest/cookies.json"]; !ok {
		t.Fatal("cookies.json must be included when includeSecrets=true")
	}

	dst := newDataTransferTestServer(t, t.TempDir())
	dst.cfg = Config{
		Theme:              "dark",
		StoragePath:        `E:\dst-storage`,
		DesktopID:          "desk-dst",
		DesktopMachineHash: "hash-dst",
		CollabToken:        "tok-dst",
		SysProxyWritten:    "127.0.0.1:9999",
		SystemProxy:        false,
		Capturing:          false,
		ListenIP:           "127.0.0.1",
		Port:               9099,
	}
	_, _ = dst.aiStore.Update(ai.UpdateInput{WorkDir: ptrStr(`D:\dst-work`)})

	impRec := httptest.NewRecorder()
	impReq := makeMultipartZipRequest(t, "/api/data-transfer/import/apply", rec2.Body.Bytes(), "")
	dst.handleDataTransferImportApply(impRec, impReq)
	if impRec.Code != http.StatusOK {
		t.Fatalf("import status=%d body=%s", impRec.Code, impRec.Body.String())
	}
	var res dataTransferImportResult
	if err := json.Unmarshal(impRec.Body.Bytes(), &res); err != nil {
		t.Fatal(err)
	}
	if !res.OK || res.BackupDir == "" {
		t.Fatalf("expected ok + backupDir, got %+v", res)
	}
	if _, err := os.Stat(res.BackupDir); err != nil {
		t.Fatalf("backup dir missing: %v", err)
	}
	if dst.cfg.Theme != "light" || dst.cfg.ProxyAuthPass != "secret-pass" {
		t.Fatalf("expected theme/pass imported, got %+v", dst.cfg)
	}
	if dst.cfg.StoragePath != `E:\dst-storage` || dst.cfg.DesktopID != "desk-dst" || dst.cfg.CollabToken != "tok-dst" || dst.cfg.Port != 9099 {
		t.Fatalf("dst machine-bound fields overwritten: %+v", dst.cfg)
	}
	snap := dst.aiStore.Snapshot()
	if snap.WorkDir != `D:\dst-work` {
		t.Fatalf("dst ai workDir overwritten: %q", snap.WorkDir)
	}
	key, err := dst.aiStore.ResolveKey("p1")
	if err != nil || key != "sk-secret-123" {
		t.Fatalf("expected round-tripped key sk-secret-123, got %q err=%v", key, err)
	}
}

func TestDataTransfer_HistoryMultiSelectAndMerge(t *testing.T) {
	src := newDataTransferTestServer(t, t.TempDir())
	for _, id := range []string{"batch-1", "batch-2", "batch-3"} {
		bdir := filepath.Join(src.dtHistoryDir(), "batches", id)
		_ = os.MkdirAll(bdir, 0o755)
		bjson, _ := json.Marshal(history.Batch{ID: id, Name: id, StartedAt: 1700000000000, Count: 1})
		_ = os.WriteFile(filepath.Join(bdir, "batch.json"), bjson, 0o644)
	}

	// Export only batch-1 and batch-2
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/data-transfer/export",
		strings.NewReader(`{"includeSecrets":true,"includeCaptureHistory":true,"historyBatchIds":["batch-1","batch-2"]}`))
	src.handleDataTransferExport(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("export status=%d body=%s", rec.Code, rec.Body.String())
	}
	entries := readZipEntries(t, rec.Body.Bytes())
	if _, ok := entries["history/batches/batch-1/batch.json"]; !ok {
		t.Fatal("missing batch-1")
	}
	if _, ok := entries["history/batches/batch-2/batch.json"]; !ok {
		t.Fatal("missing batch-2")
	}
	if _, ok := entries["history/batches/batch-3/batch.json"]; ok {
		t.Fatal("batch-3 should not be exported")
	}

	// Destination already has batch-1 and existing-old
	dst := newDataTransferTestServer(t, t.TempDir())
	for _, id := range []string{"batch-1", "existing-old"} {
		bdir := filepath.Join(dst.dtHistoryDir(), "batches", id)
		_ = os.MkdirAll(bdir, 0o755)
		bjson, _ := json.Marshal(history.Batch{ID: id, Name: "dst-" + id, StartedAt: 1700000000000, Count: 1})
		_ = os.WriteFile(filepath.Join(bdir, "batch.json"), bjson, 0o644)
	}

	// Inspect should mark batch-1 alreadyExists=true
	insRec := httptest.NewRecorder()
	insReq := makeMultipartZipRequest(t, "/api/data-transfer/import/inspect", rec.Body.Bytes(), "")
	dst.handleDataTransferImportInspect(insRec, insReq)
	if insRec.Code != http.StatusOK {
		t.Fatalf("inspect status=%d body=%s", insRec.Code, insRec.Body.String())
	}
	var insResp struct {
		Manifest dataTransferManifest `json:"manifest"`
	}
	if err := json.Unmarshal(insRec.Body.Bytes(), &insResp); err != nil {
		t.Fatal(err)
	}
	foundB1 := false
	for _, bm := range insResp.Manifest.HistoryBatches {
		if bm.ID == "batch-1" {
			foundB1 = true
			if !bm.AlreadyExists {
				t.Fatal("expected batch-1 alreadyExists=true")
			}
		}
	}
	if !foundB1 {
		t.Fatal("batch-1 missing from manifest")
	}

	// Apply with both batch-1 and batch-2 selected: batch-1 skipped, batch-2 added, existing-old kept
	opts := `{"modules":{"captureHistory":true},"historyBatchIds":["batch-1","batch-2"]}`
	impRec := httptest.NewRecorder()
	impReq := makeMultipartZipRequest(t, "/api/data-transfer/import/apply", rec.Body.Bytes(), opts)
	dst.handleDataTransferImportApply(impRec, impReq)
	if impRec.Code != http.StatusOK {
		t.Fatalf("apply status=%d body=%s", impRec.Code, impRec.Body.String())
	}
	var res dataTransferImportResult
	_ = json.Unmarshal(impRec.Body.Bytes(), &res)
	if res.ImportedBatches != 1 || res.SkippedBatches != 1 {
		t.Fatalf("expected imported=1 skipped=1, got %+v", res)
	}
	b1Raw, _ := os.ReadFile(filepath.Join(dst.dtHistoryDir(), "batches", "batch-1", "batch.json"))
	if !strings.Contains(string(b1Raw), "dst-batch-1") {
		t.Fatal("existing batch-1 was overwritten")
	}
	if _, err := os.Stat(filepath.Join(dst.dtHistoryDir(), "batches", "existing-old", "batch.json")); err != nil {
		t.Fatal("existing-old was removed")
	}
	list, err := dst.hist.ListLite()
	if err != nil {
		t.Fatalf("hist.ListLite: %v", err)
	}
	ids := map[string]bool{}
	for _, b := range list {
		ids[b.ID] = true
	}
	if !ids["batch-1"] || !ids["batch-2"] || !ids["existing-old"] {
		t.Fatalf("expected all 3 batches visible after ReloadIndex, got %v", ids)
	}
}

func TestDataTransfer_RejectsMaliciousZip(t *testing.T) {
	dst := newDataTransferTestServer(t, t.TempDir())
	for _, badName := range []string{"../evil.txt", "rules/qing-ca.key"} {
		var buf bytes.Buffer
		zw := zip.NewWriter(&buf)
		w, _ := zw.Create("manifest.json")
		_, _ = w.Write([]byte(`{"format":"qing-data-bundle","version":1}`))
		w2, _ := zw.Create(badName)
		_, _ = w2.Write([]byte("bad"))
		_ = zw.Close()

		rec := httptest.NewRecorder()
		req := makeMultipartZipRequest(t, "/api/data-transfer/import/inspect", buf.Bytes(), "")
		dst.handleDataTransferImportInspect(rec, req)
		if rec.Code == http.StatusOK {
			t.Fatalf("expected malicious zip (%s) to be rejected", badName)
		}
	}
}

func TestDataTransfer_SelectiveExportAndImport(t *testing.T) {
	src := newDataTransferTestServer(t, t.TempDir())
	cfgDir := src.dtConfigDir()
	certDir := src.dtCertDir()

	src.cfg = Config{Theme: "light", Accent: "#334455"}
	src.saveConfig()
	_ = os.WriteFile(filepath.Join(cfgDir, "tun_config.json"), []byte(`{"dns":"8.8.8.8","mode":"whitelist"}`), 0o600)
	_ = os.WriteFile(filepath.Join(cfgDir, scriptTplFileName), []byte(`[{"id":"tpl-1","name":"Demo"}]`), 0o644)
	_ = os.MkdirAll(filepath.Join(cfgDir, "scripts"), 0o755)
	_ = os.WriteFile(filepath.Join(cfgDir, "scripts", "a.py"), []byte("print(1)"), 0o644)
	_ = os.WriteFile(filepath.Join(certDir, "rules.json"), []byte(`[{"name":"r1"}]`), 0o644)
	_ = os.WriteFile(filepath.Join(certDir, "rewrite.json"), []byte(`[{"name":"rw1"}]`), 0o644)
	_ = os.WriteFile(filepath.Join(certDir, "hosts.json"), []byte(`[{"host":"a.test"}]`), 0o644)

	// 1. 仅导出 4 个指定子项
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/data-transfer/export",
		strings.NewReader(`{"includeSecrets":true,"items":["rules.rewrite","rules.hosts","core.tun","scripts.templates"]}`))
	src.handleDataTransferExport(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("selective export status=%d body=%s", rec.Code, rec.Body.String())
	}
	entries := readZipEntries(t, rec.Body.Bytes())
	wantFiles := []string{"manifest.json", "rules/rewrite.json", "rules/hosts.json", "config/tun_config.json", "scripts/script-templates.json"}
	for _, wf := range wantFiles {
		if _, ok := entries[wf]; !ok {
			t.Fatalf("missing expected entry %s", wf)
		}
	}
	for _, forbid := range []string{"config/config.json", "rules/rules.json", "scripts/a.py", "ai/ai.json"} {
		if _, ok := entries[forbid]; ok {
			t.Fatalf("unselected entry leaked: %s", forbid)
		}
	}
	var m dataTransferManifest
	if err := json.Unmarshal(entries["manifest.json"], &m); err != nil {
		t.Fatal(err)
	}
	if !m.Modules.CoreConfig || !m.Modules.Rules || !m.Modules.Scripts || m.Modules.Rest || m.Modules.AI {
		t.Fatalf("unexpected modules flags: %+v", m.Modules)
	}
	if len(m.Items) != 4 {
		t.Fatalf("expected 4 manifest items, got %v", m.Items)
	}

	// 2. 全量导出后，目标机仅导入指定 3 个子项（不覆盖目标机 config.json 与 rules.json）
	fullRec := httptest.NewRecorder()
	fullReq := httptest.NewRequest(http.MethodPost, "/api/data-transfer/export", strings.NewReader(`{"includeSecrets":true}`))
	src.handleDataTransferExport(fullRec, fullReq)
	if fullRec.Code != http.StatusOK {
		t.Fatalf("full export status=%d", fullRec.Code)
	}

	dst := newDataTransferTestServer(t, t.TempDir())
	dstCfgDir := dst.dtConfigDir()
	dstCertDir := dst.dtCertDir()
	dst.cfg = Config{Theme: "dark"}
	dst.saveConfig()
	_ = os.WriteFile(filepath.Join(dstCertDir, "rules.json"), []byte(`[{"name":"dst-rule"}]`), 0o644)
	_ = os.WriteFile(filepath.Join(dstCertDir, "hosts.json"), []byte(`[{"host":"dst.old"}]`), 0o644)
	dst.initTUNController()

	opts := `{"modules":{"coreConfig":true,"rules":true,"scripts":true},"items":["rules.hosts","core.tun","scripts.templates"]}`
	impRec := httptest.NewRecorder()
	impReq := makeMultipartZipRequest(t, "/api/data-transfer/import/apply", fullRec.Body.Bytes(), opts)
	dst.handleDataTransferImportApply(impRec, impReq)
	if impRec.Code != http.StatusOK {
		t.Fatalf("selective import status=%d body=%s", impRec.Code, impRec.Body.String())
	}

	if dst.cfg.Theme != "dark" {
		t.Fatalf("unselected core.config should not overwrite dst theme, got %q", dst.cfg.Theme)
	}
	rulesRaw, _ := os.ReadFile(filepath.Join(dstCertDir, "rules.json"))
	if !strings.Contains(string(rulesRaw), "dst-rule") {
		t.Fatalf("unselected rules.rules was overwritten: %s", string(rulesRaw))
	}
	hostsRaw, _ := os.ReadFile(filepath.Join(dstCertDir, "hosts.json"))
	if !strings.Contains(string(hostsRaw), "a.test") {
		t.Fatalf("selected rules.hosts not updated: %s", string(hostsRaw))
	}
	tplRaw, _ := os.ReadFile(filepath.Join(dstCfgDir, scriptTplFileName))
	if !strings.Contains(string(tplRaw), "tpl-1") {
		t.Fatalf("selected scripts.templates not updated: %s", string(tplRaw))
	}
	tunRaw, _ := os.ReadFile(filepath.Join(dstCfgDir, "tun_config.json"))
	if !strings.Contains(string(tunRaw), "8.8.8.8") {
		t.Fatalf("selected core.tun not updated: %s", string(tunRaw))
	}
}

func TestDataTransfer_HistoryOnlyAndEmptyExport(t *testing.T) {
	src := newDataTransferTestServer(t, t.TempDir())
	bdir := filepath.Join(src.dtHistoryDir(), "batches", "batch-1")
	_ = os.MkdirAll(bdir, 0o755)
	bjson, _ := json.Marshal(history.Batch{ID: "batch-1", Name: "batch-1", StartedAt: 1700000000000, Count: 1})
	_ = os.WriteFile(filepath.Join(bdir, "batch.json"), bjson, 0o644)

	// 仅导历史
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/data-transfer/export",
		strings.NewReader(`{"items":[],"includeCaptureHistory":true,"historyBatchIds":["batch-1"]}`))
	src.handleDataTransferExport(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("history-only export status=%d body=%s", rec.Code, rec.Body.String())
	}
	entries := readZipEntries(t, rec.Body.Bytes())
	if _, ok := entries["config/config.json"]; ok {
		t.Fatal("history-only export must not contain config/config.json")
	}
	if _, ok := entries["history/batches/batch-1/batch.json"]; !ok {
		t.Fatal("history-only export missing batch-1")
	}

	// 什么都不选必须返回 400
	emptyRec := httptest.NewRecorder()
	emptyReq := httptest.NewRequest(http.MethodPost, "/api/data-transfer/export", strings.NewReader(`{"items":[]}`))
	src.handleDataTransferExport(emptyRec, emptyReq)
	if emptyRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for empty export, got %d body=%s", emptyRec.Code, emptyRec.Body.String())
	}
}

func TestDataTransferExportToTargetDir(t *testing.T) {
	src := newDataTransferTestServer(t, t.TempDir())
	src.cfg = Config{Theme: "light", Port: 9876}
	src.saveConfig()

	outDir := t.TempDir()
	body := fmt.Sprintf(`{"targetDir":%q,"includeSecrets":true,"items":["core.config"]}`, outDir)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/data-transfer/export", strings.NewReader(body))
	src.handleDataTransferExport(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("export to targetDir status=%d body=%s", rec.Code, rec.Body.String())
	}
	var resp struct {
		OK       bool   `json:"ok"`
		Path     string `json:"path"`
		Dir      string `json:"dir"`
		Filename string `json:"filename"`
		Size     int64  `json:"size"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode export json: %v body=%s", err, rec.Body.String())
	}
	if !resp.OK || resp.Path == "" || resp.Dir != filepath.Clean(outDir) || resp.Filename == "" || resp.Size <= 0 {
		t.Fatalf("unexpected export resp: %+v", resp)
	}
	raw, err := os.ReadFile(resp.Path)
	if err != nil {
		t.Fatalf("read exported zip: %v", err)
	}
	if int64(len(raw)) != resp.Size {
		t.Fatalf("size mismatch: file=%d resp=%d", len(raw), resp.Size)
	}
	// 无临时文件残留
	dirEntries, err := os.ReadDir(outDir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range dirEntries {
		if strings.HasSuffix(e.Name(), ".tmp") {
			t.Fatalf("leftover tmp file: %s", e.Name())
		}
	}
	entries := readZipEntries(t, raw)
	if _, ok := entries["manifest.json"]; !ok {
		t.Fatal("missing manifest.json in exported zip")
	}
	if _, ok := entries["config/config.json"]; !ok {
		t.Fatal("missing config/config.json in exported zip")
	}

	// 导出的包可被 import/inspect 正常解析
	dst := newDataTransferTestServer(t, t.TempDir())
	insRec := httptest.NewRecorder()
	insReq := makeMultipartZipRequest(t, "/api/data-transfer/import/inspect", raw, "")
	dst.handleDataTransferImportInspect(insRec, insReq)
	if insRec.Code != http.StatusOK {
		t.Fatalf("inspect exported zip status=%d body=%s", insRec.Code, insRec.Body.String())
	}

	// 同名文件冲突去重
	dupDir := t.TempDir()
	p0, n0, err := uniqueExportZipPath(dupDir, "qing-config-20260101-000000")
	if err != nil || n0 != "qing-config-20260101-000000.zip" {
		t.Fatalf("first path unexpected: %q %q %v", p0, n0, err)
	}
	_ = os.WriteFile(p0, []byte("x"), 0o644)
	p1, n1, err := uniqueExportZipPath(dupDir, "qing-config-20260101-000000")
	if err != nil || n1 != "qing-config-20260101-000000-1.zip" || p1 == p0 {
		t.Fatalf("dedup path unexpected: %q %q %v", p1, n1, err)
	}

	// 相对路径与不存在目录必须返回 400
	for _, bad := range []string{"relative/dir", filepath.Join(outDir, "non-existent-sub")} {
		badRec := httptest.NewRecorder()
		badReq := httptest.NewRequest(http.MethodPost, "/api/data-transfer/export",
			strings.NewReader(fmt.Sprintf(`{"targetDir":%q,"items":["core.config"]}`, bad)))
		src.handleDataTransferExport(badRec, badReq)
		if badRec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for bad targetDir %q, got %d body=%s", bad, badRec.Code, badRec.Body.String())
		}
	}
}

func ptrStr(s string) *string { return &s }

func TestDataTransfer_SmartCompressionAndLargeStream(t *testing.T) {
	src := newDataTransferTestServer(t, t.TempDir())
	src.cfg = Config{Theme: "light", Port: 9876}
	src.saveConfig()

	bdir := filepath.Join(src.dtHistoryDir(), "batches", "batch-smart")
	if err := os.MkdirAll(bdir, 0o755); err != nil {
		t.Fatal(err)
	}
	bjson, _ := json.Marshal(history.Batch{ID: "batch-smart", Name: "smart", StartedAt: 1700000000000, Count: 4})
	_ = os.WriteFile(filepath.Join(bdir, "batch.json"), bjson, 0o644)

	// 1. 小于 512B 文件 -> zip.Store
	_ = os.WriteFile(filepath.Join(bdir, "tiny.txt"), []byte("hello tiny"), 0o644)
	// 2. PNG 魔数二进制文件（>512B）-> zip.Store
	pngPayload := append([]byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a}, bytes.Repeat([]byte{0x42}, 4096)...)
	_ = os.WriteFile(filepath.Join(bdir, "resp_png.bin"), pngPayload, 0o644)
	// 3. 高重复 JSON 文本（>512B）-> zip.Deflate
	bigText := bytes.Repeat([]byte(`{"hello":"world","status":"ok","items":[1,2,3,4,5]}`), 200)
	_ = os.WriteFile(filepath.Join(bdir, "resp_text.json"), bigText, 0o644)
	// 4. 高熵随机数据（>512B，无已压缩魔数）-> 自动回退 zip.Store
	randPayload := make([]byte, 8192)
	if _, err := rand.Read(randPayload); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(bdir, "resp_rand.bin"), randPayload, 0o644)
	// 5. 大于 2 MiB 的流式文件 -> 分块流式写入并可无损解包
	largeText := bytes.Repeat([]byte("0123456789abcdef-large-payload-line\n"), 70000) // ~2.5 MB
	_ = os.WriteFile(filepath.Join(bdir, "resp_large.txt"), largeText, 0o644)

	outDir := t.TempDir()
	body := fmt.Sprintf(`{"targetDir":%q,"includeSecrets":true,"items":["core.config"],"includeCaptureHistory":true,"historyBatchIds":["batch-smart"]}`, outDir)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/data-transfer/export", strings.NewReader(body))
	src.handleDataTransferExport(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("export status=%d body=%s", rec.Code, rec.Body.String())
	}
	var resp struct {
		Path string `json:"path"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(resp.Path)
	if err != nil {
		t.Fatal(err)
	}
	zr, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil {
		t.Fatalf("zip.NewReader: %v", err)
	}
	methods := map[string]uint16{}
	contents := map[string][]byte{}
	for _, f := range zr.File {
		methods[f.Name] = f.Method
		rc, err := f.Open()
		if err != nil {
			t.Fatalf("open %s: %v", f.Name, err)
		}
		b, err := io.ReadAll(rc)
		_ = rc.Close()
		if err != nil {
			t.Fatalf("read %s: %v", f.Name, err)
		}
		contents[f.Name] = b
	}
	if methods["history/batches/batch-smart/tiny.txt"] != zip.Store {
		t.Fatalf("tiny.txt should use Store, got %d", methods["history/batches/batch-smart/tiny.txt"])
	}
	if methods["history/batches/batch-smart/resp_png.bin"] != zip.Store {
		t.Fatalf("resp_png.bin should use Store, got %d", methods["history/batches/batch-smart/resp_png.bin"])
	}
	if methods["history/batches/batch-smart/resp_rand.bin"] != zip.Store {
		t.Fatalf("resp_rand.bin should fallback to Store, got %d", methods["history/batches/batch-smart/resp_rand.bin"])
	}
	if methods["history/batches/batch-smart/resp_text.json"] != zip.Deflate {
		t.Fatalf("resp_text.json should use Deflate, got %d", methods["history/batches/batch-smart/resp_text.json"])
	}
	if methods["history/batches/batch-smart/resp_large.txt"] != zip.Deflate {
		t.Fatalf("resp_large.txt should use Deflate, got %d", methods["history/batches/batch-smart/resp_large.txt"])
	}
	if !bytes.Equal(contents["history/batches/batch-smart/resp_png.bin"], pngPayload) {
		t.Fatal("resp_png.bin content mismatch")
	}
	if !bytes.Equal(contents["history/batches/batch-smart/resp_text.json"], bigText) {
		t.Fatal("resp_text.json content mismatch")
	}
	if !bytes.Equal(contents["history/batches/batch-smart/resp_rand.bin"], randPayload) {
		t.Fatal("resp_rand.bin content mismatch")
	}
	if !bytes.Equal(contents["history/batches/batch-smart/resp_large.txt"], largeText) {
		t.Fatal("resp_large.txt content mismatch")
	}

	// 导入端完整校验解包兼容
	dst := newDataTransferTestServer(t, t.TempDir())
	insRec := httptest.NewRecorder()
	dst.handleDataTransferImportInspect(insRec, makeMultipartZipRequest(t, "/api/data-transfer/import/inspect", raw, ""))
	if insRec.Code != http.StatusOK {
		t.Fatalf("inspect status=%d body=%s", insRec.Code, insRec.Body.String())
	}
}

func TestDataTransfer_AsyncExportSSEAndOverviewDirCheck(t *testing.T) {
	src := newDataTransferTestServer(t, t.TempDir())
	src.cfg = Config{Theme: "dark", Port: 8899}
	src.saveConfig()
	bdir := filepath.Join(src.dtHistoryDir(), "batches", "batch-sse")
	_ = os.MkdirAll(bdir, 0o755)
	for i := 0; i < 40; i++ {
		_ = os.WriteFile(filepath.Join(bdir, fmt.Sprintf("f_%03d.json", i)), bytes.Repeat([]byte(`{"k":"v"}`), 400), 0o644)
	}

	outDir := t.TempDir()
	// 1. overview targetDirValid 校验
	ovRec := httptest.NewRecorder()
	src.handleDataTransferOverview(ovRec, httptest.NewRequest(http.MethodGet, "/api/data-transfer/overview?targetDir="+outDir, nil))
	if ovRec.Code != http.StatusOK {
		t.Fatalf("overview status=%d", ovRec.Code)
	}
	var ovResp map[string]any
	_ = json.Unmarshal(ovRec.Body.Bytes(), &ovResp)
	if valid, _ := ovResp["targetDirValid"].(bool); !valid {
		t.Fatalf("expected targetDirValid=true, got %+v", ovResp["targetDirValid"])
	}
	ovBad := httptest.NewRecorder()
	src.handleDataTransferOverview(ovBad, httptest.NewRequest(http.MethodGet, "/api/data-transfer/overview?targetDir="+filepath.Join(outDir, "missing-dir"), nil))
	var ovBadResp map[string]any
	_ = json.Unmarshal(ovBad.Body.Bytes(), &ovBadResp)
	if valid, _ := ovBadResp["targetDirValid"].(bool); valid {
		t.Fatalf("expected targetDirValid=false for missing dir")
	}

	// 2. 启动异步导出任务并通过 httptest.Server 订阅真实 SSE 流
	mux := http.NewServeMux()
	mux.HandleFunc("/api/data-transfer/export/start", src.handleDataTransferExportStart)
	mux.HandleFunc("/api/data-transfer/export/progress", src.handleDataTransferExportProgress)
	mux.HandleFunc("/api/data-transfer/export/cancel", src.handleDataTransferExportCancel)
	ts := httptest.NewServer(mux)
	defer ts.Close()

	// 空目录/不存在目录校验
	badResp, err := http.Post(ts.URL+"/api/data-transfer/export/start", "application/json", strings.NewReader(`{"items":["core.config"]}`))
	if err != nil {
		t.Fatal(err)
	}
	_ = badResp.Body.Close()
	if badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for empty targetDir, got %d", badResp.StatusCode)
	}

	startBody := fmt.Sprintf(`{"targetDir":%q,"includeSecrets":true,"items":["core.config"],"includeCaptureHistory":true,"historyBatchIds":["batch-sse"]}`, outDir)
	startRes, err := http.Post(ts.URL+"/api/data-transfer/export/start", "application/json", strings.NewReader(startBody))
	if err != nil {
		t.Fatal(err)
	}
	defer startRes.Body.Close()
	if startRes.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(startRes.Body)
		t.Fatalf("start status=%d body=%s", startRes.StatusCode, string(b))
	}
	var startJSON struct {
		OK     bool   `json:"ok"`
		TaskID string `json:"taskId"`
	}
	if err := json.NewDecoder(startRes.Body).Decode(&startJSON); err != nil {
		t.Fatal(err)
	}
	if !startJSON.OK || startJSON.TaskID == "" {
		t.Fatalf("unexpected start resp: %+v", startJSON)
	}

	sseRes, err := http.Get(ts.URL + "/api/data-transfer/export/progress?id=" + startJSON.TaskID)
	if err != nil {
		t.Fatal(err)
	}
	defer sseRes.Body.Close()
	if ct := sseRes.Header.Get("Content-Type"); !strings.Contains(ct, "text/event-stream") {
		t.Fatalf("unexpected content-type: %q", ct)
	}

	var events []dtExportProgress
	sc := bufio.NewScanner(sseRes.Body)
	for sc.Scan() {
		line := sc.Text()
		if !strings.HasPrefix(line, "data: ") {
			continue
		}
		var ev dtExportProgress
		if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &ev); err != nil {
			t.Fatalf("unmarshal sse event: %v (%s)", err, line)
		}
		events = append(events, ev)
		if ev.Status == "done" || ev.Status == "error" || ev.Status == "canceled" {
			break
		}
	}
	if len(events) == 0 {
		t.Fatal("received zero SSE events")
	}
	last := events[len(events)-1]
	if last.Status != "done" || last.Percent != 100 || last.Path == "" || last.Size <= 0 {
		t.Fatalf("unexpected final SSE event: %+v", last)
	}
	// 验证非负百分比单调不减
	prevPct := -1.0
	for _, ev := range events {
		if ev.Percent >= 0 {
			if prevPct >= 0 && ev.Percent < prevPct {
				t.Fatalf("percent regressed: %.2f -> %.2f", prevPct, ev.Percent)
			}
			prevPct = ev.Percent
		}
	}
	if _, err := os.Stat(last.Path); err != nil {
		t.Fatalf("final zip missing: %v", err)
	}
	dirEntries, _ := os.ReadDir(outDir)
	for _, e := range dirEntries {
		if strings.HasSuffix(e.Name(), ".tmp") {
			t.Fatalf("leftover tmp file: %s", e.Name())
		}
	}
}

func TestDataTransfer_AsyncExportCancelCleansTmp(t *testing.T) {
	src := newDataTransferTestServer(t, t.TempDir())
	src.cfg = Config{Theme: "light"}
	src.saveConfig()

	// 准备足够多的可压缩批次文件，确保打包过程有时间窗响应取消
	bdir := filepath.Join(src.dtHistoryDir(), "batches", "batch-cancel")
	_ = os.MkdirAll(bdir, 0o755)
	chunk := bytes.Repeat([]byte(`{"field":"value-for-cancel-test","index":123456}`), 6000) // ~270 KB
	for i := 0; i < 60; i++ {
		_ = os.WriteFile(filepath.Join(bdir, fmt.Sprintf("item_%03d.json", i)), chunk, 0o644)
	}

	outDir := t.TempDir()
	// 1. 直接验证 writeDataTransferZipCtx 收到已取消 ctx 时立刻中止
	cctx, ccancel := context.WithCancel(context.Background())
	ccancel()
	var buf bytes.Buffer
	_, err := src.writeDataTransferZipCtx(cctx, &buf, dataTransferExportReq{
		IncludeCaptureHistory: true,
		HistoryBatchIds:       []string{"batch-cancel"},
	}, map[string]bool{"core.config": true}, true, nil)
	if err == nil {
		t.Fatal("expected error for canceled context")
	}

	// 2. 启动真实异步导出并立刻调用 cancel，验证无 .tmp 且无最终残缺 .zip
	startRec := httptest.NewRecorder()
	startBody := fmt.Sprintf(`{"targetDir":%q,"items":["core.config"],"includeCaptureHistory":true,"historyBatchIds":["batch-cancel"]}`, outDir)
	src.handleDataTransferExportStart(startRec, httptest.NewRequest(http.MethodPost, "/api/data-transfer/export/start", strings.NewReader(startBody)))
	if startRec.Code != http.StatusOK {
		t.Fatalf("start status=%d body=%s", startRec.Code, startRec.Body.String())
	}
	var startResp struct {
		TaskID string `json:"taskId"`
	}
	_ = json.Unmarshal(startRec.Body.Bytes(), &startResp)

	cancelRec := httptest.NewRecorder()
	cancelBody := fmt.Sprintf(`{"taskId":%q}`, startResp.TaskID)
	src.handleDataTransferExportCancel(cancelRec, httptest.NewRequest(http.MethodPost, "/api/data-transfer/export/cancel", strings.NewReader(cancelBody)))
	if cancelRec.Code != http.StatusOK {
		t.Fatalf("cancel status=%d body=%s", cancelRec.Code, cancelRec.Body.String())
	}
	var cancelResp struct {
		OK       bool   `json:"ok"`
		Canceled bool   `json:"canceled"`
		Status   string `json:"status"`
	}
	_ = json.Unmarshal(cancelRec.Body.Bytes(), &cancelResp)
	if !cancelResp.OK || (cancelResp.Status != "canceled" && cancelResp.Status != "done") {
		t.Fatalf("unexpected cancel resp: %+v", cancelResp)
	}

	// 无论是在中途取消还是极速完成，目标目录都绝不允许残留 .tmp 临时文件
	deadline := time.Now().Add(2 * time.Second)
	for {
		entries, _ := os.ReadDir(outDir)
		hasTmp := false
		for _, e := range entries {
			if strings.HasSuffix(e.Name(), ".tmp") {
				hasTmp = true
				break
			}
		}
		if !hasTmp {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("leftover .tmp file remained after cancel")
		}
		time.Sleep(20 * time.Millisecond)
	}
}
