//go:build windows

package main

import (
	"sync/atomic"
	"testing"
	"time"

	webview "github.com/webview/webview_go"
)

type stubChildPoolView struct {
	webview.WebView
}

func resetChildPoolStateForTest(t *testing.T) {
	t.Helper()
	childPoolMu.Lock()
	origIdle := childPoolIdle
	origURL := childPoolUIURL
	childPoolIdle = nil
	childPoolUIURL = ""
	childPoolMu.Unlock()

	origClosing := atomic.SwapInt32(&childPoolClosing, 0)

	childPoolRefillMu.Lock()
	origTmr := childPoolRefillTmr
	childPoolRefillTmr = nil
	childPoolRefillMu.Unlock()

	origMain := mainWebView
	mainWebView = nil

	t.Cleanup(func() {
		childPoolRefillMu.Lock()
		if childPoolRefillTmr != nil {
			childPoolRefillTmr.Stop()
		}
		childPoolRefillTmr = origTmr
		childPoolRefillMu.Unlock()

		childPoolMu.Lock()
		childPoolIdle = origIdle
		childPoolUIURL = origURL
		childPoolMu.Unlock()

		atomic.StoreInt32(&childPoolClosing, origClosing)
		mainWebView = origMain
	})
}

func TestChildPoolEnabledEnv(t *testing.T) {
	cases := []struct {
		name string
		val  string
		want bool
	}{
		{name: "default_empty", val: "", want: true},
		{name: "explicit_one", val: "1", want: true},
		{name: "explicit_true", val: "true", want: true},
		{name: "zero", val: "0", want: false},
		{name: "false_upper", val: "FALSE", want: false},
		{name: "off_spaces", val: "  off ", want: false},
		{name: "disabled", val: "disabled", want: false},
		{name: "no", val: "no", want: false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv(childShellPoolDisableEn, tc.val)
			if got := childPoolEnabled(); got != tc.want {
				t.Fatalf("childPoolEnabled(%q) = %v, want %v", tc.val, got, tc.want)
			}
		})
	}
}

func TestChildPoolStatusAndMemStats(t *testing.T) {
	resetChildPoolStateForTest(t)

	if ready, theme, prebound := childPoolStatus(); ready || theme != "" || prebound {
		t.Fatalf("empty childPoolStatus() = (%v, %q, %v), want (false, \"\", false)", ready, theme, prebound)
	}

	setChildPoolUIURL("http://127.0.0.1:9001")
	childPoolMu.Lock()
	gotURL := childPoolUIURL
	childPoolIdle = &pooledChildShell{
		view:     stubChildPoolView{},
		hwnd:     0x1234,
		theme:    "dark",
		prebound: true,
	}
	childPoolMu.Unlock()
	if gotURL != "http://127.0.0.1:9001" {
		t.Fatalf("childPoolUIURL = %q, want http://127.0.0.1:9001", gotURL)
	}

	ready, theme, prebound := childPoolStatus()
	if !ready || theme != "dark" || !prebound {
		t.Fatalf("populated childPoolStatus() = (%v, %q, %v), want (true, \"dark\", true)", ready, theme, prebound)
	}

	stats := desktopMemStats()
	if stats["childPoolReady"] != true || stats["childPoolTheme"] != "dark" || stats["childPoolPrebound"] != true {
		t.Fatalf("desktopMemStats pool fields mismatch: ready=%v theme=%v prebound=%v",
			stats["childPoolReady"], stats["childPoolTheme"], stats["childPoolPrebound"])
	}
}

