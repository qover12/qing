package uisrv

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"hash/crc32"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	kflate "github.com/klauspost/compress/flate"
)

const (
	// dtMinCompressBytes 小于该阈值的文件压缩收益极低甚至变大，直接 Store 直拷。
	dtMinCompressBytes = 512
	// dtParallelMaxFileBytes 低于该阈值的文件走多核并发预读预压缩，大文件走分块流式写入防止内存峰值。
	dtParallelMaxFileBytes = 2 * 1024 * 1024
	dtZipBufSize           = 512 * 1024
	dtStreamCopyBufSize    = 128 * 1024
	dtProgressThrottle     = 80 * time.Millisecond
	dtTaskRetainTTL        = 5 * time.Minute
	dtTaskMaxRetained      = 12
	dtDisconnectGrace      = 5 * time.Second
)

var (
	errExportCanceled = errors.New("export canceled")

	dtFlatePool = sync.Pool{
		New: func() any {
			w, _ := kflate.NewWriter(io.Discard, kflate.BestSpeed)
			return w
		},
	}

	dtPrecompressedExts = map[string]bool{
		".gz": true, ".br": true, ".zst": true, ".zip": true,
		".png": true, ".jpg": true, ".jpeg": true, ".webp": true,
		".gif": true, ".avif": true, ".ico": true,
		".woff": true, ".woff2": true,
		".mp4": true, ".m4v": true, ".mov": true, ".webm": true, ".mkv": true,
		".mp3": true, ".m4a": true, ".aac": true, ".ogg": true, ".opus": true, ".flac": true,
		".7z": true, ".rar": true, ".xz": true, ".bz2": true,
	}
)

// dtPooledFlateWriter 包装 klauspost/flate，关闭时自动归还 sync.Pool，避免每文件反复分配压缩字典。
type dtPooledFlateWriter struct {
	w      *kflate.Writer
	closed bool
}

func (p *dtPooledFlateWriter) Write(b []byte) (int, error) {
	return p.w.Write(b)
}

func (p *dtPooledFlateWriter) Close() error {
	if p.closed {
		return nil
	}
	p.closed = true
	err := p.w.Close()
	p.w.Reset(io.Discard)
	dtFlatePool.Put(p.w)
	p.w = nil
	return err
}

func dtNewPooledFlate(dst io.Writer) (io.WriteCloser, error) {
	w := dtFlatePool.Get().(*kflate.Writer)
	w.Reset(dst)
	return &dtPooledFlateWriter{w: w}, nil
}

// shouldStoreUncompressed 结合体积、扩展名与文件头魔数判断是否直接 zip.Store 零压缩写入。
func shouldStoreUncompressed(zipName string, size int64, head []byte) bool {
	if size < dtMinCompressBytes {
		return true
	}
	ext := strings.ToLower(path.Ext(zipName))
	if dtPrecompressedExts[ext] {
		return true
	}
	if len(head) >= 2 && head[0] == 0x1f && head[1] == 0x8b {
		return true // gzip
	}
	if len(head) >= 3 && head[0] == 0xff && head[1] == 0xd8 && head[2] == 0xff {
		return true // jpeg
	}
	if len(head) >= 3 && head[0] == 'B' && head[1] == 'Z' && head[2] == 'h' {
		return true // bzip2
	}
	if len(head) >= 3 && head[0] == 'I' && head[1] == 'D' && head[2] == '3' {
		return true // mp3 ID3
	}
	if len(head) >= 4 {
		if head[0] == 'P' && head[1] == 'K' && head[2] == 0x03 && head[3] == 0x04 {
			return true // zip
		}
		if head[0] == 0x28 && head[1] == 0xb5 && head[2] == 0x2f && head[3] == 0xfd {
			return true // zstd
		}
		if head[0] == 'G' && head[1] == 'I' && head[2] == 'F' && head[3] == '8' {
			return true // gif
		}
		if head[0] == 'w' && head[1] == 'O' && head[2] == 'F' && (head[3] == 'F' || head[3] == '2') {
			return true // woff / woff2
		}
		if head[0] == 0x1a && head[1] == 0x45 && head[2] == 0xdf && head[3] == 0xa3 {
			return true // webm / mkv
		}
		if head[0] == 'O' && head[1] == 'g' && head[2] == 'g' && head[3] == 'S' {
			return true // ogg
		}
		if head[0] == 'f' && head[1] == 'L' && head[2] == 'a' && head[3] == 'C' {
			return true // flac
		}
		if head[0] == 'R' && head[1] == 'a' && head[2] == 'r' && head[3] == '!' {
			return true // rar
		}
	}
	if len(head) >= 6 {
		if head[0] == 0xfd && head[1] == 0x37 && head[2] == 0x7a && head[3] == 0x58 && head[4] == 0x5a && head[5] == 0x00 {
			return true // xz
		}
		if head[0] == 0x37 && head[1] == 0x7a && head[2] == 0xbc && head[3] == 0xaf && head[4] == 0x27 && head[5] == 0x1c {
			return true // 7z
		}
	}
	if len(head) >= 8 {
		if head[0] == 0x89 && head[1] == 'P' && head[2] == 'N' && head[3] == 'G' &&
			head[4] == 0x0d && head[5] == 0x0a && head[6] == 0x1a && head[7] == 0x0a {
			return true // png
		}
		if head[4] == 'f' && head[5] == 't' && head[6] == 'y' && head[7] == 'p' {
			return true // mp4 / mov / avif / heic
		}
	}
	if len(head) >= 12 &&
		head[0] == 'R' && head[1] == 'I' && head[2] == 'F' && head[3] == 'F' &&
		head[8] == 'W' && head[9] == 'E' && head[10] == 'B' && head[11] == 'P' {
		return true // webp
	}
	return false
}

