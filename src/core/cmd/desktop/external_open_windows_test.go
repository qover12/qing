//go:build windows

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestParseExternalOpenArgs(t *testing.T) {
	got := parseExternalOpenArgs([]string{
		"--appmodel",
		"-v",
		"  ",
		"sample.har",
		"SAMPLE.HAR",
		"demo.saz",
	})
	if len(got) != 2 {
		t.Fatalf("expected 2 deduped paths, got %v", got)
	}
	if !filepath.IsAbs(got[0]) || !filepath.IsAbs(got[1]) {
		t.Fatalf("expected absolute paths, got %v", got)
	}
}

func TestExternalOpenPipe_RoundTripAndConcurrentForward(t *testing.T) {
	prev := activeMutexName
	activeMutexName = fmt.Sprintf("qing-test-extopen-pipe-%d-%d", os.Getpid(), time.Now().UnixNano())
	defer func() { activeMutexName = prev }()

	var (
		mu       sync.Mutex
		received []string
	)
	doneCh := make(chan struct{}, 8)
	stop := startExternalOpenPipeServer(func(paths []string) {
		mu.Lock()
		received = append(received, paths...)
		mu.Unlock()
		doneCh <- struct{}{}
	})
	defer stop()

	dir := t.TempDir()
	p1 := filepath.Join(dir, "one.saz")
	p2 := filepath.Join(dir, "two.chlsj")
	p3 := filepath.Join(dir, "three.har")

	var wg sync.WaitGroup
	for _, batch := range [][]string{{p1, p2}, {p3}} {
		b := batch
		wg.Add(1)
		go func() {
			defer wg.Done()
			if !forwardExternalOpenPaths(b) {
				t.Errorf("forwardExternalOpenPaths(%v) failed", b)
			}
		}()
	}
	wg.Wait()

	for i := 0; i < 2; i++ {
		select {
		case <-doneCh:
		case <-time.After(3 * time.Second):
			t.Fatalf("timed out waiting for pipe payload %d", i+1)
		}
	}

	mu.Lock()
	defer mu.Unlock()
	if len(received) != 3 {
		t.Fatalf("expected 3 received paths, got %v", received)
	}
}

func TestCurrentUserMediumSecurityAttributesAndFocusPing(t *testing.T) {
	sa := currentUserMediumSecurityAttributes()
	if sa == nil || sa.SecurityDescriptor == nil || sa.Length == 0 {
		t.Fatalf("expected valid SecurityAttributes, got %+v", sa)
	}

	prev := activeMutexName
	activeMutexName = fmt.Sprintf("qing-test-extopen-focus-%d-%d", os.Getpid(), time.Now().UnixNano())
	defer func() { activeMutexName = prev }()

	focusCh := make(chan int, 1)
	stop := startExternalOpenPipeServer(func(paths []string) {
		focusCh <- len(paths)
	})
	defer stop()

	if !requestPrimaryWindowFocus() {
		t.Fatalf("requestPrimaryWindowFocus failed")
	}
	select {
	case n := <-focusCh:
		if n != 0 {
			t.Fatalf("expected 0 paths on focus ping, got %d", n)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for focus ping")
	}
}

func TestCurrentUserMediumSecurityAttributes(t *testing.T) {
	sa := currentUserMediumSecurityAttributes()
	if sa == nil || sa.SecurityDescriptor == nil {
		t.Fatalf("expected non-nil SecurityAttributes for cross-IL Named Pipe/Mutex access")
	}
}
