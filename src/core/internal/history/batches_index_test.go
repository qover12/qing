package history

import (
	"os"
	"path/filepath"
	"qing/core/internal/proxy"
	"testing"
)

func makeIndexTestFlow(id string) FlowInput {
	return FlowInput{
		Flow: &proxy.Flow{
			ID:     id,
			Method: "GET",
			URL:    "https://example.com/" + id,
			Host:   "example.com",
			Path:   "/" + id,
			Scheme: "https",
		},
	}
}

func TestBatchesIndex_BuildAndReuse(t *testing.T) {
	dir := t.TempDir()
	st := New(dir)
	if _, _, err := st.Save(SaveInput{
		AppRunID: "b1", StartedAt: 1000, Reason: "停止抓包",
		Flows: []FlowInput{makeIndexTestFlow("f1")},
	}); err != nil {
		t.Fatalf("save b1: %v", err)
	}
	if _, _, err := st.Save(SaveInput{
		AppRunID: "b2", StartedAt: 2000, Reason: "停止抓包",
		Flows: []FlowInput{makeIndexTestFlow("f2"), makeIndexTestFlow("f3")},
	}); err != nil {
		t.Fatalf("save b2: %v", err)
	}
	// 首次 ListLite 前，batches_index.json 不应被部分写入
	if _, err := os.Stat(st.batchesIndexPath()); !os.IsNotExist(err) {
		t.Fatalf("expected index file not to exist before initial ListLite")
	}
	list, err := st.ListLite()
	if err != nil {
		t.Fatalf("ListLite: %v", err)
	}
	if len(list) != 2 || list[0].ID != "b2" || list[1].ID != "b1" {
		t.Fatalf("unexpected list: %+v", list)
	}
	if _, err := os.Stat(st.batchesIndexPath()); err != nil {
		t.Fatalf("expected batches_index.json after ListLite: %v", err)
	}
	// 新建 Store 实例应直接命中 batches_index.json
	st2 := New(dir)
	list2, err := st2.ListLite()
	if err != nil || len(list2) != 2 || list2[0].Count != 2 || list2[1].Count != 1 {
		t.Fatalf("st2 ListLite mismatch: %+v, err=%v", list2, err)
	}
}

func TestBatchesIndex_SyncMutationsAndFallback(t *testing.T) {
	dir := t.TempDir()
	st := New(dir)
	if _, _, err := st.Save(SaveInput{
		AppRunID: "b1", StartedAt: 1000, Reason: "停止抓包",
		Flows: []FlowInput{makeIndexTestFlow("f1")},
	}); err != nil {
		t.Fatalf("save b1: %v", err)
	}
	if _, err := st.ListLite(); err != nil {
		t.Fatalf("ListLite: %v", err)
	}
	// 增量 Save 新批次应写入总清单
	if _, _, err := st.Save(SaveInput{
		AppRunID: "b2", StartedAt: 3000, Reason: "退出应用",
		Flows: []FlowInput{makeIndexTestFlow("f2")},
	}); err != nil {
		t.Fatalf("save b2: %v", err)
	}
	if _, err := st.Rename("b1", "核心接口"); err != nil {
		t.Fatalf("rename b1: %v", err)
	}
	if _, err := st.Star("b1", true); err != nil {
		t.Fatalf("star b1: %v", err)
	}
	list, err := New(dir).ListLite()
	if err != nil || len(list) != 2 {
		t.Fatalf("ListLite after save/rename/star: %+v, err=%v", list, err)
	}
	if list[0].ID != "b2" || list[1].Name != "核心接口" || !list[1].Star {
		t.Fatalf("unexpected synced metadata: %+v", list)
	}
	// Clear(keepStar=true) 应只保留星标批次 b1
	if n, err := st.Clear(true); err != nil || n != 1 {
		t.Fatalf("Clear(true) = %d, %v", n, err)
	}
	list, err = New(dir).ListLite()
	if err != nil || len(list) != 1 || list[0].ID != "b1" {
		t.Fatalf("after Clear(true): %+v, err=%v", list, err)
	}
	// 索引文件损坏时应自动回退扫描并重建
	if err := os.WriteFile(filepath.Join(dir, "batches_index.json"), []byte("{corrupt"), 0o644); err != nil {
		t.Fatalf("corrupt index: %v", err)
	}
	list, err = New(dir).ListLite()
	if err != nil || len(list) != 1 || list[0].ID != "b1" {
		t.Fatalf("after corrupt fallback: %+v, err=%v", list, err)
	}
	// DeleteBatch 后应同步移除
	if err := st.DeleteBatch("b1"); err != nil {
		t.Fatalf("DeleteBatch: %v", err)
	}
	list, err = New(dir).ListLite()
	if err != nil || len(list) != 0 {
		t.Fatalf("after DeleteBatch: %+v, err=%v", list, err)
	}
}

