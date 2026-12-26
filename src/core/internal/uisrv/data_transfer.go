package uisrv

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"qing/core/internal/appver"
	"qing/core/internal/atomicfile"
	"qing/core/internal/tun"
)

const (
	dataTransferFormat          = "qing-data-bundle"
	dataTransferVersion         = 1
	dataTransferMaxUploadBytes  = 512 * 1024 * 1024 // 512 MB 上传上限
	dataTransferMaxExtractBytes = 2 * 1024 * 1024 * 1024
	dataTransferMaxFileBytes    = 512 * 1024 * 1024
	dataTransferMaxBackups      = 5
)

type dataTransferItemSpec struct {
	ID      string
	Group   string // coreConfig | rules | scripts | rest | ai
	ZipPath string // 文件为精确 zip 路径，目录以 "/" 结尾
	IsDir   bool
	Secret  bool
}

// dataTransferItemSpecs 是可导出/导入配置子项的唯一声明表，导出、导入、概览与旧包反推共用同一顺序。
var dataTransferItemSpecs = []dataTransferItemSpec{
	// coreConfig (6)
	{ID: "core.config", Group: "coreConfig", ZipPath: "config/config.json"},
	{ID: "core.listui", Group: "coreConfig", ZipPath: "config/listui.json"},
	{ID: "core.sslproxying", Group: "coreConfig", ZipPath: "config/sslproxying.json"},
	{ID: "core.tun", Group: "coreConfig", ZipPath: "config/tun_config.json"},
	{ID: "core.proto", Group: "coreConfig", ZipPath: "config/proto_schemas.json"},
	{ID: "core.grpc_presets", Group: "coreConfig", ZipPath: "config/grpc_presets.json"},
	// rules (10)
	{ID: "rules.rules", Group: "rules", ZipPath: "rules/rules.json"},
	{ID: "rules.rewrite", Group: "rules", ZipPath: "rules/rewrite.json"},
	{ID: "rules.breakpoints", Group: "rules", ZipPath: "rules/breakpoints.json"},
	{ID: "rules.gateway", Group: "rules", ZipPath: "rules/gateway.json"},
	{ID: "rules.hosts", Group: "rules", ZipPath: "rules/hosts.json"},
	{ID: "rules.throttle", Group: "rules", ZipPath: "rules/throttle.json"},
	{ID: "rules.interceptors", Group: "rules", ZipPath: "rules/interceptors.json"},
	{ID: "rules.reverse_proxy", Group: "rules", ZipPath: "rules/reverse_proxy.json"},
	{ID: "rules.autohighlight", Group: "rules", ZipPath: "rules/autohighlight.json"},
	{ID: "rules.ai_rules", Group: "rules", ZipPath: "rules/ai_rules.json"},
	// scripts (2)
	{ID: "scripts.files", Group: "scripts", ZipPath: "scripts/", IsDir: true},
	{ID: "scripts.templates", Group: "scripts", ZipPath: "scripts/script-templates.json"},
	// rest (4)
	{ID: "rest.collections", Group: "rest", ZipPath: "rest/collections.json"},
	{ID: "rest.environments", Group: "rest", ZipPath: "rest/environments.json"},
	{ID: "rest.workspace", Group: "rest", ZipPath: "rest/workspace.json"},
	{ID: "rest.cookies", Group: "rest", ZipPath: "rest/cookies.json", Secret: true},
	// ai (2)
	{ID: "ai.config", Group: "ai", ZipPath: "ai/ai.json"},
	{ID: "ai.skills", Group: "ai", ZipPath: "ai/skills/", IsDir: true},
}

var (
	dataTransferConfigFiles = []string{
		"listui.json",
		"sslproxying.json",
		"tun_config.json",
		"proto_schemas.json",
		"grpc_presets.json",
	}

	dataTransferRuleFiles = []string{
		"rules.json",
		"rewrite.json",
		"breakpoints.json",
		"gateway.json",
		"hosts.json",
		"throttle.json",
		"interceptors.json",
		"reverse_proxy.json",
		"autohighlight.json",
		"ai_rules.json",
	}

	dataTransferRestFiles = []string{
		"collections.json",
		"environments.json",
		"workspace.json",
		"cookies.json",
	}

	dataTransferForbiddenExts = map[string]bool{
		".pem": true,
		".key": true,
		".crt": true,
		".cer": true,
		".p12": true,
		".pfx": true,
		".der": true,
	}

	dataTransferForbiddenNames = map[string]bool{
		"qing-ca.pem":         true,
		"qing-ca.key":         true,
		"collab-ca-meta.json": true,
		"devices.json":        true,
		"startup.log":         true,
	}

	dataTransferAllowedPrefixes = []string{
		"manifest.json",
		"config/",
		"rules/",
		"scripts/",
		"rest/",
		"ai/",
		"history/",
	}

	dataTransferSpecByID  map[string]dataTransferItemSpec
	dataTransferSpecByZip map[string]dataTransferItemSpec
)

func init() {
	dataTransferSpecByID = make(map[string]dataTransferItemSpec, len(dataTransferItemSpecs))
	dataTransferSpecByZip = make(map[string]dataTransferItemSpec, len(dataTransferItemSpecs))
	for _, spec := range dataTransferItemSpecs {
		dataTransferSpecByID[spec.ID] = spec
		if !spec.IsDir {
			dataTransferSpecByZip[spec.ZipPath] = spec
		}
	}
}

type dataTransferItemStatus struct {
	Available bool `json:"available"`
	Count     int  `json:"count"`
}