func TestTakeChildPoolShellBranches(t *testing.T) {
	t.Run("disabled", func(t *testing.T) {
		resetChildPoolStateForTest(t)
		t.Setenv(childShellPoolDisableEn, "0")
		childPoolIdle = &pooledChildShell{view: stubChildPoolView{}, hwnd: 1, theme: "dark", prebound: true}
		hit, stale, miss := takeChildPoolShell("dark", func(uintptr) bool { return true })
		if hit != nil || stale != nil || miss != "disabled" {
			t.Fatalf("got (%v, %v, %q), want (nil, nil, disabled)", hit, stale, miss)
		}
		if ready, _, _ := childPoolStatus(); !ready {
			t.Fatal("disabled branch should not consume idle shell")
		}
	})

	t.Run("closing", func(t *testing.T) {
		resetChildPoolStateForTest(t)
		t.Setenv(childShellPoolDisableEn, "")
		atomic.StoreInt32(&childPoolClosing, 1)
		hit, stale, miss := takeChildPoolShell("dark", func(uintptr) bool { return true })
		if hit != nil || stale != nil || miss != "closing" {
			t.Fatalf("got (%v, %v, %q), want (nil, nil, closing)", hit, stale, miss)
		}
	})

	t.Run("empty", func(t *testing.T) {
		resetChildPoolStateForTest(t)
		t.Setenv(childShellPoolDisableEn, "")
		hit, stale, miss := takeChildPoolShell("dark", func(uintptr) bool { return true })
		if hit != nil || stale != nil || miss != "empty" {
			t.Fatalf("got (%v, %v, %q), want (nil, nil, empty)", hit, stale, miss)
		}
	})

	t.Run("hit_exact_theme", func(t *testing.T) {
		resetChildPoolStateForTest(t)
		t.Setenv(childShellPoolDisableEn, "")
		want := &pooledChildShell{view: stubChildPoolView{}, hwnd: 0x100, theme: "dark", prebound: true}
		childPoolIdle = want
		hit, stale, miss := takeChildPoolShell("dark", func(h uintptr) bool { return h == 0x100 })
		if hit != want || stale != nil || miss != "" {
			t.Fatalf("got (%v, %v, %q), want (shell, nil, \"\")", hit, stale, miss)
		}
		if ready, _, _ := childPoolStatus(); ready {
			t.Fatal("hit should consume idle shell")
		}
	})

	t.Run("hit_empty_theme", func(t *testing.T) {
		resetChildPoolStateForTest(t)
		t.Setenv(childShellPoolDisableEn, "")
		want := &pooledChildShell{view: stubChildPoolView{}, hwnd: 0x101, theme: "", prebound: false}
		childPoolIdle = want
		hit, stale, miss := takeChildPoolShell("light", func(uintptr) bool { return true })
		if hit != want || stale != nil || miss != "" {
			t.Fatalf("got (%v, %v, %q), want (shell, nil, \"\")", hit, stale, miss)
		}
	})

	t.Run("theme_mismatch", func(t *testing.T) {
		resetChildPoolStateForTest(t)
		t.Setenv(childShellPoolDisableEn, "")
		orig := &pooledChildShell{view: stubChildPoolView{}, hwnd: 0x102, theme: "dark", prebound: true}
		childPoolIdle = orig
		hit, stale, miss := takeChildPoolShell("light", func(uintptr) bool { return true })
		if hit != nil || stale != orig || miss != "theme_mismatch" {
			t.Fatalf("got (%v, %v, %q), want (nil, orig, theme_mismatch)", hit, stale, miss)
		}
		if ready, _, _ := childPoolStatus(); ready {
			t.Fatal("theme_mismatch should remove stale shell from pool")
		}
	})

	t.Run("dead_hwnd", func(t *testing.T) {
		resetChildPoolStateForTest(t)
		t.Setenv(childShellPoolDisableEn, "")
		orig := &pooledChildShell{view: stubChildPoolView{}, hwnd: 0x103, theme: "dark", prebound: true}
		childPoolIdle = orig
		hit, stale, miss := takeChildPoolShell("dark", func(uintptr) bool { return false })
		if hit != nil || stale != orig || miss != "dead" {
			t.Fatalf("got (%v, %v, %q), want (nil, orig, dead)", hit, stale, miss)
		}
		if ready, _, _ := childPoolStatus(); ready {
			t.Fatal("dead shell should be removed from pool")
		}
	})
}

func TestInvalidateChildPoolThemeGuards(t *testing.T) {
	resetChildPoolStateForTest(t)

	// mainWebView 为 nil 时应安全早退，不误清空空壳。
	childPoolIdle = &pooledChildShell{view: stubChildPoolView{}, hwnd: 0x200, theme: "dark", prebound: true}
	invalidateChildPoolTheme("light")
	if ready, theme, _ := childPoolStatus(); !ready || theme != "dark" {
		t.Fatalf("expected shell preserved when mainWebView is nil, got (%v, %q)", ready, theme)
	}

	// 同主题切换应保留现有空壳，不触发重建。
	mainWebView = stubChildPoolView{}
	invalidateChildPoolTheme("dark")
	if ready, theme, _ := childPoolStatus(); !ready || theme != "dark" {
		t.Fatalf("expected matching-theme shell preserved, got (%v, %q)", ready, theme)
	}
}