// dtExportPlanEntry 描述扫描阶段产出的单个待打包条目。
type dtExportPlanEntry struct {
	ZipPath  string
	DiskPath string
	MemBytes []byte
	Size     int64
	ModTime  time.Time
	Module   string // coreConfig | rules | scripts | rest | ai | captureHistory | restHistory | grpcHistory | aiHistory
	ItemID   string
	Group    string
	BatchID  string
	AISub    string // "conv" | "hist"
}

type dtPreparedEntry struct {
	entry      dtExportPlanEntry
	method     uint16
	crc        uint32
	origSize   int64
	payload    []byte
	modTime    time.Time
	skipped    bool
	err        error
}

type dtExportProgress struct {
	TaskID      string  `json:"taskId"`
	Status      string  `json:"status"` // scanning | packing | finalizing | done | canceled | error
	Module      string  `json:"module,omitempty"`
	DoneFiles   int     `json:"doneFiles"`
	TotalFiles  int     `json:"totalFiles"`
	DoneBytes   int64   `json:"doneBytes"`
	TotalBytes  int64   `json:"totalBytes"`
	Percent     float64 `json:"percent"` // -1 表示不确定进度（扫描中）
	BytesPerSec int64   `json:"bytesPerSec"`
	ElapsedMs   int64   `json:"elapsedMs"`
	Path        string  `json:"path,omitempty"`
	Dir         string  `json:"dir,omitempty"`
	Filename    string  `json:"filename,omitempty"`
	Size        int64   `json:"size,omitempty"`
	Error       string  `json:"error,omitempty"`
}

type dtProgressHook interface {
	OnScan(foundFiles int, foundBytes int64, module string)
	OnPlanReady(totalFiles int, totalBytes int64)
	OnAdvance(deltaFiles int, deltaBytes int64, module string)
	OnFinalizing()
}

type dtCtxProgressReader struct {
	ctx    context.Context
	r      io.Reader
	module string
	hook   dtProgressHook
}

func (c *dtCtxProgressReader) Read(p []byte) (int, error) {
	if err := c.ctx.Err(); err != nil {
		return 0, errExportCanceled
	}
	n, err := c.r.Read(p)
	if n > 0 && c.hook != nil {
		c.hook.OnAdvance(0, int64(n), c.module)
	}
	return n, err
}