type dataTransferModules struct {
	CoreConfig     bool `json:"coreConfig"`
	Rules          bool `json:"rules"`
	Scripts        bool `json:"scripts"`
	Rest           bool `json:"rest"`
	AI             bool `json:"ai"`
	CaptureHistory bool `json:"captureHistory"`
	RestHistory    bool `json:"restHistory"`
	GRPCHistory    bool `json:"grpcHistory"`
	AIHistory      bool `json:"aiHistory"`
}

type dataTransferBatchMeta struct {
	ID            string `json:"id"`
	Name          string `json:"name,omitempty"`
	StartedAt     int64  `json:"startedAt,omitempty"`
	EndedAt       int64  `json:"endedAt,omitempty"`
	Count         int    `json:"count"`
	SizeBytes     int64  `json:"sizeBytes"`
	Star          bool   `json:"star,omitempty"`
	AlreadyExists bool   `json:"alreadyExists,omitempty"`
}

type dataTransferCounts struct {
	RulesFiles     int `json:"rulesFiles"`
	ScriptFiles    int `json:"scriptFiles"`
	RestFiles      int `json:"restFiles"`
	SkillFiles     int `json:"skillFiles"`
	HistoryBatches int `json:"historyBatches"`
	RestHistory    int `json:"restHistory"`
	GRPCHistory    int `json:"grpcHistory"`
	AIHistory      int `json:"aiHistory"`
}

type dataTransferManifest struct {
	Format         string                  `json:"format"`
	Version        int                     `json:"version"`
	AppVersion     string                  `json:"appVersion,omitempty"`
	ExportedAt     string                  `json:"exportedAt"`
	Platform       string                  `json:"platform"`
	IncludeSecrets bool                    `json:"includeSecrets"`
	Excluded       []string                `json:"excluded"`
	Modules        dataTransferModules     `json:"modules"`
	Items          []string                `json:"items,omitempty"`
	Counts         dataTransferCounts      `json:"counts"`
	HistoryBatches []dataTransferBatchMeta `json:"historyBatches,omitempty"`
}

type dataTransferExportReq struct {
	TargetDir             string    `json:"targetDir,omitempty"`
	IncludeSecrets        *bool     `json:"includeSecrets"`
	Items                 *[]string `json:"items,omitempty"`
	IncludeCaptureHistory bool      `json:"includeCaptureHistory"`
	HistoryBatchIds       []string  `json:"historyBatchIds"`
	IncludeRestHistory    bool      `json:"includeRestHistory"`
	IncludeGRPCHistory    bool      `json:"includeGrpcHistory"`
	IncludeAIHistory      bool      `json:"includeAiHistory"`
}

type dataTransferImportOptions struct {
	Modules         dataTransferModules `json:"modules"`
	Items           *[]string           `json:"items,omitempty"`
	HistoryBatchIds []string            `json:"historyBatchIds"`
}

type dataTransferImportResult struct {
	OK              bool     `json:"ok"`
	BackupDir       string   `json:"backupDir,omitempty"`
	AppliedModules  []string `json:"appliedModules"`
	ImportedBatches int      `json:"importedBatches"`
	SkippedBatches  int      `json:"skippedBatches"`
	Warnings        []string `json:"warnings,omitempty"`
}

func (a *Server) dtConfigDir() string {
	if a.configPath != "" {
		return filepath.Dir(a.configPath)
	}
	if p := chooseConfigPath(a.certMgr); p != "" {
		return filepath.Dir(p)
	}
	return ""
}

func (a *Server) dtCertDir() string {
	return configDirOf(a.certMgr)
}

func (a *Server) dtHistoryDir() string {
	if a.hist != nil {
		return a.hist.Dir()
	}
	return ""
}

func (a *Server) dtScriptDir() string {
	cfgDir := a.dtConfigDir()
	if cfgDir == "" {
		return ""
	}
	return filepath.Join(cfgDir, "scripts")
}

func (a *Server) dtScriptTplPath() string {
	cfgDir := a.dtConfigDir()
	if cfgDir == "" {
		return ""
	}
	return filepath.Join(cfgDir, scriptTplFileName)
}

func isSafeBatchID(id string) bool {
	if id == "" || id == "." || id == ".." {
		return false
	}
	if strings.ContainsAny(id, `/\:*?"<>|`) {
		return false
	}
	if strings.Contains(id, "..") {
		return false
	}
	return true
}

func isForbiddenTransferName(zipPath string) bool {
	norm := strings.ToLower(path.Clean(strings.ReplaceAll(zipPath, "\\", "/")))
	base := path.Base(norm)
	if dataTransferForbiddenNames[base] {
		return true
	}
	ext := path.Ext(base)
	if dataTransferForbiddenExts[ext] {
		return true
	}
	if strings.Contains(base, ".bak") || strings.Contains(base, ".tmp-") {
		return true
	}
	return false
}

func isSafeZipEntryPath(name string) (string, bool) {
	if name == "" {
		return "", false
	}
	norm := strings.ReplaceAll(name, "\\", "/")
	if strings.HasPrefix(norm, "/") || strings.Contains(norm, ":") {
		return "", false
	}
	for _, seg := range strings.Split(norm, "/") {
		if seg == ".." {
			return "", false
		}
	}
	clean := path.Clean(norm)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, "../") || strings.HasPrefix(clean, "/") {
		return "", false
	}
	allowed := false
	for _, p := range dataTransferAllowedPrefixes {
		if clean == p || strings.HasPrefix(clean, p) {
			allowed = true
			break
		}
	}
	if !allowed {
		return "", false
	}
	if isForbiddenTransferName(clean) {
		return "", false
	}
	return clean, true
}

