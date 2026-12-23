package uisrv

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func TestUIBundleAllRoutes(t *testing.T) {
	t.Setenv(uiDiskEnv, "0")
	t.Setenv(uiBundleEnv, "1")
	t.Setenv(childLibsEnv, "1")

	srv := &Server{
		ui:      newUIAssetsAt(""),
		bundler: newUIBundler(),
	}
	srv.ui.diskOn = false

	cssRe := regexp.MustCompile(`<link\s+rel="stylesheet"\s+href="([^"]+)"`)
	jsRe := regexp.MustCompile(`<script\s+src="([^"]+)"`)

	rawIndex, err := uiFS.ReadFile("index.html")
	if err != nil {
		t.Fatalf("read index.html: %v", err)
	}
	// 主窗口：CSS -> 1 Bundle，核心同步 JS -> <= 4 个，已裁剪仅子窗 DOM 并生成延迟重型 Bundle
	mainHTML, err := srv.renderIndexHTML("/", "dark")
	if err != nil {
		t.Fatalf("renderIndexHTML(/): %v", err)
	}
	if len(mainHTML) >= len(rawIndex) {
		t.Fatalf("主窗 DOM 裁剪未生效：main=%d >= raw=%d", len(mainHTML), len(rawIndex))
	}
	mainStr := string(mainHTML)
	mainCSS := cssRe.FindAllStringSubmatch(mainStr, -1)
	if len(mainCSS) != 1 {
		t.Fatalf("主窗 CSS 标签数=%d，期望合并为 1 个 Bundle", len(mainCSS))
	}
	if !strings.HasPrefix(mainCSS[0][1], "/__bundle/css/") {
		t.Fatalf("主窗 CSS 未走内存 Bundle: %s", mainCSS[0][1])
	}
	mainJS := jsRe.FindAllStringSubmatch(mainStr, -1)
	if len(mainJS) > 5 {
		t.Fatalf("主窗 JS 标签数=%d，期望 <= 5 个 Bundle", len(mainJS))
	}
	for _, mustDOM := range []string{`id="bodyRow"`, `id="bootMask"`, `id="toast"`, `id="cfmDlg"`} {
		if !strings.Contains(mainStr, mustDOM) {
			t.Fatalf("主窗缺少必备 DOM %s", mustDOM)
		}
	}
	for _, trimmedDOM := range []string{`id="hostsPage"`, `id="setDrawer"`, `id="aiPage"`, `id="gwPage"`, `id="bpPage"`} {
		if strings.Contains(mainStr, trimmedDOM) {
			t.Fatalf("主窗不应再下发仅子窗专属的 %s 容器", trimmedDOM)
		}
	}
	if !strings.Contains(mainStr, `rel="preload" as="script" href="/__bundle/js/`) || !strings.Contains(mainStr, `__qingLoadDeferred`) {
		t.Fatalf("主窗缺少延迟重型脚本的 preload 与按需加载器")
	}
	// 主窗证书二维码依赖 qrcode-generator：trimMainWindowUnused 不得剥离 /qrcode.min.js，且其产物必须进入主窗 JS Bundle
	if !strings.Contains(string(trimMainWindowUnused(rawIndex)), string(childLibTagQR)) {
		t.Fatalf("trimMainWindowUnused 误裁了 /qrcode.min.js，将导致主窗证书二维码弹窗报错")
	}
	foundQRInMainBundle := false
	for _, jm := range mainJS {
		if !strings.HasPrefix(jm[1], "/__bundle/js/") {
			continue
		}
		r2 := httptest.NewRecorder()
		srv.handleUIBundle(r2, httptest.NewRequest(http.MethodGet, jm[1], nil))
		if r2.Code == http.StatusOK && strings.Contains(r2.Body.String(), "qrcode.min.js") {
			foundQRInMainBundle = true
			break
		}
	}
	if !foundQRInMainBundle {
		t.Fatalf("主窗合并后的 JS Bundle 未包含 qrcode.min.js")
	}

	// 验证 Bundle 端点返回 200 + immutable
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, mainCSS[0][1], nil)
	srv.handleUIBundle(rec, req)
	if rec.Code != http.StatusOK || rec.Body.Len() == 0 {
		t.Fatalf("GET %s code=%d len=%d", mainCSS[0][1], rec.Code, rec.Body.Len())
	}
	if !strings.Contains(rec.Header().Get("Cache-Control"), "immutable") {
		t.Fatalf("Bundle Cache-Control=%q 缺少 immutable", rec.Header().Get("Cache-Control"))
	}

	// 验证全部 29 个子路由：
	// 1. CSS 合并为 1 个，JS 合并为 <= 4 个；
	// 2. 公共容器（childTitleBar / bootMask / toast / cfmDlg）全部保留；
	// 3. 路由专属容器保留，且总 HTML 显著小于主窗。
	routeMustDOM := map[string]string{
		"/settings":       `id="setDrawer"`,
		"/detail":         `id="bodyRow"`,
		"/ai":             `id="aiPage"`,
		"/terminal":       `id="termPage"`,
		"/codec":          `id="codecPage"`,
		"/devtools":       `id="dtPage"`,
		"/ipquery":        `id="ipqPage"`,
		"/curlopt":        `id="coPage"`,
		"/reverseproxy":   `id="rpPage"`,
		"/shortcuts":      `id="scPage"`,
		"/mcpwin":         `id="mcpPage"`,
		"/throttlewin":    `id="throttlePage"`,
		"/hostswin":       `id="hostsPage"`,
		"/gateway":        `id="gwPage"`,
		"/ssl":            `id="sslPage"`,
		"/ssl-autobypass": `id="sslAbPage"`,
		"/qr":             `id="qwPage"`,
		"/breakpoint":     `id="bpPage"`,
		"/bpexec":         `id="bpexecPage"`,
		"/bpresp":         `id="bpexecPage"`,
		"/mirror":         `id="itcPage"`,
		"/script":         `id="itcPage"`,
		"/diff":           `id="diffPage"`,
	}

	for route := range childLibNeedsByRoute {
		html, err := srv.renderIndexHTML(route, "dark")
		if err != nil {
			t.Fatalf("renderIndexHTML(%s): %v", route, err)
		}
		s := string(html)
		cMatches := cssRe.FindAllStringSubmatch(s, -1)
		if len(cMatches) != 1 {
			t.Fatalf("路由 %s CSS 标签数=%d，期望 1", route, len(cMatches))
		}
		jMatches := jsRe.FindAllStringSubmatch(s, -1)
		if len(jMatches) == 0 || len(jMatches) > 5 {
			t.Fatalf("路由 %s JS 标签数=%d，期望 1..5", route, len(jMatches))
		}
		for _, common := range []string{`id="childTitleBar"`, `id="bootMask"`, `id="toast"`, `id="cfmDlg"`} {
			if !strings.Contains(s, common) {
				t.Fatalf("路由 %s 误裁了公共 DOM %s", route, common)
			}
		}
		if must, ok := routeMustDOM[route]; ok && !strings.Contains(s, must) {
			t.Fatalf("路由 %s 缺少自身主容器 %s", route, must)
		}
		if len(html) >= len(rawIndex) {
			t.Fatalf("路由 %s DOM 裁剪未生效：len=%d >= raw=%d", route, len(html), len(rawIndex))
		}
		// 抽查所有生成的 JS Bundle 均可在端点读取到非空内容
		for _, jm := range jMatches {
			if !strings.HasPrefix(jm[1], "/__bundle/js/") {
				continue
			}
			r2 := httptest.NewRecorder()
			srv.handleUIBundle(r2, httptest.NewRequest(http.MethodGet, jm[1], nil))
			if r2.Code != http.StatusOK || r2.Body.Len() == 0 {
				t.Fatalf("路由 %s JS Bundle %s 读取失败 code=%d", route, jm[1], r2.Code)
			}
		}
	}
}