func (a *Server) scanExportPlan(
	ctx context.Context,
	req dataTransferExportReq,
	selectedItems map[string]bool,
	includeSecrets bool,
	hook dtProgressHook,
) ([]dtExportPlanEntry, map[string]dataTransferBatchMeta, error) {
	cfgDir := a.dtConfigDir()
	histDir := a.dtHistoryDir()
	entries := make([]dtExportPlanEntry, 0, 64)
	var totalBytes int64

	emitScan := func(mod string) {
		if hook != nil {
			hook.OnScan(len(entries), totalBytes, mod)
		}
	}

	addDiskFile := func(zipName, diskPath, module, itemID, group, batchID, aiSub string) error {
		if err := ctx.Err(); err != nil {
			return errExportCanceled
		}
		if diskPath == "" {
			return nil
		}
		clean, ok := isSafeZipEntryPath(zipName)
		if !ok {
			return nil
		}
		fi, err := os.Stat(diskPath)
		if err != nil || fi.IsDir() {
			return nil
		}
		entries = append(entries, dtExportPlanEntry{
			ZipPath:  clean,
			DiskPath: diskPath,
			Size:     fi.Size(),
			ModTime:  fi.ModTime(),
			Module:   module,
			ItemID:   itemID,
			Group:    group,
			BatchID:  batchID,
			AISub:    aiSub,
		})
		totalBytes += fi.Size()
		return nil
	}

	addDir := func(zipPrefix, diskDir, skipBase, module, itemID, group, batchID, aiSub string) error {
		if diskDir == "" {
			return nil
		}
		st, err := os.Stat(diskDir)
		if err != nil || !st.IsDir() {
			return nil
		}
		return filepath.WalkDir(diskDir, func(p string, d fs.DirEntry, werr error) error {
			if err := ctx.Err(); err != nil {
				return errExportCanceled
			}
			if werr != nil || d.IsDir() {
				return nil
			}
			if skipBase != "" && strings.EqualFold(filepath.Base(p), skipBase) {
				return nil
			}
			rel, rerr := filepath.Rel(diskDir, p)
			if rerr != nil {
				return nil
			}
			zname := path.Join(zipPrefix, filepath.ToSlash(rel))
			clean, ok := isSafeZipEntryPath(zname)
			if !ok {
				return nil
			}
			fi, ierr := d.Info()
			if ierr != nil || fi.IsDir() {
				return nil
			}
			entries = append(entries, dtExportPlanEntry{
				ZipPath:  clean,
				DiskPath: p,
				Size:     fi.Size(),
				ModTime:  fi.ModTime(),
				Module:   module,
				ItemID:   itemID,
				Group:    group,
				BatchID:  batchID,
				AISub:    aiSub,
			})
			totalBytes += fi.Size()
			if len(entries)&0x3f == 0 {
				emitScan(module)
			}
			return nil
		})
	}

	now := time.Now()
	for _, spec := range dataTransferItemSpecs {
		if err := ctx.Err(); err != nil {
			return nil, nil, errExportCanceled
		}
		if !selectedItems[spec.ID] {
			continue
		}
		if spec.Secret && !includeSecrets {
			continue
		}
		switch spec.ID {
		case "core.config":
			a.cfgMu.Lock()
			cfgSnap := a.cfg
			a.cfgMu.Unlock()
			cfgBytes, err := json.MarshalIndent(sanitizeConfigForExport(cfgSnap, includeSecrets), "", "  ")
			if err != nil {
				return nil, nil, err
			}
			entries = append(entries, dtExportPlanEntry{
				ZipPath:  spec.ZipPath,
				MemBytes: cfgBytes,
				Size:     int64(len(cfgBytes)),
				ModTime:  now,
				Module:   spec.Group,
				ItemID:   spec.ID,
				Group:    spec.Group,
			})
			totalBytes += int64(len(cfgBytes))

		case "scripts.files":
			if err := addDir("scripts", a.itemDiskPath(spec), scriptTplFileName, spec.Group, spec.ID, spec.Group, "", ""); err != nil {
				return nil, nil, err
			}

		case "ai.config":
			if a.aiStore != nil {
				if aiBytes, aerr := a.aiStore.ExportJSON(includeSecrets); aerr == nil {
					entries = append(entries, dtExportPlanEntry{
						ZipPath:  spec.ZipPath,
						MemBytes: aiBytes,
						Size:     int64(len(aiBytes)),
						ModTime:  now,
						Module:   spec.Group,
						ItemID:   spec.ID,
						Group:    spec.Group,
					})
					totalBytes += int64(len(aiBytes))
				}
			} else if err := addDiskFile(spec.ZipPath, a.itemDiskPath(spec), spec.Group, spec.ID, spec.Group, "", ""); err != nil {
				return nil, nil, err
			}

		case "ai.skills":
			if err := addDir("ai/skills", a.itemDiskPath(spec), "", spec.Group, spec.ID, spec.Group, "", ""); err != nil {
				return nil, nil, err
			}

		default:
			if err := addDiskFile(spec.ZipPath, a.itemDiskPath(spec), spec.Group, spec.ID, spec.Group, "", ""); err != nil {
				return nil, nil, err
			}
		}
		emitScan(spec.Group)
	}

	var metaByID map[string]dataTransferBatchMeta
	if req.IncludeCaptureHistory && histDir != "" && len(req.HistoryBatchIds) > 0 {
		allMetas, _ := a.collectLocalHistoryBatches()
		metaByID = make(map[string]dataTransferBatchMeta, len(allMetas))
		for _, m := range allMetas {
			metaByID[m.ID] = m
		}
		seen := map[string]bool{}
		for _, rawID := range req.HistoryBatchIds {
			if err := ctx.Err(); err != nil {
				return nil, nil, errExportCanceled
			}
			id := strings.TrimSpace(rawID)
			if !isSafeBatchID(id) || seen[id] {
				continue
			}
			seen[id] = true
			bdir := filepath.Join(histDir, "batches", id)
			if err := addDir(path.Join("history/batches", id), bdir, "", "captureHistory", "", "", id, ""); err != nil {
				return nil, nil, err
			}
			emitScan("captureHistory")
		}
	}

	if req.IncludeRestHistory && cfgDir != "" {
		p := filepath.Join(cfgDir, "rest", "history.json")
		if err := addDiskFile("history/rest_history.json", p, "restHistory", "", "", "", ""); err != nil {
			return nil, nil, err
		}
		emitScan("restHistory")
	}
	if req.IncludeGRPCHistory && cfgDir != "" {
		p := filepath.Join(cfgDir, "grpc_history.json")
		if err := addDiskFile("history/grpc_history.json", p, "grpcHistory", "", "", "", ""); err != nil {
			return nil, nil, err
		}
		emitScan("grpcHistory")
	}
	if req.IncludeAIHistory && cfgDir != "" {
		if err := addDir("history/ai_conversations", filepath.Join(cfgDir, aiConvDirName), "", "aiHistory", "", "", "", "conv"); err != nil {
			return nil, nil, err
		}
		if err := addDir("history/ai_history", filepath.Join(cfgDir, aiHistoryDirName), "", "aiHistory", "", "", "", "hist"); err != nil {
			return nil, nil, err
		}
		emitScan("aiHistory")
	}

	if hook != nil {
		hook.OnPlanReady(len(entries), totalBytes)
	}
	return entries, metaByID, nil
}