func zipEntryToItemID(clean string) string {
	if spec, ok := dataTransferSpecByZip[clean]; ok {
		return spec.ID
	}
	if strings.HasPrefix(clean, "scripts/") {
		return "scripts.files"
	}
	if strings.HasPrefix(clean, "ai/skills/") {
		return "ai.skills"
	}
	return ""
}

func inferManifestItems(zr *zip.Reader) []string {
	present := map[string]bool{}
	for _, f := range zr.File {
		if f.FileInfo().IsDir() {
			continue
		}
		clean, ok := isSafeZipEntryPath(f.Name)
		if !ok || clean == "manifest.json" {
			continue
		}
		if id := zipEntryToItemID(clean); id != "" {
			present[id] = true
		}
	}
	return orderedItemIDs(present)
}

func orderedItemIDs(present map[string]bool) []string {
	out := make([]string, 0, len(present))
	for _, spec := range dataTransferItemSpecs {
		if present[spec.ID] {
			out = append(out, spec.ID)
		}
	}
	return out
}

func dirSizeBytes(dir string) int64 {
	var total int64
	_ = filepath.WalkDir(dir, func(_ string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		if fi, ierr := d.Info(); ierr == nil {
			total += fi.Size()
		}
		return nil
	})
	return total
}

func countRegularFiles(dir string) int {
	return countRegularFilesExcept(dir, "")
}

func countRegularFilesExcept(dir, skipBase string) int {
	if dir == "" {
		return 0
	}
	st, err := os.Stat(dir)
	if err != nil || !st.IsDir() {
		return 0
	}
	n := 0
	_ = filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		if skipBase != "" && strings.EqualFold(filepath.Base(p), skipBase) {
			return nil
		}
		if !isForbiddenTransferName(p) {
			n++
		}
		return nil
	})
	return n
}

func fileExistsRegular(p string) bool {
	if p == "" {
		return false
	}
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}

func countJSONArrayFile(p string) int {
	b, err := os.ReadFile(p)
	if err != nil || len(b) == 0 {
		return 0
	}
	var arr []json.RawMessage
	if json.Unmarshal(b, &arr) == nil {
		return len(arr)
	}
	return 0
}

func (a *Server) collectLocalHistoryBatches() ([]dataTransferBatchMeta, bool) {
	if a.hist == nil || a.dtHistoryDir() == "" {
		return []dataTransferBatchMeta{}, false
	}
	batches, err := a.hist.ListLite()
	if err != nil {
		return []dataTransferBatchMeta{}, false
	}
	out := make([]dataTransferBatchMeta, 0, len(batches))
	needWarm := false
	for _, b := range batches {
		if b == nil || !isSafeBatchID(b.ID) {
			continue
		}
		if b.SizeBytes == 0 && b.Count > 0 {
			needWarm = true
		}
		out = append(out, dataTransferBatchMeta{
			ID:        b.ID,
			Name:      b.Name,
			StartedAt: b.StartedAt,
			EndedAt:   b.EndedAt,
			Count:     b.Count,
			SizeBytes: b.SizeBytes,
			Star:      b.Star,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].StartedAt > out[j].StartedAt
	})
	return out, needWarm
}

func (a *Server) itemDiskPath(spec dataTransferItemSpec) string {
	cfgDir := a.dtConfigDir()
	certDir := a.dtCertDir()
	switch spec.ID {
	case "core.config":
		return a.configPath
	case "core.tun":
		return filepath.Join(a.dtTunDir(), "tun_config.json")
	case "scripts.templates":
		return a.dtScriptTplPath()
	case "scripts.files":
		return a.dtScriptDir()
	case "ai.skills":
		if cfgDir == "" {
			return ""
		}
		return filepath.Join(cfgDir, "skills")
	case "ai.config":
		if cfgDir == "" {
			return ""
		}
		return filepath.Join(cfgDir, "ai.json")
	}
	switch spec.Group {
	case "coreConfig":
		if cfgDir == "" {
			return ""
		}
		return filepath.Join(cfgDir, strings.TrimPrefix(spec.ZipPath, "config/"))
	case "rules":
		if certDir == "" {
			return ""
		}
		return filepath.Join(certDir, strings.TrimPrefix(spec.ZipPath, "rules/"))
	case "rest":
		if cfgDir == "" {
			return ""
		}
		return filepath.Join(cfgDir, "rest", strings.TrimPrefix(spec.ZipPath, "rest/"))
	}
	return ""
}

func (a *Server) dtTunDir() string {
	if a.configPath != "" {
		dir := filepath.Dir(a.configPath)
		if dir != "" && dir != "." {
			return dir
		}
	}
	return a.tunDir()
}