func TestCloseChildShellPoolNowStopsTimerAndClearsIdle(t *testing.T) {
	resetChildPoolStateForTest(t)

	fired := make(chan struct{}, 1)
	childPoolRefillMu.Lock()
	childPoolRefillTmr = time.AfterFunc(10*time.Second, func() { fired <- struct{}{} })
	childPoolRefillMu.Unlock()

	// 使用零句柄空壳验证关闭路径可安全清空引用而不触发外部窗口句柄销毁。
	childPoolIdle = &pooledChildShell{view: nil, hwnd: 0, theme: "dark", prebound: true}

	closeChildShellPoolNow()

	if atomic.LoadInt32(&childPoolClosing) != 1 {
		t.Fatal("closeChildShellPoolNow should mark childPoolClosing=1")
	}
	if ready, _, _ := childPoolStatus(); ready {
		t.Fatal("closeChildShellPoolNow should clear childPoolIdle")
	}
	childPoolRefillMu.Lock()
	tmr := childPoolRefillTmr
	childPoolRefillMu.Unlock()
	if tmr != nil {
		t.Fatal("closeChildShellPoolNow should clear refill timer")
	}
	select {
	case <-fired:
		t.Fatal("stopped refill timer should not fire")
	default:
	}
}

func TestChildReadyCallbackOnceAndClear(t *testing.T) {
	const hwnd uintptr = 0x5678
	clearChildReadyCallback(hwnd)
	t.Cleanup(func() { clearChildReadyCallback(hwnd) })

	called := 0
	registerChildReadyCallback(hwnd, func() { called++ })
	triggerChildReadyCallback(hwnd)
	triggerChildReadyCallback(hwnd)
	if called != 1 {
		t.Fatalf("triggerChildReadyCallback called %d times, want 1", called)
	}

	registerChildReadyCallback(hwnd, func() { called++ })
	clearChildReadyCallback(hwnd)
	triggerChildReadyCallback(hwnd)
	if called != 1 {
		t.Fatalf("cleared callback should not run, called=%d", called)
	}
}

func TestChildShowTimingRecordAndTake(t *testing.T) {
	const hwnd uintptr = 0x6789
	clearChildShowTiming(hwnd)
	t.Cleanup(func() { clearChildShowTiming(hwnd) })

	recordChildShowTiming(hwnd, 12, 3, 1)
	got := takeChildShowTiming(hwnd)
	if !got.valid || got.showWinMS != 12 || got.focusMS != 3 || got.ovMS != 1 {
		t.Fatalf("takeChildShowTiming() = %+v, want {12 3 1 true}", got)
	}
	if again := takeChildShowTiming(hwnd); again.valid {
		t.Fatalf("second takeChildShowTiming() should be empty, got %+v", again)
	}
}

func TestChildSuspendedTracking(t *testing.T) {
	const hwnd uintptr = 0x789a
	clearChildSuspended(hwnd)
	t.Cleanup(func() { clearChildSuspended(hwnd) })

	if takeChildSuspended(hwnd) {
		t.Fatal("unmarked hwnd should not report suspended")
	}
	markChildSuspended(hwnd)
	if !takeChildSuspended(hwnd) {
		t.Fatal("marked hwnd should report suspended once")
	}
	if takeChildSuspended(hwnd) {
		t.Fatal("second takeChildSuspended should return false")
	}
}

func TestDesktopMemStatsIncludesBreakpointPrewarmFields(t *testing.T) {
	stats := desktopMemStats()
	if _, ok := stats["bpReqPrewarmed"]; !ok {
		t.Fatal("desktopMemStats missing bpReqPrewarmed")
	}
	if _, ok := stats["bpRespPrewarmed"]; !ok {
		t.Fatal("desktopMemStats missing bpRespPrewarmed")
	}
}
