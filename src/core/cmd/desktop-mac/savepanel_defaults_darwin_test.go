//go:build darwin

package main

import "testing"

type fakeMacDefaultsStore struct {
	existing  map[string]bool
	written   map[string]bool
	syncCount int
}

func newFakeMacDefaultsStore(initial map[string]bool) *fakeMacDefaultsStore {
	ex := make(map[string]bool, len(initial))
	for k, v := range initial {
		ex[k] = v
	}
	return &fakeMacDefaultsStore{
		existing: ex,
		written:  make(map[string]bool),
	}
}

func (f *fakeMacDefaultsStore) Has(key string) bool {
	_, ok := f.existing[key]
	return ok
}

func (f *fakeMacDefaultsStore) SetBool(key string, value bool) {
	f.existing[key] = value
	f.written[key] = value
}

func (f *fakeMacDefaultsStore) Sync() {
	f.syncCount++
}

func TestSeedSavePanelExpandedDefaults(t *testing.T) {
	tests := []struct {
		name      string
		bundleID  string
		initial   map[string]bool
		nilStore  bool
		wantSeed  bool
		wantWrite map[string]bool
		wantSync  int
	}{
		{
			name:      "clean state seeds both keys",
			bundleID:  "com.qing.desktop",
			initial:   nil,
			wantSeed:  true,
			wantWrite: map[string]bool{savePanelExpandedKey1: true, savePanelExpandedKey2: true},
			wantSync:  1,
		},
		{
			name:      "key1 already false preserves preference",
			bundleID:  "com.qing.desktop",
			initial:   map[string]bool{savePanelExpandedKey1: false},
			wantSeed:  false,
			wantWrite: map[string]bool{},
			wantSync:  0,
		},
		{
			name:      "key2 already false preserves preference",
			bundleID:  "com.qing.desktop",
			initial:   map[string]bool{savePanelExpandedKey2: false},
			wantSeed:  false,
			wantWrite: map[string]bool{},
			wantSync:  0,
		},
		{
			name:      "key1 already true skips rewrite",
			bundleID:  "com.qing.desktop",
			initial:   map[string]bool{savePanelExpandedKey1: true},
			wantSeed:  false,
			wantWrite: map[string]bool{},
			wantSync:  0,
		},
		{
			name:      "key2 already true skips rewrite",
			bundleID:  "com.qing.desktop",
			initial:   map[string]bool{savePanelExpandedKey2: true},
			wantSeed:  false,
			wantWrite: map[string]bool{},
			wantSync:  0,
		},
		{
			name:      "empty bundleID skips bare binary",
			bundleID:  "",
			initial:   nil,
			wantSeed:  false,
			wantWrite: map[string]bool{},
			wantSync:  0,
		},
		{
			name:      "whitespace bundleID skips bare binary",
			bundleID:  "   \t\n",
			initial:   nil,
			wantSeed:  false,
			wantWrite: map[string]bool{},
			wantSync:  0,
		},
		{
			name:     "nil store returns false without panic",
			bundleID: "com.qing.desktop",
			nilStore: true,
			wantSeed: false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if tc.nilStore {
				if got := seedSavePanelExpandedDefaults(tc.bundleID, nil); got != tc.wantSeed {
					t.Fatalf("got %v, want %v", got, tc.wantSeed)
				}
				return
			}
			store := newFakeMacDefaultsStore(tc.initial)
			got := seedSavePanelExpandedDefaults(tc.bundleID, store)
			if got != tc.wantSeed {
				t.Fatalf("got seeded=%v, want %v", got, tc.wantSeed)
			}
			if store.syncCount != tc.wantSync {
				t.Fatalf("syncCount=%d, want %d", store.syncCount, tc.wantSync)
			}
			if len(store.written) != len(tc.wantWrite) {
				t.Fatalf("written=%v, want %v", store.written, tc.wantWrite)
			}
			for k, wv := range tc.wantWrite {
				if gv, ok := store.written[k]; !ok || gv != wv {
					t.Fatalf("written[%q]=(%v,%v), want (%v,true)", k, gv, ok, wv)
				}
			}
		})
	}
}