func TestUIBundleDisableAndHotReload(t *testing.T) {
	dir := t.TempDir()
	// 写一份最小外置 CSS 用于验证热重载使 Bundle 哈希自动更新
	if err := os.MkdirAll(filepath.Join(dir, "web", "css"), 0o755); err != nil {
		t.Fatal(err)
	}
	tokPath := filepath.Join(dir, "web", "css", "tokens.css")
	if err := os.WriteFile(tokPath, []byte(":root{--x:1}"), 0o644); err != nil {
		t.Fatal(err)
	}

	t.Setenv(uiDiskEnv, "1")
	t.Setenv(uiBundleEnv, "1")
	srv := &Server{
		ui:      newUIAssetsAt(dir), // statTTL=0，立刻感知磁盘修改
		bundler: newUIBundler(),
	}
	cssRe := regexp.MustCompile(`href="(/__bundle/css/[^"]+)"`)

	h1, err := srv.renderIndexHTML("/settings", "dark")
	if err != nil {
		t.Fatal(err)
	}
	m1 := cssRe.FindSubmatch(h1)
	if len(m1) != 2 {
		t.Fatalf("首次渲染未生成 CSS Bundle")
	}

	// 修改磁盘文件 -> Bundle URL 哈希必须变化
	if err := os.WriteFile(tokPath, []byte(":root{--x:2;/* changed */}"), 0o644); err != nil {
		t.Fatal(err)
	}
	h2, err := srv.renderIndexHTML("/settings", "dark")
	if err != nil {
		t.Fatal(err)
	}
	m2 := cssRe.FindSubmatch(h2)
	if len(m2) != 2 {
		t.Fatalf("热更新后未生成 CSS Bundle")
	}
	if string(m1[1]) == string(m2[1]) {
		t.Fatalf("磁盘修改后 CSS Bundle URL 未更新: %s", m1[1])
	}

	// 关闭开关 QING_UI_BUNDLE=0 -> 回退零散资源
	t.Setenv(uiBundleEnv, "0")
	hOff, err := srv.renderIndexHTML("/settings", "dark")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(hOff), "/__bundle/") {
		t.Fatalf("QING_UI_BUNDLE=0 时不应包含 /__bundle/ 引用")
	}
}