func prepareEntryInMemory(ctx context.Context, ent dtExportPlanEntry) dtPreparedEntry {
	if err := ctx.Err(); err != nil {
		return dtPreparedEntry{entry: ent, err: errExportCanceled}
	}
	var raw []byte
	modTime := ent.ModTime
	if ent.MemBytes != nil {
		raw = ent.MemBytes
	} else {
		data, err := os.ReadFile(ent.DiskPath)
		if err != nil {
			if os.IsNotExist(err) {
				return dtPreparedEntry{entry: ent, skipped: true}
			}
			return dtPreparedEntry{entry: ent, err: err}
		}
		raw = data
	}
	if err := ctx.Err(); err != nil {
		return dtPreparedEntry{entry: ent, err: errExportCanceled}
	}
	origSize := int64(len(raw))
	sum := crc32.ChecksumIEEE(raw)
	if shouldStoreUncompressed(ent.ZipPath, origSize, raw) {
		return dtPreparedEntry{
			entry:    ent,
			method:   zip.Store,
			crc:      sum,
			origSize: origSize,
			payload:  raw,
			modTime:  modTime,
		}
	}
	var comp bytes.Buffer
	comp.Grow(len(raw)/2 + 64)
	fw := dtFlatePool.Get().(*kflate.Writer)
	fw.Reset(&comp)
	_, werr := fw.Write(raw)
	cerr := fw.Close()
	fw.Reset(io.Discard)
	dtFlatePool.Put(fw)
	if werr != nil {
		return dtPreparedEntry{entry: ent, err: werr}
	}
	if cerr != nil {
		return dtPreparedEntry{entry: ent, err: cerr}
	}
	// 压缩后体积不降反增（如未识别魔数的加密/Brotli 响应体）时直接退回 Store 零压缩。
	if comp.Len() >= len(raw) {
		return dtPreparedEntry{
			entry:    ent,
			method:   zip.Store,
			crc:      sum,
			origSize: origSize,
			payload:  raw,
			modTime:  modTime,
		}
	}
	return dtPreparedEntry{
		entry:    ent,
		method:   zip.Deflate,
		crc:      sum,
		origSize: origSize,
		payload:  comp.Bytes(),
		modTime:  modTime,
	}
}

func writePreparedEntry(zw *zip.Writer, res dtPreparedEntry) error {
	hdr := &zip.FileHeader{
		Name:               res.entry.ZipPath,
		Method:             res.method,
		Modified:           res.modTime,
		CRC32:              res.crc,
		UncompressedSize64: uint64(res.origSize),
		CompressedSize64:   uint64(len(res.payload)),
	}
	w, err := zw.CreateRaw(hdr)
	if err != nil {
		return err
	}
	if len(res.payload) > 0 {
		if _, err := w.Write(res.payload); err != nil {
			return err
		}
	}
	return nil
}