func (a *Server) collectOverviewSummary() (map[string]dataTransferItemStatus, dataTransferCounts) {
	items := make(map[string]dataTransferItemStatus, len(dataTransferItemSpecs))
	c := dataTransferCounts{}
	for _, spec := range dataTransferItemSpecs {
		switch spec.ID {
		case "core.config":
			items[spec.ID] = dataTransferItemStatus{Available: true, Count: 1}
		case "ai.config":
			avail := a.aiStore != nil || fileExistsRegular(a.itemDiskPath(spec))
			cnt := 0
			if avail {
				cnt = 1
			}
			items[spec.ID] = dataTransferItemStatus{Available: avail, Count: cnt}
		case "scripts.files":
			n := countRegularFilesExcept(a.itemDiskPath(spec), scriptTplFileName)
			c.ScriptFiles = n
			items[spec.ID] = dataTransferItemStatus{Available: n > 0, Count: n}
		case "ai.skills":
			n := countRegularFiles(a.itemDiskPath(spec))
			c.SkillFiles = n
			items[spec.ID] = dataTransferItemStatus{Available: n > 0, Count: n}
		default:
			avail := fileExistsRegular(a.itemDiskPath(spec))
			cnt := 0
			if avail {
				cnt = 1
				switch spec.Group {
				case "rules":
					c.RulesFiles++
				case "rest":
					c.RestFiles++
				}
			}
			items[spec.ID] = dataTransferItemStatus{Available: avail, Count: cnt}
		}
	}

	cfgDir := a.dtConfigDir()
	if a.restStore != nil {
		c.RestHistory = a.restStore.HistoryCount()
	} else if cfgDir != "" {
		c.RestHistory = countJSONArrayFile(filepath.Join(cfgDir, "rest", "history.json"))
	}
	if a.grpcStore != nil {
		c.GRPCHistory = a.grpcStore.HistoryCount()
	} else if cfgDir != "" {
		c.GRPCHistory = countJSONArrayFile(filepath.Join(cfgDir, "grpc_history.json"))
	}
	if conv := a.getAIConvStore(); conv != nil {
		c.AIHistory = conv.Count()
	} else if cfgDir != "" {
		aiConvIdx := countJSONArrayFile(filepath.Join(cfgDir, aiConvDirName, aiConvIndexFile))
		if aiConvIdx > 0 {
			c.AIHistory = aiConvIdx
		} else {
			c.AIHistory = countRegularFiles(filepath.Join(cfgDir, aiHistoryDirName))
		}
	}
	return items, c
}

func sanitizeConfigForExport(cfg Config, includeSecrets bool) Config {
	cp := cfg
	// 绝对排除本机强绑定字段与运行态开关
	cp.StoragePath = ""
	cp.HistoryDir = ""
	cp.DesktopID = ""
	cp.DesktopMachineHash = ""
	cp.CollabToken = ""
	cp.SysProxyWritten = ""
	cp.SystemProxy = false
	cp.Capturing = false
	cp.UpstreamCAFile = ""
	cp.ClientCertFile = ""
	cp.ClientKeyFile = ""
	cp.HostClientCerts = nil
	if !includeSecrets {
		cp.ProxyAuthPass = ""
		cp.ClientCertPassword = ""
	}
	return cp
}

func mergeConfigOnImport(current, incoming Config) Config {
	out := incoming
	// 保护目标机本机强绑定字段与当前抓包/系统代理状态
	out.StoragePath = current.StoragePath
	out.HistoryDir = current.HistoryDir
	out.DesktopID = current.DesktopID
	out.DesktopMachineHash = current.DesktopMachineHash
	out.CollabToken = current.CollabToken
	out.SysProxyWritten = current.SysProxyWritten
	out.SystemProxy = current.SystemProxy
	out.Capturing = current.Capturing
	out.ListenIP = current.ListenIP
	out.Port = current.Port
	out.UpstreamCAFile = current.UpstreamCAFile
	out.ClientCertFile = current.ClientCertFile
	out.ClientKeyFile = current.ClientKeyFile
	out.HostClientCerts = current.HostClientCerts
	if out.Theme == "" {
		out.Theme = current.Theme
	}
	if out.Locale == "" {
		out.Locale = current.Locale
	}
	return out
}

func (a *Server) handleDataTransferOverview(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	batches, needWarm := a.collectLocalHistoryBatches()
	if needWarm && a.hist != nil {
		// 仅触发后台静默回填老批次体积，绝不阻塞当前 HTTP 响应。
		_ = a.hist.StatsWarm()
	}
	items, counts := a.collectOverviewSummary()
	counts.HistoryBatches = len(batches)

	a.cfgMu.Lock()
	hasProxyPass := a.cfg.ProxyAuthPass != ""
	a.cfgMu.Unlock()

	hasAIKey := false
	if a.aiStore != nil {
		snap := a.aiStore.Snapshot()
		if snap.HasSearchKey || snap.MCPTokenCount > 0 {
			hasAIKey = true
		}
		for _, p := range snap.Profiles {
			if p.HasKey {
				hasAIKey = true
				break
			}
		}
	}

	resp := map[string]any{
		"counts":         counts,
		"items":          items,
		"historyBatches": batches,
		"hasSecrets":     hasProxyPass || hasAIKey,
		"excluded":       []string{"ca_certificates", "machine_identity", "local_paths", "runtime_cache"},
		"warmingSizes":   needWarm,
	}
	if checkDir := strings.TrimSpace(r.URL.Query().Get("targetDir")); checkDir != "" {
		resp["targetDirValid"] = isValidExportDir(checkDir)
	}
	writeJSON(w, http.StatusOK, resp)
}

func writeZipBytes(zw *zip.Writer, zipName string, data []byte) error {
	clean, ok := isSafeZipEntryPath(zipName)
	if !ok {
		return nil
	}
	hdr := &zip.FileHeader{
		Name:     clean,
		Method:   zip.Deflate,
		Modified: time.Now(),
	}
	w, err := zw.CreateHeader(hdr)
	if err != nil {
		return err
	}
	_, err = w.Write(data)
	return err
}

// uniqueExportZipPath 在目标目录下生成不覆盖既有文件的导出包路径。
func uniqueExportZipPath(dir, base string) (string, string, error) {
	name := base + ".zip"
	full := filepath.Join(dir, name)
	if _, err := os.Stat(full); errors.Is(err, os.ErrNotExist) {
		return full, name, nil
	}
	for i := 1; i <= 999; i++ {
		name = fmt.Sprintf("%s-%d.zip", base, i)
		full = filepath.Join(dir, name)
		if _, err := os.Stat(full); errors.Is(err, os.ErrNotExist) {
			return full, name, nil
		}
	}
	return "", "", fmt.Errorf("导出目录中同名配置包过多")
}

