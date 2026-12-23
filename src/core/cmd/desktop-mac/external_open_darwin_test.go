//go:build darwin

package main

import (
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestParseExternalOpenArgs_Darwin(t *testing.T) {
	got := parseExternalOpenArgs([]string{
		"-psn_0_123456",
		"--addr=:9000",
		"  ",
		"capture.saz",
		"capture.saz",
		"charles.chlsj",
	})
	if len(got) != 2 {
		t.Fatalf("expected 2 deduped paths, got %v", got)
	}
	if !filepath.IsAbs(got[0]) || !filepath.IsAbs(got[1]) {
		t.Fatalf("expected absolute paths, got %v", got)
	}
}

func TestExternalOpenSocket_RoundTrip(t *testing.T) {
	sockPath := filepath.Join(t.TempDir(), "open.sock")
	var (
		mu       sync.Mutex
		received []string
	)
	doneCh := make(chan struct{}, 2)
	stop := startExternalOpenSocketServer(sockPath, func(paths []string) {
		mu.Lock()
		received = append(received, paths...)
		mu.Unlock()
		doneCh <- struct{}{}
	})
	defer stop()

	p1 := filepath.Join(t.TempDir(), "a.har")
	p2 := filepath.Join(t.TempDir(), "b.chlsj")
	if !forwardExternalOpenPaths(sockPath, []string{p1, p2}) {
		t.Fatalf("forwardExternalOpenPaths failed")
	}
	select {
	case <-doneCh:
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for socket payload")
	}
	mu.Lock()
	defer mu.Unlock()
	if len(received) != 2 || received[0] != p1 || received[1] != p2 {
		t.Fatalf("unexpected received paths: %v", received)
	}
}