func writeLargeEntryStream(
	ctx context.Context,
	zw *zip.Writer,
	ent dtExportPlanEntry,
	copyBuf []byte,
	hook dtProgressHook,
) (bool, int64, error) {
	if err := ctx.Err(); err != nil {
		return false, 0, errExportCanceled
	}
	f, err := os.Open(ent.DiskPath)
	if err != nil {
		if os.IsNotExist(err) {
			return false, 0, nil
		}
		return false, 0, err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil || fi.IsDir() {
		return false, 0, nil
	}
	var headBuf [16]byte
	hn, _ := io.ReadFull(f, headBuf[:])
	head := headBuf[:hn]
	method := zip.Deflate
	if shouldStoreUncompressed(ent.ZipPath, fi.Size(), head) {
		method = zip.Store
	}
	hdr := &zip.FileHeader{
		Name:     ent.ZipPath,
		Method:   method,
		Modified: fi.ModTime(),
	}
	w, err := zw.CreateHeader(hdr)
	if err != nil {
		return false, 0, err
	}
	var written int64
	if hn > 0 {
		if err := ctx.Err(); err != nil {
			return false, 0, errExportCanceled
		}
		n0, werr := w.Write(head)
		written += int64(n0)
		if hook != nil && n0 > 0 {
			hook.OnAdvance(0, int64(n0), ent.Module)
		}
		if werr != nil {
			return false, written, werr
		}
	}
	src := &dtCtxProgressReader{ctx: ctx, r: f, module: ent.Module, hook: hook}
	n1, cerr := io.CopyBuffer(w, src, copyBuf)
	written += n1
	if cerr != nil {
		return false, written, cerr
	}
	if hook != nil {
		hook.OnAdvance(1, 0, ent.Module)
	}
	return true, written, nil
}

// writeDataTransferZipCtx 采用两阶段扫描 + 有界多核并发智能压缩 + 大文件流式写入生成标准 ZIP，全程响应 ctx 取消。
func (a *Server) writeDataTransferZipCtx(
	ctx context.Context,
	out io.Writer,
	req dataTransferExportReq,
	selectedItems map[string]bool,
	includeSecrets bool,
	hook dtProgressHook,
) (dataTransferManifest, error) {
	manifest := dataTransferManifest{
		Format:         dataTransferFormat,
		Version:        dataTransferVersion,
		AppVersion:     currentAppVersion(),
		ExportedAt:     time.Now().Format(time.RFC3339),
		Platform:       runtime.GOOS,
		IncludeSecrets: includeSecrets,
		Excluded:       []string{"ca_certificates", "machine_identity", "local_paths", "runtime_cache"},
	}

	entries, metaByID, err := a.scanExportPlan(ctx, req, selectedItems, includeSecrets, hook)
	if err != nil {
		return manifest, err
	}

	zw := zip.NewWriter(out)
	zw.RegisterCompressor(zip.Deflate, dtNewPooledFlate)

	smallEntries := make([]dtExportPlanEntry, 0, len(entries))
	largeEntries := make([]dtExportPlanEntry, 0, 8)
	for _, e := range entries {
		if e.MemBytes == nil && e.Size > dtParallelMaxFileBytes {
			largeEntries = append(largeEntries, e)
		} else {
			smallEntries = append(smallEntries, e)
		}
	}

	writtenItems := map[string]bool{}
	batchFiles := map[string]int{}
	batchBytes := map[string]int64{}
	batchOrder := make([]string, 0, len(req.HistoryBatchIds))
	batchSeen := map[string]bool{}
	aiConvFiles := 0
	aiHistFiles := 0
	cfgDir := a.dtConfigDir()

	recordWritten := func(ent dtExportPlanEntry, writtenBytes int64) {
		switch ent.Module {
		case "coreConfig":
			writtenItems[ent.ItemID] = true
			manifest.Modules.CoreConfig = true
		case "rules":
			writtenItems[ent.ItemID] = true
			manifest.Counts.RulesFiles++
			manifest.Modules.Rules = true
		case "scripts":
			writtenItems[ent.ItemID] = true
			if ent.ItemID == "scripts.files" {
				manifest.Counts.ScriptFiles++
			}
			manifest.Modules.Scripts = true
		case "rest":
			writtenItems[ent.ItemID] = true
			manifest.Counts.RestFiles++
			manifest.Modules.Rest = true
		case "ai":
			writtenItems[ent.ItemID] = true
			if ent.ItemID == "ai.skills" {
				manifest.Counts.SkillFiles++
			}
			manifest.Modules.AI = true
		case "captureHistory":
			if !batchSeen[ent.BatchID] {
				batchSeen[ent.BatchID] = true
				batchOrder = append(batchOrder, ent.BatchID)
			}
			batchFiles[ent.BatchID]++
			batchBytes[ent.BatchID] += writtenBytes
		case "restHistory":
			manifest.Counts.RestHistory = countJSONArrayFile(ent.DiskPath)
			manifest.Modules.RestHistory = true
		case "grpcHistory":
			manifest.Counts.GRPCHistory = countJSONArrayFile(ent.DiskPath)
			manifest.Modules.GRPCHistory = true
		case "aiHistory":
			if ent.AISub == "conv" {
				aiConvFiles++
			} else {
				aiHistFiles++
			}
		}
	}

	// 1. 中小文件走有界并发池预读预压缩，主协程通过 CreateRaw 顺序写入 ZIP，避免锁竞争与 GC 抖动。
	if len(smallEntries) > 0 {
		workers := runtime.NumCPU()
		if workers < 2 {
			workers = 2
		}
		if workers > 8 {
			workers = 8
		}
		if workers > len(smallEntries) {
			workers = len(smallEntries)
		}

		workCtx, cancelWork := context.WithCancel(ctx)
		defer cancelWork()

		jobs := make(chan dtExportPlanEntry, workers*2)
		results := make(chan dtPreparedEntry, workers*2)
		var wg sync.WaitGroup
		for i := 0; i < workers; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for ent := range jobs {
					res := prepareEntryInMemory(workCtx, ent)
					select {
					case results <- res:
					case <-workCtx.Done():
						return
					}
				}
			}()
		}

		go func() {
			defer close(jobs)
			for _, ent := range smallEntries {
				select {
				case jobs <- ent:
				case <-workCtx.Done():
					return
				}
			}
		}()

		go func() {
			wg.Wait()
			close(results)
		}()

		var firstErr error
		for res := range results {
			if firstErr != nil {
				continue
			}
			if err := ctx.Err(); err != nil {
				firstErr = errExportCanceled
				cancelWork()
				continue
			}
			if res.err != nil {
				firstErr = res.err
				cancelWork()
				continue
			}
			if res.skipped {
				if hook != nil {
					hook.OnAdvance(1, res.entry.Size, res.entry.Module)
				}
				continue
			}
			if err := writePreparedEntry(zw, res); err != nil {
				firstErr = err
				cancelWork()
				continue
			}
			recordWritten(res.entry, res.origSize)
			if hook != nil {
				hook.OnAdvance(1, res.origSize, res.entry.Module)
			}
		}
		if firstErr != nil {
			return manifest, firstErr
		}
	}

	// 2. 大文件走分块流式写入（每 128 KiB 响应 ctx 取消并平滑推进字节进度）。
	if len(largeEntries) > 0 {
		copyBuf := make([]byte, dtStreamCopyBufSize)
		for _, ent := range largeEntries {
			ok, writtenBytes, lerr := writeLargeEntryStream(ctx, zw, ent, copyBuf, hook)
			if lerr != nil {
				return manifest, lerr
			}
			if ok {
				recordWritten(ent, writtenBytes)
			} else if hook != nil {
				hook.OnAdvance(1, ent.Size, ent.Module)
			}
		}
	}

	if err := ctx.Err(); err != nil {
		return manifest, errExportCanceled
	}

	// 3. 汇总清单并落盘 manifest.json
	if hook != nil {
		hook.OnFinalizing()
	}
	manifest.Items = orderedItemIDs(writtenItems)

	if len(batchOrder) > 0 {
		// 保持请求里的原始批次顺序，保证 manifest 确定性。
		orderedBatches := make([]string, 0, len(batchOrder))
		emitted := map[string]bool{}
		for _, rawID := range req.HistoryBatchIds {
			id := strings.TrimSpace(rawID)
			if batchFiles[id] > 0 && !emitted[id] {
				emitted[id] = true
				orderedBatches = append(orderedBatches, id)
			}
		}
		for _, id := range orderedBatches {
			totalBytes := batchBytes[id]
			if m, ok := metaByID[id]; ok {
				if m.SizeBytes == 0 {
					m.SizeBytes = totalBytes
				}
				manifest.HistoryBatches = append(manifest.HistoryBatches, m)
			} else {
				manifest.HistoryBatches = append(manifest.HistoryBatches, dataTransferBatchMeta{ID: id, SizeBytes: totalBytes})
			}
		}
		manifest.Counts.HistoryBatches = len(manifest.HistoryBatches)
		manifest.Modules.CaptureHistory = len(manifest.HistoryBatches) > 0
	}

	if aiConvFiles+aiHistFiles > 0 {
		cnt := 0
		if cfgDir != "" {
			cnt = countJSONArrayFile(filepath.Join(cfgDir, aiConvDirName, aiConvIndexFile))
		}
		if cnt == 0 {
			cnt = aiConvFiles + aiHistFiles
		}
		manifest.Counts.AIHistory = cnt
		manifest.Modules.AIHistory = true
	}

	manifestBytes, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return manifest, err
	}
	if err := writeZipBytes(zw, "manifest.json", manifestBytes); err != nil {
		return manifest, err
	}
	if err := zw.Close(); err != nil {
		return manifest, err
	}
	return manifest, nil
}