func (a *Server) writeDataTransferZip(out io.Writer, req dataTransferExportReq, selectedItems map[string]bool, includeSecrets bool) (dataTransferManifest, error) {
	return a.writeDataTransferZipCtx(context.Background(), out, req, selectedItems, includeSecrets, nil)
}

func (a *Server) handleDataTransferExport(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	req, selectedItems, includeSecrets, errMsg := parseExportRequest(r)
	if errMsg != "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": errMsg})
		return
	}

	base := fmt.Sprintf("qing-config-%s", time.Now().Format("20060102-150405"))
	if rawDir := strings.TrimSpace(req.TargetDir); rawDir != "" {
		targetDir, dirCode, dirErr := validateExportTargetDir(rawDir)
		if dirCode != "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": dirErr, "code": dirCode})
			return
		}
		finalPath, filename, err := uniqueExportZipPath(targetDir, base)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
			return
		}
		// 临时文件与目标目录同级，避免跨盘符 Rename 失败并保证原子落盘。
		tmpFile, err := os.CreateTemp(targetDir, ".qing-export-*.tmp")
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
			return
		}
		tmpPath := tmpFile.Name()
		cleanupTmp := func() {
			_ = tmpFile.Close()
			_ = os.Remove(tmpPath)
		}
		bw := bufio.NewWriterSize(tmpFile, dtZipBufSize)
		if _, err := a.writeDataTransferZipCtx(r.Context(), bw, req, selectedItems, includeSecrets, nil); err != nil {
			cleanupTmp()
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
			return
		}
		if err := bw.Flush(); err != nil {
			cleanupTmp()
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
			return
		}
		if err := tmpFile.Close(); err != nil {
			_ = os.Remove(tmpPath)
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
			return
		}
		if err := os.Rename(tmpPath, finalPath); err != nil {
			_ = os.Remove(tmpPath)
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
			return
		}
		var size int64
		if fi, serr := os.Stat(finalPath); serr == nil {
			size = fi.Size()
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":       true,
			"path":     finalPath,
			"dir":      targetDir,
			"filename": filename,
			"size":     size,
		})
		return
	}

	var buf bytes.Buffer
	if _, err := a.writeDataTransferZipCtx(r.Context(), &buf, req, selectedItems, includeSecrets, nil); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	filename := base + ".zip"
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, filename))
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(buf.Bytes())
}

func currentAppVersion() string {
	return appver.Current()
}

func readUploadedZip(r *http.Request) (*zip.Reader, int64, []byte, error) {
	if err := r.ParseMultipartForm(32 << 20); err != nil {
		return nil, 0, nil, fmt.Errorf("解析上传表单失败: %w", err)
	}
	file, _, err := r.FormFile("file")
	if err != nil {
		return nil, 0, nil, fmt.Errorf("缺少上传文件: %w", err)
	}
	defer file.Close()
	raw, err := io.ReadAll(io.LimitReader(file, dataTransferMaxUploadBytes+1))
	if err != nil {
		return nil, 0, nil, err
	}
	if int64(len(raw)) > dataTransferMaxUploadBytes {
		return nil, 0, nil, fmt.Errorf("配置包超过大小上限（%d MB）", dataTransferMaxUploadBytes/(1024*1024))
	}
	zr, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil {
		return nil, 0, nil, fmt.Errorf("不是有效的 ZIP 配置包: %w", err)
	}
	return zr, int64(len(raw)), raw, nil
}

func parseAndValidateManifest(zr *zip.Reader) (*dataTransferManifest, error) {
	var manifestFile *zip.File
	var totalUncompressed uint64
	for _, f := range zr.File {
		if _, ok := isSafeZipEntryPath(f.Name); !ok {
			return nil, fmt.Errorf("配置包包含非法或受禁文件路径: %s", f.Name)
		}
		if f.UncompressedSize64 > dataTransferMaxFileBytes {
			return nil, fmt.Errorf("配置包内单文件超过上限: %s", f.Name)
		}
		totalUncompressed += f.UncompressedSize64
		if totalUncompressed > dataTransferMaxExtractBytes {
			return nil, errors.New("配置包解压后体积超过安全上限")
		}
		if path.Clean(strings.ReplaceAll(f.Name, "\\", "/")) == "manifest.json" {
			manifestFile = f
		}
	}
	if manifestFile == nil {
		return nil, errors.New("配置包缺少 manifest.json")
	}
	rc, err := manifestFile.Open()
	if err != nil {
		return nil, err
	}
	defer rc.Close()
	raw, err := io.ReadAll(io.LimitReader(rc, 4*1024*1024))
	if err != nil {
		return nil, err
	}
	var m dataTransferManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, fmt.Errorf("manifest.json 解析失败: %w", err)
	}
	if m.Format != dataTransferFormat {
		return nil, fmt.Errorf("不支持的配置包格式: %s", m.Format)
	}
	if m.Version <= 0 || m.Version > dataTransferVersion {
		return nil, fmt.Errorf("不支持的配置包版本: %d", m.Version)
	}
	return &m, nil
}

