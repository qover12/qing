package uisrv

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestNormalizeAccentHex(t *testing.T) {
	cases := []struct {
		in   string
		want string
		ok   bool
	}{
		{"#38BDF8", "#38bdf8", true},
		{"38bdf8", "#38bdf8", true},
		{" #3Af ", "#33aaff", true},
		{"#fcb334", "#fcb334", true},
		{"", "", false},
		{"#12345", "", false},
		{"#12345g", "", false},
		{"blue", "", false},
	}
	for _, tc := range cases {
		got, ok := NormalizeAccentHex(tc.in)
		if got != tc.want || ok != tc.ok {
			t.Errorf("NormalizeAccentHex(%q) = (%q, %v), want (%q, %v)", tc.in, got, ok, tc.want, tc.ok)
		}
	}
}

func TestAccentDefaultsAndLegacyLock(t *testing.T) {
	// 1. 全新安装（无 config.json）：默认天空蓝 #38bdf8
	freshDir := t.TempDir()
	fresh := newConfigServerIn(t, freshDir)
	if got := fresh.EffectiveAccentOrDefault(); got != DefaultAccentHex {
		t.Fatalf("fresh accent = %q, want %q", got, DefaultAccentHex)
	}
	req := httptest.NewRequest(http.MethodGet, "/api/theme", nil)
	req.RemoteAddr = "127.0.0.1:1234"
	rec := httptest.NewRecorder()
	fresh.Handler().ServeHTTP(rec, req)
	var out map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if out["accent"] != DefaultAccentHex || out["accentExplicit"] != false || out["legacyConfig"] != false {
		t.Fatalf("fresh GET /api/theme = %v", out)
	}

	// 2. 老配置文件（存在 config.json 但无 accent 键）：严格锁定旧默认琥珀黄 #fcb334
	legacyDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(legacyDir, "config.json"), []byte(`{"theme":"light"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	legacy := newConfigServerIn(t, legacyDir)
	if got := legacy.EffectiveAccentOrDefault(); got != LegacyAccentHex {
		t.Fatalf("legacy accent = %q, want %q", got, LegacyAccentHex)
	}
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/api/theme", nil)
	req.RemoteAddr = "127.0.0.1:1234"
	legacy.Handler().ServeHTTP(rec, req)
	out = nil
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if out["accent"] != LegacyAccentHex || out["accentExplicit"] != false || out["legacyConfig"] != true {
		t.Fatalf("legacy GET /api/theme = %v", out)
	}

	// 3. 损坏的老配置/非法 accent 值：回退到旧默认琥珀黄 #fcb334
	badAccDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(badAccDir, "config.json"), []byte(`{"theme":"dark","accent":"not-a-color"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	badAcc := newConfigServerIn(t, badAccDir)
	if got := badAcc.EffectiveAccentOrDefault(); got != LegacyAccentHex {
		t.Fatalf("invalid accent in legacy config = %q, want %q", got, LegacyAccentHex)
	}

	// 4. 显式配置合法 accent（含短格式 #3af）
	expDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(expDir, "config.json"), []byte(`{"theme":"light","accent":"#3AF"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	exp := newConfigServerIn(t, expDir)
	if got := exp.EffectiveAccentOrDefault(); got != "#33aaff" {
		t.Fatalf("explicit accent = %q, want #33aaff", got)
	}
}

func TestThemePost_PartialUpdateAccent(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(`{"theme":"light","effectiveTheme":"light"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	srv := newConfigServerIn(t, dir)

	// 只更新 accent：绝不能冲掉原有的 light 主题
	req := httptest.NewRequest(http.MethodPost, "/api/theme", bytes.NewBufferString(`{"accent":"#057AFF"}`))
	req.RemoteAddr = "127.0.0.1:1234"
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("accent-only POST status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var out map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if out["theme"] != "light" || out["mode"] != "light" || out["accent"] != "#057aff" || out["accentExplicit"] != true {
		t.Fatalf("accent-only POST response = %v", out)
	}

	// 只更新 theme：绝不能冲掉刚写入的 accent
	req = httptest.NewRequest(http.MethodPost, "/api/theme", bytes.NewBufferString(`{"mode":"dark"}`))
	req.RemoteAddr = "127.0.0.1:1234"
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("theme-only POST status = %d, body = %s", rec.Code, rec.Body.String())
	}
	out = nil
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if out["theme"] != "dark" || out["mode"] != "dark" || out["accent"] != "#057aff" || out["accentExplicit"] != true {
		t.Fatalf("theme-only POST response = %v", out)
	}

	// 非法 accent：返回 400 且不污染现有状态
	req = httptest.NewRequest(http.MethodPost, "/api/theme", bytes.NewBufferString(`{"accent":"not-a-hex"}`))
	req.RemoteAddr = "127.0.0.1:1234"
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid accent POST status = %d, want 400", rec.Code)
	}
	if got := srv.EffectiveAccentOrDefault(); got != "#057aff" {
		t.Fatalf("accent mutated on invalid POST: %q", got)
	}

	// 重启后应完整回读 accent
	srv2 := newConfigServerIn(t, dir)
	if got := srv2.EffectiveAccentOrDefault(); got != "#057aff" {
		t.Fatalf("reloaded accent = %q, want #057aff", got)
	}
}

func TestInjectInitialAccent_SSR(t *testing.T) {
	dir := t.TempDir()
	srv := newConfigServerIn(t, dir)
	htmlBytes, err := srv.renderIndexHTMLForLocale("/", "dark", "zh-CN")
	if err != nil {
		t.Fatalf("render fresh: %v", err)
	}
	html := string(htmlBytes)
	if !strings.Contains(html, `<meta name="qing-ssr-accent" content="#38bdf8" data-explicit="0" data-legacy="0">`) {
		t.Errorf("fresh SSR html missing default sky accent meta")
	}
	if strings.Contains(html, `--boot-ac`) {
		t.Errorf("fresh SSR html should not bind boot spinner to accent")
	}
	for _, want := range []string{
		`--boot-spin-fg:#b3b3b5`,
		`--boot-spin-fg:#55575a`,
		`border-top-color:var(--fg2,var(--boot-spin-fg))`,
	} {
		if !strings.Contains(html, want) {
			t.Errorf("fresh SSR html missing %q", want)
		}
	}

	// 更新 accent 后缓存键必须失效并立即反映新色值，且转圈色保持随明暗切换
	req := httptest.NewRequest(http.MethodPost, "/api/theme", bytes.NewBufferString(`{"accent":"#fcb334"}`))
	req.RemoteAddr = "127.0.0.1:1234"
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST status=%d", rec.Code)
	}
	htmlBytes2, err := srv.renderIndexHTMLForLocale("/", "dark", "zh-CN")
	if err != nil {
		t.Fatalf("render updated: %v", err)
	}
	html2 := string(htmlBytes2)
	if !strings.Contains(html2, `<meta name="qing-ssr-accent" content="#fcb334" data-explicit="1" data-legacy="0">`) {
		t.Errorf("updated SSR html missing explicit amber accent meta")
	}
	if strings.Contains(html2, `--boot-ac`) {
		t.Errorf("updated SSR html should not inject --boot-ac")
	}
}

func TestAccentDerivedTokensNotPinnedToRootDefault(t *testing.T) {
	jsBytes, err := os.ReadFile(filepath.Join("web", "js", "child_shared.js"))
	if err != nil {
		t.Fatalf("read child_shared.js: %v", err)
	}
	js := string(jsBytes)
	for _, want := range []string{
		"document.documentElement.style",
		"document.body.style",
		"rootSt.setProperty(k, v)",
		"st.setProperty(k, v)",
	} {
		if !strings.Contains(js, want) {
			t.Errorf("child_shared.js applyAccent missing %q", want)
		}
	}

	cssBytes, err := os.ReadFile(filepath.Join("web", "css", "tokens.css"))
	if err != nil {
		t.Fatalf("read tokens.css: %v", err)
	}
	css := string(cssBytes)
	if !strings.Contains(css, "--hit-match:var(--hitbg);") {
		t.Errorf("tokens.css should bind --hit-match to var(--hitbg)")
	}
	for _, bad := range []string{
		"--hit-match:rgba(227,144,47",
		"--hit-match:rgba(245,158,11",
	} {
		if strings.Contains(css, bad) {
			t.Errorf("tokens.css still hardcodes amber hit-match: %q", bad)
		}
	}
}