// TestUIBundleMainWindowNoStrippedSymbolLeak 防止主窗裁剪（trimMainWindowUnused）误删
// 主窗保留脚本仍直接调用的函数（如曾导致证书二维码、网速切档、设置跳转失效的跨文件依赖）。
func TestUIBundleMainWindowNoStrippedSymbolLeak(t *testing.T) {
	rawIndex, err := uiFS.ReadFile("index.html")
	if err != nil {
		t.Fatalf("read index.html: %v", err)
	}
	trimmedMain := trimMainWindowUnused(rawIndex)

	scriptSrcRe := regexp.MustCompile(`<script\s+src="/([^"?]+\.js)">`)
	extractScripts := func(doc []byte) []string {
		matches := scriptSrcRe.FindAllSubmatch(doc, -1)
		out := make([]string, 0, len(matches))
		for _, m := range matches {
			out = append(out, string(m[1]))
		}
		return out
	}

	allScripts := extractScripts(rawIndex)
	keptSet := make(map[string]bool)
	for _, s := range extractScripts(trimmedMain) {
		keptSet[s] = true
	}

	var strippedScripts, keptScripts []string
	for _, s := range allScripts {
		if keptSet[s] {
			keptScripts = append(keptScripts, s)
		} else {
			strippedScripts = append(strippedScripts, s)
		}
	}

	fnDefRe := regexp.MustCompile(`(?m)^(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(`)
	winAssignRe := regexp.MustCompile(`window\.([A-Za-z_$][A-Za-z0-9_$]*)\s*=`)
	callRe := regexp.MustCompile(`\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\(`)
	vendorFiles := map[string]bool{
		"editor.bundle.js": true,
		"hljs.bundle.js":   true,
		"qrcode.min.js":    true,
	}

	readExports := func(rel string) map[string]bool {
		out := make(map[string]bool)
		if rel == "qrcode.min.js" {
			out["qrcode"] = true
			return out
		}
		if vendorFiles[rel] {
			return out
		}
		b, err := uiFS.ReadFile(rel)
		if err != nil {
			return out
		}
		for _, m := range fnDefRe.FindAllSubmatch(b, -1) {
			out[string(m[1])] = true
		}
		for _, m := range winAssignRe.FindAllSubmatch(b, -1) {
			out[string(m[1])] = true
		}
		return out
	}

	keptDefs := make(map[string]bool)
	for _, s := range keptScripts {
		for sym := range readExports(s) {
			keptDefs[sym] = true
		}
	}

	strippedOnly := make(map[string]string) // symbol -> stripped script path
	for _, s := range strippedScripts {
		for sym := range readExports(s) {
			if len(sym) <= 3 || keptDefs[sym] || sym == "matchMedia" {
				continue
			}
			strippedOnly[sym] = s
		}
	}

	// 明确位于独立子窗门控分支内（如 SETTINGS_WIN / THROTTLE_WIN_PAGE / DYN_ASSIST_WIN / 浮层回调）的合法引用。
	childOnlyAllow := map[string]bool{
		"aiModelClosed":           true,
		"aiModelPopOpen":          true,
		"__dwCloseSwitchPop":      true,
		"__dwCloseNoisePop":       true,
		"initDynamicAssistWindow": true,
		"initModifyAssistWindow":  true,
		"thRender":                true,
		"setNavSwitch":            true,
	}

	for _, ms := range keptScripts {
		if vendorFiles[ms] {
			continue
		}
		b, err := uiFS.ReadFile(ms)
		if err != nil {
			continue
		}
		lines := strings.Split(string(b), "\n")
		for idx, ln := range lines {
			code := ln
			if ci := strings.Index(code, "//"); ci >= 0 {
				code = code[:ci]
			}
			if strings.TrimSpace(code) == "" {
				continue
			}
			for _, m := range callRe.FindAllStringSubmatch(code, -1) {
				sym := m[1]
				owner, bad := strippedOnly[sym]
				if !bad || childOnlyAllow[sym] {
					continue
				}
				if strings.Contains(code, "typeof "+sym) ||
					strings.Contains(code, "typeof window."+sym) ||
					strings.Contains(code, "window."+sym+" &&") {
					continue
				}
				t.Errorf("主窗保留脚本 %s:%d 直接调用了被 trimMainWindowUnused 剥离的 %s 中的独占函数 %s()", ms, idx+1, owner, sym)
			}
		}
	}
}