// ---- 异步导出任务管理（start / SSE progress / cancel） ----

type dtExportManager struct {
	mu     sync.Mutex
	seq    uint64
	active *dtExportTask
	tasks  map[string]*dtExportTask
}

type dtExportTask struct {
	id         string
	targetDir  string
	startedAt  time.Time
	packStart  time.Time
	ctx        context.Context
	cancelFn   context.CancelFunc
	doneCh     chan struct{}
	finishedAt time.Time

	mu             sync.Mutex
	snap           dtExportProgress
	lastEmit       time.Time
	subs           map[chan dtExportProgress]struct{}
	everSubscribed bool
	abandonTimer   *time.Timer

	doneFiles  atomic.Int64
	doneBytes  atomic.Int64
	totalFiles atomic.Int64
	totalBytes atomic.Int64
}

func (t *dtExportTask) isTerminal(status string) bool {
	return status == "done" || status == "canceled" || status == "error"
}

func (t *dtExportTask) snapshot() dtExportProgress {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.snap
}

func (t *dtExportTask) broadcastLocked(force bool) {
	now := time.Now()
	if !force && !t.lastEmit.IsZero() && now.Sub(t.lastEmit) < dtProgressThrottle {
		return
	}
	t.lastEmit = now
	s := t.snap
	for ch := range t.subs {
		// 非阻塞投递：若消费端较慢则丢弃旧帧再塞入最新快照，避免阻塞打包协程。
		select {
		case ch <- s:
		default:
			select {
			case <-ch:
			default:
			}
			select {
			case ch <- s:
			default:
			}
		}
	}
}

func (t *dtExportTask) OnScan(foundFiles int, foundBytes int64, module string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.isTerminal(t.snap.Status) {
		return
	}
	t.snap.Status = "scanning"
	t.snap.Module = module
	t.snap.TotalFiles = foundFiles
	t.snap.TotalBytes = foundBytes
	t.snap.Percent = -1
	t.snap.ElapsedMs = time.Since(t.startedAt).Milliseconds()
	t.broadcastLocked(false)
}

func (t *dtExportTask) OnPlanReady(totalFiles int, totalBytes int64) {
	t.totalFiles.Store(int64(totalFiles))
	t.totalBytes.Store(totalBytes)
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.isTerminal(t.snap.Status) {
		return
	}
	t.packStart = time.Now()
	t.snap.Status = "packing"
	t.snap.TotalFiles = totalFiles
	t.snap.TotalBytes = totalBytes
	t.snap.DoneFiles = 0
	t.snap.DoneBytes = 0
	t.snap.Percent = 0
	t.snap.BytesPerSec = 0
	t.snap.ElapsedMs = time.Since(t.startedAt).Milliseconds()
	t.broadcastLocked(true)
}

func (t *dtExportTask) OnAdvance(deltaFiles int, deltaBytes int64, module string) {
	df := t.doneFiles.Add(int64(deltaFiles))
	db := t.doneBytes.Add(deltaBytes)
	tf := t.totalFiles.Load()
	tb := t.totalBytes.Load()

	t.mu.Lock()
	defer t.mu.Unlock()
	if t.isTerminal(t.snap.Status) {
		return
	}
	t.snap.Status = "packing"
	if module != "" {
		t.snap.Module = module
	}
	t.snap.DoneFiles = int(df)
	t.snap.DoneBytes = db
	var pct float64
	if tb > 0 {
		pct = float64(db) * 100.0 / float64(tb)
	} else if tf > 0 {
		pct = float64(df) * 100.0 / float64(tf)
	}
	if pct > 99 {
		pct = 99
	}
	if pct < 0 {
		pct = 0
	}
	t.snap.Percent = pct
	if !t.packStart.IsZero() {
		sec := time.Since(t.packStart).Seconds()
		if sec >= 0.05 {
			t.snap.BytesPerSec = int64(float64(db) / sec)
		}
	}
	t.snap.ElapsedMs = time.Since(t.startedAt).Milliseconds()
	t.broadcastLocked(false)
}

func (t *dtExportTask) OnFinalizing() {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.isTerminal(t.snap.Status) {
		return
	}
	t.snap.Status = "finalizing"
	t.snap.Module = "manifest"
	t.snap.Percent = 99
	t.snap.ElapsedMs = time.Since(t.startedAt).Milliseconds()
	t.broadcastLocked(true)
}

