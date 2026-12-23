package main

import (
	"os"
	"path/filepath"
	"testing"

	"qing/core/internal/i18n"
)

func TestInitialEffectiveLocale(t *testing.T) {
	cfgDir := t.TempDir()
	t.Setenv("QING_CONFIG_DIR", cfgDir)
	t.Setenv("QING_LOCALE", "en")

	// 1. 无配置文件时回退系统语言
	if got := initialEffectiveLocale(""); got != "en" {
		t.Fatalf("missing config = %q, want en", got)
	}

	// 2. 显式设置中文时优先读盘，不被系统语言覆盖
	cfgPath := filepath.Join(cfgDir, "config.json")
	if err := os.WriteFile(cfgPath, []byte(`{"locale":"zh-CN"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := initialEffectiveLocale(""); got != "zh-CN" {
		t.Fatalf("explicit zh-CN = %q, want zh-CN", got)
	}

	// 3. system 模式按系统语言解析
	if err := os.WriteFile(cfgPath, []byte(`{"locale":"system"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("QING_LOCALE", "ja")
	if got := initialEffectiveLocale(""); got != "ja" {
		t.Fatalf("system mode = %q, want ja", got)
	}

	// 4. 损坏 JSON 安全回退系统语言
	if err := os.WriteFile(cfgPath, []byte(`{broken`), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := initialEffectiveLocale(""); got != "ja" {
		t.Fatalf("corrupt json = %q, want ja", got)
	}

	// 5. uiServerRef 未就绪时 shellLocale 使用进程预读的 ActiveLocale
	prevSrv := uiServerRef
	prevLoc := i18n.ActiveLocale()
	uiServerRef = nil
	t.Cleanup(func() {
		uiServerRef = prevSrv
		i18n.SetActiveLocale(prevLoc)
	})
	i18n.SetActiveLocale("zh-CN")
	if got := shellLocale(); got != "zh-CN" {
		t.Fatalf("shellLocale before server ready = %q, want zh-CN", got)
	}
}