func readZipEntryLimited(f *zip.File) ([]byte, error) {
	rc, err := f.Open()
	if err != nil {
		return nil, err
	}
	defer rc.Close()
	data, err := io.ReadAll(io.LimitReader(rc, dataTransferMaxFileBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > dataTransferMaxFileBytes {
		return nil, fmt.Errorf("文件超出读取上限: %s", f.Name)
	}
	return data, nil
}

func (a *Server) handleDataTransferImportInspect(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	zr, zipSize, _, err := readUploadedZip(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	m, err := parseAndValidateManifest(zr)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	if len(m.Items) == 0 {
		m.Items = inferManifestItems(zr)
	}
	histDir := a.dtHistoryDir()
	for i := range m.HistoryBatches {
		id := m.HistoryBatches[i].ID
		if histDir != "" && isSafeBatchID(id) {
			if st, serr := os.Stat(filepath.Join(histDir, "batches", id)); serr == nil && st.IsDir() {
				m.HistoryBatches[i].AlreadyExists = true
			}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"manifest": m,
		"zipSize":  zipSize,
	})
}

func backupFileIfExists(srcPath, backupRoot, relName string) {
	if srcPath == "" {
		return
	}
	data, err := os.ReadFile(srcPath)
	if err != nil {
		return
	}
	dst := filepath.Join(backupRoot, filepath.FromSlash(relName))
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return
	}
	_ = os.WriteFile(dst, data, 0o600)
}

func pruneOldImportBackups(backupsDir string, keep int) {
	entries, err := os.ReadDir(backupsDir)
	if err != nil || len(entries) <= keep {
		return
	}
	var names []string
	for _, e := range entries {
		if e.IsDir() && strings.HasPrefix(e.Name(), "pre-import-") {
			names = append(names, e.Name())
		}
	}
	if len(names) <= keep {
		return
	}
	sort.Strings(names)
	for _, n := range names[:len(names)-keep] {
		_ = os.RemoveAll(filepath.Join(backupsDir, n))
	}
}

func (a *Server) createPreImportBackup(cfgDir string, itemAllowed func(string) bool) string {
	if cfgDir == "" {
		return ""
	}
	hasAny := false
	for _, spec := range dataTransferItemSpecs {
		if !spec.IsDir && itemAllowed(spec.ID) {
			hasAny = true
			break
		}
	}
	if !hasAny {
		return ""
	}
	backupsDir := filepath.Join(cfgDir, "backups")
	backupRoot := filepath.Join(backupsDir, "pre-import-"+time.Now().Format("20060102-150405"))
	if err := os.MkdirAll(backupRoot, 0o755); err != nil {
		return ""
	}
	for _, spec := range dataTransferItemSpecs {
		if spec.IsDir || !itemAllowed(spec.ID) {
			continue
		}
		backupFileIfExists(a.itemDiskPath(spec), backupRoot, spec.ZipPath)
	}
	pruneOldImportBackups(backupsDir, dataTransferMaxBackups)
	return backupRoot
}

func groupEnabled(m dataTransferModules, group string) bool {
	switch group {
	case "coreConfig":
		return m.CoreConfig
	case "rules":
		return m.Rules
	case "scripts":
		return m.Scripts
	case "rest":
		return m.Rest
	case "ai":
		return m.AI
	default:
		return false
	}
}

func (a *Server) handleDataTransferImportApply(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	zr, _, _, err := readUploadedZip(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	manifest, err := parseAndValidateManifest(zr)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	var opts dataTransferImportOptions
	optsRaw := strings.TrimSpace(r.FormValue("options"))
	if optsRaw == "" {
		opts.Modules = manifest.Modules
		for _, bm := range manifest.HistoryBatches {
			if isSafeBatchID(bm.ID) {
				opts.HistoryBatchIds = append(opts.HistoryBatchIds, bm.ID)
			}
		}
	} else if err := json.Unmarshal([]byte(optsRaw), &opts); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "options 解析失败: " + err.Error()})
		return
	}

	var selectedItems map[string]bool
	if opts.Items != nil {
		selectedItems = make(map[string]bool, len(*opts.Items))
		for _, raw := range *opts.Items {
			id := strings.TrimSpace(raw)
			if _, ok := dataTransferSpecByID[id]; ok {
				selectedItems[id] = true
			}
		}
	}
	itemAllowed := func(id string) bool {
		if selectedItems != nil {
			return selectedItems[id]
		}
		spec, ok := dataTransferSpecByID[id]
		if !ok {
			return false
		}
		return groupEnabled(opts.Modules, spec.Group)
	}

	selectedBatches := map[string]bool{}
	for _, id := range opts.HistoryBatchIds {
		id = strings.TrimSpace(id)
		if isSafeBatchID(id) {
			selectedBatches[id] = true
		}
	}

	cfgDir := a.dtConfigDir()
	certDir := a.dtCertDir()
	histDir := a.dtHistoryDir()

	backupDir := a.createPreImportBackup(cfgDir, itemAllowed)
	result := dataTransferImportResult{
		OK:             true,
		BackupDir:      backupDir,
		AppliedModules: []string{},
	}

	appliedSet := map[string]bool{}
	markApplied := func(name string) {
		if !appliedSet[name] {
			appliedSet[name] = true
			result.AppliedModules = append(result.AppliedModules, name)
		}
	}

	batchExistsOnDisk := map[string]bool{}
	batchImported := map[string]bool{}
	batchImportedBytes := map[string]int64{}
	if opts.Modules.CaptureHistory && histDir != "" {
		for id := range selectedBatches {
			if st, serr := os.Stat(filepath.Join(histDir, "batches", id)); serr == nil && st.IsDir() {
				batchExistsOnDisk[id] = true
			}
		}
	}

	for _, f := range zr.File {
		if f.FileInfo().IsDir() {
			continue
		}
		clean, ok := isSafeZipEntryPath(f.Name)
		if !ok || clean == "manifest.json" {
			continue
		}
		switch {
		case strings.HasPrefix(clean, "config/"):
			itemID := zipEntryToItemID(clean)
			if itemID == "" || !itemAllowed(itemID) {
				continue
			}
			rel := strings.TrimPrefix(clean, "config/")
			data, rerr := readZipEntryLimited(f)
			if rerr != nil {
				result.Warnings = append(result.Warnings, clean+": "+rerr.Error())
				continue
			}
			if rel == "config.json" {
				var incoming Config
				if uerr := json.Unmarshal(data, &incoming); uerr != nil {
					result.Warnings = append(result.Warnings, "config.json 解析失败: "+uerr.Error())
					continue
				}
				a.cfgMu.Lock()
				merged := mergeConfigOnImport(a.cfg, incoming)
				a.cfg = merged
				a.cfgMu.Unlock()
				a.saveConfig()
				_ = a.applyPolicy(merged)
				markApplied("coreConfig")
			} else if rel == "tun_config.json" {
				dst := filepath.Join(a.dtTunDir(), "tun_config.json")
				if werr := atomicfile.WriteFile(dst, data, 0o600); werr != nil {
					result.Warnings = append(result.Warnings, clean+": "+werr.Error())
					continue
				}
				appliedSet["tun"] = true
				markApplied("coreConfig")
			} else if cfgDir != "" && !strings.Contains(rel, "/") {
				dst := filepath.Join(cfgDir, rel)
				if werr := atomicfile.WriteFile(dst, data, 0o600); werr != nil {
					result.Warnings = append(result.Warnings, clean+": "+werr.Error())
					continue
				}
				markApplied("coreConfig")
			}

		case strings.HasPrefix(clean, "rules/") && certDir != "":
			itemID := zipEntryToItemID(clean)
			if itemID == "" || !itemAllowed(itemID) {
				continue
			}
			rel := strings.TrimPrefix(clean, "rules/")
			if strings.Contains(rel, "/") || isForbiddenTransferName(rel) {
				continue
			}
			data, rerr := readZipEntryLimited(f)
			if rerr != nil {
				result.Warnings = append(result.Warnings, clean+": "+rerr.Error())
				continue
			}
			dst := filepath.Join(certDir, rel)
			if werr := atomicfile.WriteFile(dst, data, 0o644); werr != nil {
				result.Warnings = append(result.Warnings, clean+": "+werr.Error())
				continue
			}
			markApplied("rules")

		case strings.HasPrefix(clean, "scripts/") && cfgDir != "":
			itemID := zipEntryToItemID(clean)
			if itemID == "" || !itemAllowed(itemID) {
				continue
			}
			rel := strings.TrimPrefix(clean, "scripts/")
			data, rerr := readZipEntryLimited(f)
			if rerr != nil {
				result.Warnings = append(result.Warnings, clean+": "+rerr.Error())
				continue
			}
			dst := filepath.Join(cfgDir, "scripts", filepath.FromSlash(rel))
			if clean == "scripts/script-templates.json" {
				dst = a.dtScriptTplPath()
			}
			if werr := atomicfile.WriteFile(dst, data, 0o644); werr != nil {
				result.Warnings = append(result.Warnings, clean+": "+werr.Error())
				continue
			}
			markApplied("scripts")

		case strings.HasPrefix(clean, "rest/") && cfgDir != "":
			itemID := zipEntryToItemID(clean)
			if itemID == "" || !itemAllowed(itemID) {
				continue
			}
			rel := strings.TrimPrefix(clean, "rest/")
			if strings.Contains(rel, "/") {
				continue
			}
			data, rerr := readZipEntryLimited(f)
			if rerr != nil {
				result.Warnings = append(result.Warnings, clean+": "+rerr.Error())
				continue
			}
			dst := filepath.Join(cfgDir, "rest", rel)
			if werr := atomicfile.WriteFile(dst, data, 0o600); werr != nil {
				result.Warnings = append(result.Warnings, clean+": "+werr.Error())
				continue
			}
			markApplied("rest")

		case strings.HasPrefix(clean, "ai/") && cfgDir != "":
			itemID := zipEntryToItemID(clean)
			if itemID == "" || !itemAllowed(itemID) {
				continue
			}
			rel := strings.TrimPrefix(clean, "ai/")
			data, rerr := readZipEntryLimited(f)
			if rerr != nil {
				result.Warnings = append(result.Warnings, clean+": "+rerr.Error())
				continue
			}
			if rel == "ai.json" {
				if a.aiStore != nil {
					if ierr := a.aiStore.ImportJSON(data); ierr != nil {
						result.Warnings = append(result.Warnings, "ai.json: "+ierr.Error())
						continue
					}
				} else {
					dst := filepath.Join(cfgDir, "ai.json")
					if werr := atomicfile.WriteFile(dst, data, 0o600); werr != nil {
						result.Warnings = append(result.Warnings, clean+": "+werr.Error())
						continue
					}
				}
				markApplied("ai")
			} else if strings.HasPrefix(rel, "skills/") {
				dst := filepath.Join(cfgDir, filepath.FromSlash(rel))
				if werr := atomicfile.WriteFile(dst, data, 0o644); werr != nil {
					result.Warnings = append(result.Warnings, clean+": "+werr.Error())
					continue
				}
				markApplied("ai")
			}

		case strings.HasPrefix(clean, "history/batches/") && opts.Modules.CaptureHistory && histDir != "":
			rel := strings.TrimPrefix(clean, "history/batches/")
			parts := strings.SplitN(rel, "/", 2)
			if len(parts) < 2 {
				continue
			}
			bid := parts[0]
			if !isSafeBatchID(bid) {
				continue
			}
			if !selectedBatches[bid] {
				continue
			}
			if batchExistsOnDisk[bid] {
				continue
			}
			data, rerr := readZipEntryLimited(f)
			if rerr != nil {
				result.Warnings = append(result.Warnings, clean+": "+rerr.Error())
				continue
			}
			dst := filepath.Join(histDir, "batches", bid, filepath.FromSlash(parts[1]))
			if werr := atomicfile.WriteFile(dst, data, 0o644); werr != nil {
				result.Warnings = append(result.Warnings, clean+": "+werr.Error())
				continue
			}
			batchImported[bid] = true
			batchImportedBytes[bid] += int64(len(data))
			markApplied("captureHistory")

		case clean == "history/rest_history.json" && opts.Modules.RestHistory && cfgDir != "":
			data, rerr := readZipEntryLimited(f)
			if rerr != nil {
				result.Warnings = append(result.Warnings, clean+": "+rerr.Error())
				continue
			}
			if werr := atomicfile.WriteFile(filepath.Join(cfgDir, "rest", "history.json"), data, 0o600); werr != nil {
				result.Warnings = append(result.Warnings, clean+": "+werr.Error())
				continue
			}
			markApplied("restHistory")

		case clean == "history/grpc_history.json" && opts.Modules.GRPCHistory && cfgDir != "":
			data, rerr := readZipEntryLimited(f)
			if rerr != nil {
				result.Warnings = append(result.Warnings, clean+": "+rerr.Error())
				continue
			}
			if werr := atomicfile.WriteFile(filepath.Join(cfgDir, "grpc_history.json"), data, 0o600); werr != nil {
				result.Warnings = append(result.Warnings, clean+": "+werr.Error())
				continue
			}
			markApplied("grpcHistory")

		case strings.HasPrefix(clean, "history/ai_conversations/") && opts.Modules.AIHistory && cfgDir != "":
			rel := strings.TrimPrefix(clean, "history/ai_conversations/")
			data, rerr := readZipEntryLimited(f)
			if rerr != nil {
				result.Warnings = append(result.Warnings, clean+": "+rerr.Error())
				continue
			}
			dst := filepath.Join(cfgDir, aiConvDirName, filepath.FromSlash(rel))
			if werr := atomicfile.WriteFile(dst, data, 0o600); werr != nil {
				result.Warnings = append(result.Warnings, clean+": "+werr.Error())
				continue
			}
			markApplied("aiHistory")

		case strings.HasPrefix(clean, "history/ai_history/") && opts.Modules.AIHistory && cfgDir != "":
			rel := strings.TrimPrefix(clean, "history/ai_history/")
			data, rerr := readZipEntryLimited(f)
			if rerr != nil {
				result.Warnings = append(result.Warnings, clean+": "+rerr.Error())
				continue
			}
			dst := filepath.Join(cfgDir, aiHistoryDirName, filepath.FromSlash(rel))
			if werr := atomicfile.WriteFile(dst, data, 0o600); werr != nil {
				result.Warnings = append(result.Warnings, clean+": "+werr.Error())
				continue
			}
			markApplied("aiHistory")
		}
	}

	if a.hist != nil {
		for bid := range batchImported {
			a.hist.RecordBatchSize(bid, batchImportedBytes[bid])
		}
	}
	result.ImportedBatches = len(batchImported)
	result.SkippedBatches = len(batchExistsOnDisk)

	a.reloadAfterDataImport(appliedSet)
	writeJSON(w, http.StatusOK, result)
}