func (t *dtExportTask) finish(status string, finalPath, dir, filename string, size int64, errMsg string) {
	t.mu.Lock()
	t.snap.Status = status
	t.snap.ElapsedMs = time.Since(t.startedAt).Milliseconds()
	if status == "done" {
		t.snap.Percent = 100
		t.snap.DoneFiles = t.snap.TotalFiles
		t.snap.DoneBytes = t.snap.TotalBytes
		t.snap.Path = finalPath
		t.snap.Dir = dir
		t.snap.Filename = filename
		t.snap.Size = size
		if !t.packStart.IsZero() {
			sec := time.Since(t.packStart).Seconds()
			if sec > 0.01 {
				t.snap.BytesPerSec = int64(float64(t.snap.TotalBytes) / sec)
			}
		}
	} else if errMsg != "" {
		t.snap.Error = errMsg
	}
	if t.abandonTimer != nil {
		t.abandonTimer.Stop()
		t.abandonTimer = nil
	}
	t.finishedAt = time.Now()
	t.broadcastLocked(true)
	t.mu.Unlock()
}

func (t *dtExportTask) subscribe() (chan dtExportProgress, dtExportProgress) {
	ch := make(chan dtExportProgress, 8)
	t.mu.Lock()
	defer t.mu.Unlock()
	t.everSubscribed = true
	if t.abandonTimer != nil {
		t.abandonTimer.Stop()
		t.abandonTimer = nil
	}
	t.subs[ch] = struct{}{}
	return ch, t.snap
}

func (t *dtExportTask) unsubscribe(ch chan dtExportProgress) {
	t.mu.Lock()
	defer t.mu.Unlock()
	delete(t.subs, ch)
	// 客户端异常断连（如直接关窗）且宽限期内无重连时自动取消，防止后台残留临时文件。
	if len(t.subs) == 0 && t.everSubscribed && !t.isTerminal(t.snap.Status) {
		if t.abandonTimer != nil {
			t.abandonTimer.Stop()
		}
		t.abandonTimer = time.AfterFunc(dtDisconnectGrace, func() {
			t.mu.Lock()
			stillEmpty := len(t.subs) == 0 && !t.isTerminal(t.snap.Status)
			t.mu.Unlock()
			if stillEmpty {
				t.cancelFn()
			}
		})
	}
}

func (m *dtExportManager) pruneLocked() {
	if len(m.tasks) == 0 {
		return
	}
	now := time.Now()
	for id, tk := range m.tasks {
		if tk == m.active {
			continue
		}
		tk.mu.Lock()
		fin := tk.finishedAt
		tk.mu.Unlock()
		if !fin.IsZero() && now.Sub(fin) > dtTaskRetainTTL {
			delete(m.tasks, id)
		}
	}
	for len(m.tasks) > dtTaskMaxRetained {
		var oldestID string
		var oldestAt time.Time
		for id, tk := range m.tasks {
			if tk == m.active {
				continue
			}
			if oldestID == "" || tk.startedAt.Before(oldestAt) {
				oldestID = id
				oldestAt = tk.startedAt
			}
		}
		if oldestID == "" {
			break
		}
		delete(m.tasks, oldestID)
	}
}

func (m *dtExportManager) get(id string) *dtExportTask {
	m.mu.Lock()
	defer m.mu.Unlock()
	if id == "" {
		return m.active
	}
	if m.tasks == nil {
		return nil
	}
	return m.tasks[id]
}

func validateExportTargetDir(raw string) (string, string, string) {
	targetDir := strings.TrimSpace(raw)
	if targetDir == "" {
		return "", "dir_required", "export target directory is required"
	}
	targetDir = filepath.Clean(targetDir)
	if !filepath.IsAbs(targetDir) {
		return "", "dir_invalid", "export target directory must be an absolute path"
	}
	st, err := os.Stat(targetDir)
	if err != nil || !st.IsDir() {
		return "", "dir_not_found", "export target directory does not exist or is inaccessible"
	}
	return targetDir, "", ""
}

func isValidExportDir(raw string) bool {
	_, code, _ := validateExportTargetDir(raw)
	return code == ""
}

func parseExportRequest(r *http.Request) (dataTransferExportReq, map[string]bool, bool, string) {
	var req dataTransferExportReq
	if r.Body != nil {
		if err := json.NewDecoder(io.LimitReader(r.Body, 4*1024*1024)).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
			return req, nil, false, "invalid json: " + err.Error()
		}
	}
	includeSecrets := true
	if req.IncludeSecrets != nil {
		includeSecrets = *req.IncludeSecrets
	}
	// nil 表示旧调用未指定 items：向后兼容默认全选全部子项；显式 [] 表示不导任何配置项（如仅导历史）。
	selectedItems := map[string]bool{}
	if req.Items == nil {
		for _, spec := range dataTransferItemSpecs {
			selectedItems[spec.ID] = true
		}
	} else {
		for _, raw := range *req.Items {
			id := strings.TrimSpace(raw)
			if _, ok := dataTransferSpecByID[id]; ok {
				selectedItems[id] = true
			}
		}
	}
	hasCapHist := req.IncludeCaptureHistory && len(req.HistoryBatchIds) > 0
	if len(selectedItems) == 0 && !hasCapHist && !req.IncludeRestHistory && !req.IncludeGRPCHistory && !req.IncludeAIHistory {
		return req, nil, includeSecrets, "select at least one config item or history record"
	}
	return req, selectedItems, includeSecrets, ""
}