func actualDirBytes(dir string) int64 {
	var total int64
	_ = filepath.Walk(dir, func(_ string, info os.FileInfo, err error) error {
		if err == nil && info != nil && info.Mode().IsRegular() {
			total += info.Size()
		}
		return nil
	})
	return total
}

func TestBatchSizeBytesLifecycle(t *testing.T) {
	dir := t.TempDir()
	st := New(dir)

	// 1. 首次保存（新批次）应立刻记录精确 SizeBytes
	b1, _, err := st.Save(SaveInput{
		AppRunID: "sz-b1", StartedAt: 1000, Reason: "停止抓包",
		Flows: []FlowInput{makeIndexTestFlow("f1"), makeIndexTestFlow("f2")},
	})
	if err != nil {
		t.Fatalf("save sz-b1: %v", err)
	}
	bdir := st.batchDir("sz-b1")
	disk1 := actualDirBytes(bdir)
	if b1.SizeBytes <= 0 {
		t.Fatalf("expected SizeBytes > 0 after first save, got %d", b1.SizeBytes)
	}
	b1Size := b1.SizeBytes
	if diff := b1Size - disk1; diff < -512 || diff > 512 {
		t.Fatalf("first save SizeBytes drift too large: got=%d disk=%d", b1Size, disk1)
	}

	// 建立 batches_index.json 后，重启实例 ListLite 应直接读出 SizeBytes
	list, err := st.ListLite()
	if err != nil || len(list) != 1 || list[0].SizeBytes != b1Size {
		t.Fatalf("ListLite SizeBytes mismatch: %+v want=%d err=%v", list, b1Size, err)
	}

	// 2. 自动保存增量追加（commitAutoDeltaLocked）应同步累加 SizeBytes
	b2, _, err := st.Save(SaveInput{
		AppRunID: "sz-b1", StartedAt: 1000, Reason: "自动保存",
		Flows: []FlowInput{makeIndexTestFlow("f3")},
	})
	if err != nil {
		t.Fatalf("auto save sz-b1: %v", err)
	}
	b2Size := b2.SizeBytes
	if b2Size <= b1Size {
		t.Fatalf("expected SizeBytes to increase after auto delta: before=%d after=%d", b1Size, b2Size)
	}

	// 3. DeleteFlow 应扣减 SizeBytes
	b3, err := st.DeleteFlow("sz-b1", "f3")
	if err != nil {
		t.Fatalf("DeleteFlow: %v", err)
	}
	if b3.SizeBytes >= b2Size || b3.SizeBytes <= 0 {
		t.Fatalf("expected SizeBytes to decrease after DeleteFlow: before=%d after=%d", b2Size, b3.SizeBytes)
	}

	// 4. Rename / Star 应保留 SizeBytes
	if _, err := st.Rename("sz-b1", "体积测试"); err != nil {
		t.Fatalf("Rename: %v", err)
	}
	if _, err := st.Star("sz-b1", true); err != nil {
		t.Fatalf("Star: %v", err)
	}
	list2, err := New(dir).ListLite()
	if err != nil || len(list2) != 1 || list2[0].SizeBytes <= 0 {
		t.Fatalf("expected positive SizeBytes preserved after Rename/Star: %+v err=%v", list2, err)
	}

	// 5. RecordBatchSize 不覆盖已有有效体积，仅补齐缺失批次
	st.RecordBatchSize("sz-b1", 123)
	list3, _ := New(dir).ListLite()
	if list3[0].SizeBytes == 123 {
		t.Fatalf("RecordBatchSize must not overwrite existing positive DirBytes")
	}

	// 6. 老批次（模拟无 meta.json、SizeBytes=0）：Stats() 扫描后应同步回填 meta.json 与 batches_index.json
	legacyDir := st.batchDir("legacy-0")
	if err := os.MkdirAll(legacyDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(legacyDir, "batch.json"), []byte(`{"id":"legacy-0","startedAt":500,"endedAt":600,"count":1,"flows":[]}`), 0o644); err != nil {
		t.Fatal(err)
	}
	st.ReloadIndex()
	beforeLegacy, _ := st.ListLite()
	var foundZero bool
	for _, b := range beforeLegacy {
		if b.ID == "legacy-0" && b.SizeBytes == 0 {
			foundZero = true
		}
	}
	if !foundZero {
		t.Fatalf("expected legacy-0 initially SizeBytes=0, got %+v", beforeLegacy)
	}
	_ = st.Stats()
	afterLegacy, _ := New(dir).ListLite()
	for _, b := range afterLegacy {
		if b.ID == "legacy-0" && b.SizeBytes <= 0 {
			t.Fatalf("expected Stats() to backfill legacy-0 SizeBytes in batches_index.json, got %+v", b)
		}
	}
}