func (a *Server) reloadAfterDataImport(applied map[string]bool) {
	if applied["coreConfig"] {
		a.reloadListUI()
		a.reloadSSLProxying()
		a.reloadProtoSchemas()
		if a.grpcStore != nil {
			a.grpcStore.Reload()
		}
		if a.onLocaleChange != nil {
			a.onLocaleChange(a.EffectiveLocale())
		}
		a.broadcastConfigChanged("config")
	}
	if applied["tun"] {
		a.tunMu.Lock()
		ctrl := a.tunCtrl
		a.tunMu.Unlock()
		if ctrl != nil {
			if b, err := os.ReadFile(filepath.Join(a.dtTunDir(), "tun_config.json")); err == nil {
				var tcfg tun.Config
				if json.Unmarshal(b, &tcfg) == nil {
					ctrl.SetConfig(tcfg)
				}
			}
		}
		a.broadcastConfigChanged("config")
	}
	if applied["rules"] && a.srv != nil {
		a.reloadProxyRules()
		a.broadcastConfigChanged("rules")
	}
	if applied["rest"] || applied["restHistory"] {
		if a.restStore != nil {
			a.restStore.Reload()
		}
		a.broadcastConfigChanged("rest")
	}
	if applied["grpcHistory"] && a.grpcStore != nil {
		a.grpcStore.Reload()
	}
	if applied["ai"] && a.aiStore != nil {
		a.aiStore.Reload()
		a.broadcastConfigChanged("ai")
	}
	if applied["aiHistory"] && a.aiConvStore != nil {
		a.aiConvStore.Reload()
	}
	if applied["captureHistory"] && a.hist != nil {
		a.hist.ReloadIndex()
		a.broadcastConfigChanged("history")
	}
}

func (a *Server) reloadProxyRules() {
	a.srv.LoadRules()
	a.srv.LoadRewriteConfig()
	a.srv.LoadBreakpoints()
	a.srv.LoadGatewayConfig()
	a.srv.LoadHostsConfig()
	a.srv.LoadThrottleConfig()
	a.srv.LoadExtRules()
	a.srv.LoadExtConfig()
	a.srv.LoadReverseProxyConfig()
	a.srv.LoadAutoHLConfig()
	a.srv.LoadAIConfig()
}