func (a *Server) handleDataTransferExportStart(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	req, selectedItems, includeSecrets, errMsg := parseExportRequest(r)
	if errMsg != "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": errMsg})
		return
	}
	targetDir, dirCode, dirErr := validateExportTargetDir(req.TargetDir)
	if dirCode != "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": dirErr, "code": dirCode})
		return
	}

	a.dtExport.mu.Lock()
	if a.dtExport.active != nil {
		a.dtExport.mu.Unlock()
		writeJSON(w, http.StatusConflict, map[string]string{"error": "another export task is already running", "code": "export_busy"})
		return
	}
	a.dtExport.seq++
	taskID := fmt.Sprintf("exp-%d-%d", time.Now().UnixMilli(), a.dtExport.seq)
	ctx, cancel := context.WithCancel(context.Background())
	now := time.Now()
	task := &dtExportTask{
		id:        taskID,
		targetDir: targetDir,
		startedAt: now,
		ctx:       ctx,
		cancelFn:  cancel,
		doneCh:    make(chan struct{}),
		subs:      make(map[chan dtExportProgress]struct{}),
		snap: dtExportProgress{
			TaskID:  taskID,
			Status:  "scanning",
			Percent: -1,
			Dir:     targetDir,
		},
	}
	if a.dtExport.tasks == nil {
		a.dtExport.tasks = make(map[string]*dtExportTask)
	}
	a.dtExport.active = task
	a.dtExport.tasks[taskID] = task
	a.dtExport.pruneLocked()
	a.dtExport.mu.Unlock()

	go a.runExportTask(task, req, selectedItems, includeSecrets)

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":     true,
		"taskId": taskID,
	})
}

func (a *Server) runExportTask(task *dtExportTask, req dataTransferExportReq, selectedItems map[string]bool, includeSecrets bool) {
	defer func() {
		task.cancelFn()
		a.dtExport.mu.Lock()
		if a.dtExport.active == task {
			a.dtExport.active = nil
		}
		a.dtExport.pruneLocked()
		a.dtExport.mu.Unlock()
		close(task.doneCh)
	}()

	base := fmt.Sprintf("qing-config-%s", time.Now().Format("20060102-150405"))
	finalPath, filename, err := uniqueExportZipPath(task.targetDir, base)
	if err != nil {
		task.finish("error", "", task.targetDir, "", 0, err.Error())
		return
	}
	tmpFile, err := os.CreateTemp(task.targetDir, ".qing-export-*.tmp")
	if err != nil {
		task.finish("error", "", task.targetDir, "", 0, err.Error())
		return
	}
	tmpPath := tmpFile.Name()
	cleanupTmp := func() {
		_ = tmpFile.Close()
		_ = os.Remove(tmpPath)
	}

	bw := bufio.NewWriterSize(tmpFile, dtZipBufSize)
	if _, err := a.writeDataTransferZipCtx(task.ctx, bw, req, selectedItems, includeSecrets, task); err != nil {
		cleanupTmp()
		if errors.Is(err, errExportCanceled) || task.ctx.Err() != nil {
			task.finish("canceled", "", task.targetDir, "", 0, "")
			return
		}
		task.finish("error", "", task.targetDir, "", 0, err.Error())
		return
	}
	if task.ctx.Err() != nil {
		cleanupTmp()
		task.finish("canceled", "", task.targetDir, "", 0, "")
		return
	}
	if err := bw.Flush(); err != nil {
		cleanupTmp()
		task.finish("error", "", task.targetDir, "", 0, err.Error())
		return
	}
	if err := tmpFile.Close(); err != nil {
		_ = os.Remove(tmpPath)
		task.finish("error", "", task.targetDir, "", 0, err.Error())
		return
	}
	if task.ctx.Err() != nil {
		_ = os.Remove(tmpPath)
		task.finish("canceled", "", task.targetDir, "", 0, "")
		return
	}
	if err := os.Rename(tmpPath, finalPath); err != nil {
		_ = os.Remove(tmpPath)
		task.finish("error", "", task.targetDir, "", 0, err.Error())
		return
	}
	var size int64
	if fi, serr := os.Stat(finalPath); serr == nil {
		size = fi.Size()
	}
	task.finish("done", finalPath, task.targetDir, filename, size, "")
}

func (a *Server) handleDataTransferExportProgress(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	taskID := strings.TrimSpace(r.URL.Query().Get("id"))
	task := a.dtExport.get(taskID)
	if task == nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "export task not found or expired"})
		return
	}

	flusher, ok := w.(http.Flusher)
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")

	sendEvent := func(ev dtExportProgress) bool {
		b, err := json.Marshal(ev)
		if err != nil {
			return false
		}
		if _, err := fmt.Fprintf(w, "data: %s\n\n", b); err != nil {
			return false
		}
		if ok {
			flusher.Flush()
		}
		return true
	}

	ch, initial := task.subscribe()
	defer task.unsubscribe(ch)

	if !sendEvent(initial) || task.isTerminal(initial.Status) {
		return
	}

	for {
		select {
		case <-r.Context().Done():
			return
		case ev := <-ch:
			if !sendEvent(ev) || task.isTerminal(ev.Status) {
				return
			}
		case <-task.doneCh:
			finalSnap := task.snapshot()
			sendEvent(finalSnap)
			return
		}
	}
}

func (a *Server) handleDataTransferExportCancel(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		TaskID string `json:"taskId"`
	}
	if r.Body != nil {
		_ = json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&req)
	}
	task := a.dtExport.get(strings.TrimSpace(req.TaskID))
	if task == nil {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "canceled": false})
		return
	}
	task.cancelFn()
	// 等待后台任务关闭文件句柄并彻底删除 .tmp 临时文件后再返回，避免 Windows 锁文件残留。
	select {
	case <-task.doneCh:
	case <-time.After(5 * time.Second):
	}
	snap := task.snapshot()
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"canceled": snap.Status == "canceled",
		"status":   snap.Status,
	})
}
