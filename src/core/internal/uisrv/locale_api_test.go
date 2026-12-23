package uisrv

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func TestHandleLocaleGetPostAndValidation(t *testing.T) {
	srv := &Server{
		mux:        http.NewServeMux(),
		configPath: filepath.Join(t.TempDir(), "config.json"),
	}
	srv.ui = newUIAssets()

	// 默认 GET
	req := httptest.NewRequest(http.MethodGet, "/api/locale", nil)
	rec := httptest.NewRecorder()
	srv.handleLocale(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/locale status = %d", rec.Code)
	}
	var got struct {
		OK        bool     `json:"ok"`
		Mode      string   `json:"mode"`
		Locale    string   `json:"locale"`
		Supported []string `json:"supported"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode GET: %v", err)
	}
	if !got.OK || got.Mode != "system" || len(got.Supported) != 5 {
		t.Fatalf("unexpected GET response: %+v", got)
	}

	// POST 切换为 en 并验证回调与 SSE 广播
	var notified string
	srv.SetOnLocaleChange(func(eff string) { notified = eff })
	subCh := srv.subscribeConfigChanged()
	defer srv.unsubscribeConfigChanged(subCh)
	postReq := httptest.NewRequest(http.MethodPost, "/api/locale", bytes.NewBufferString(`{"mode":"en"}`))
	postRec := httptest.NewRecorder()
	srv.handleLocale(postRec, postReq)
	if postRec.Code != http.StatusOK {
		t.Fatalf("POST /api/locale status = %d, body=%s", postRec.Code, postRec.Body.String())
	}
	if notified != "en" || srv.EffectiveLocale() != "en" {
		t.Fatalf("expected notified=en effective=en, got notified=%q effective=%q", notified, srv.EffectiveLocale())
	}
	select {
	case ev := <-subCh:
		if ev.Domain != "locale" {
			t.Fatalf("expected config_changed domain=locale, got %+v", ev)
		}
	default:
		t.Fatalf("expected config_changed event for locale")
	}

	// POST 非法语言模式：已显式设置 en 时应优先按显式语言返回错误，不被 Accept-Language 劫持
	badReq := httptest.NewRequest(http.MethodPost, "/api/locale", bytes.NewBufferString(`{"mode":"zz-INVALID"}`))
	badReq.Header.Set("Accept-Language", "ja-JP,en;q=0.8")
	badRec := httptest.NewRecorder()
	srv.handleLocale(badRec, badReq)
	if badRec.Code != http.StatusBadRequest {
		t.Fatalf("bad POST status = %d", badRec.Code)
	}
	var errOut struct {
		OK    bool   `json:"ok"`
		Code  string `json:"code"`
		Error string `json:"error"`
	}
	if err := json.Unmarshal(badRec.Body.Bytes(), &errOut); err != nil {
		t.Fatalf("decode bad POST: %v", err)
	}
	if errOut.OK || errOut.Code != "INVALID_LOCALE" || !strings.Contains(errOut.Error, "zz-INVALID") {
		t.Fatalf("unexpected error payload: %+v", errOut)
	}
	if strings.Contains(errOut.Error, "サポート") {
		t.Fatalf("explicit en locale should take precedence over Accept-Language ja-JP, got %q", errOut.Error)
	}

	// 切回 system 后，Accept-Language 应参与协商
	sysReq := httptest.NewRequest(http.MethodPost, "/api/locale", bytes.NewBufferString(`{"mode":"system"}`))
	sysRec := httptest.NewRecorder()
	srv.handleLocale(sysRec, sysReq)
	if sysRec.Code != http.StatusOK {
		t.Fatalf("POST system status = %d", sysRec.Code)
	}
	jaReq := httptest.NewRequest(http.MethodGet, "/api/locale", nil)
	jaReq.Header.Set("Accept-Language", "ja-JP,en;q=0.8")
	if gotLoc := srv.RequestLocale(jaReq); gotLoc != "ja" {
		t.Fatalf("system mode RequestLocale with Accept-Language=ja-JP = %q, want ja", gotLoc)
	}
}

func TestHandleLocaleDualTrackClipboardError(t *testing.T) {
	srv := &Server{}
	req := httptest.NewRequest(http.MethodPost, "/api/clipboard/image", bytes.NewBufferString(`{not-json`))
	req.Header.Set("Accept-Language", "en-US")
	rec := httptest.NewRecorder()
	srv.handleClipboardImage(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d", rec.Code)
	}
	var out struct {
		OK    bool   `json:"ok"`
		Code  string `json:"code"`
		Error string `json:"error"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if out.OK || out.Code != "INVALID_JSON" || out.Error != "Request body is not valid JSON" {
		t.Fatalf("unexpected payload: %+v", out)
	}
}

func TestHandleUIServesLocaleJSON(t *testing.T) {
	srv := &Server{ui: newUIAssets()}
	req := httptest.NewRequest(http.MethodGet, "/web/i18n/en.json", nil)
	rec := httptest.NewRecorder()
	srv.handleUI(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /web/i18n/en.json status = %d", rec.Code)
	}
	if ct := rec.Header().Get("Content-Type"); !strings.Contains(ct, "application/json") {
		t.Fatalf("unexpected Content-Type: %q", ct)
	}
}

func TestSSRInitialLocaleAndBootMask(t *testing.T) {
	t.Setenv(uiDiskEnv, "0")
	t.Setenv(uiBundleEnv, "1")
	t.Setenv(childLibsEnv, "1")

	srv := &Server{
		ui:      newUIAssetsAt(""),
		bundler: newUIBundler(),
	}
	srv.ui.diskOn = false

	cases := []struct {
		locale   string
		route    string
		wantKey  string
		wantText string
	}{
		{"zh-CN", "/settings", "boot.loading_settings", "正在加载设置…"},
		{"zh-CN", "/rewrite", "boot.loading_rewrite", "正在加载重写规则…"},
		{"zh-CN", "/diff", "boot.loading", "正在加载…"},
		{"zh-CN", "/", "boot.starting", "正在启动…"},
		{"en", "/settings", "boot.loading_settings", "Loading settings…"},
		{"ja", "/settings", "boot.loading_settings", "設定を読み込み中…"},
		{"ko", "/settings", "boot.loading_settings", "설정 불러오는 중…"},
		{"zh-TW", "/settings", "boot.loading_settings", "正在載入設定…"},
	}

	for _, tc := range cases {
		t.Run(tc.locale+tc.route, func(t *testing.T) {
			srv.cfgMu.Lock()
			srv.cfg.Locale = tc.locale
			srv.cfgMu.Unlock()

			rec := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodGet, tc.route, nil)
			// 即使请求带英文 Accept-Language，显式配置中文时也必须以服务端配置为准
			req.Header.Set("Accept-Language", "en-US,en;q=0.9")
			srv.handleUI(rec, req)
			if rec.Code != http.StatusOK {
				t.Fatalf("GET %s status = %d", tc.route, rec.Code)
			}
			body := rec.Body.String()
			wantHTMLPrefix := `<html lang="` + tc.locale + `" data-ssr-locale="` + tc.locale + `"`
			if !strings.Contains(body, wantHTMLPrefix) {
				t.Fatalf("missing SSR locale attribute %q", wantHTMLPrefix)
			}
			wantBoot := `<div class="boot-text" id="bootText" data-i18n="` + tc.wantKey + `">` + tc.wantText + `</div>`
			if !strings.Contains(body, wantBoot) {
				t.Fatalf("missing SSR bootText %q", wantBoot)
			}
		})
	}
}

func TestNewUISSRInitialLocaleForQR(t *testing.T) {
	srv := newTestServerWithProxy(t)
	injectDist(srv, map[string]string{
		"app/qr.html": `<!DOCTYPE html><html lang="zh-CN" class="stale-hover"><body class="booting"><div id="bootMask"><div class="boot-text" id="bootText"></div></div></body></html>`,
	})
	t.Setenv(newUIEnv, "qr")

	for _, tc := range []struct {
		locale   string
		wantText string
	}{
		{"zh-CN", "正在加载…"},
		{"en", "Loading…"},
		{"ja", "読み込み中…"},
	} {
		srv.cfgMu.Lock()
		srv.cfg.Locale = tc.locale
		srv.cfgMu.Unlock()

		rec := getUI(t, srv, "/qr")
		if rec.Code != http.StatusOK {
			t.Fatalf("GET /qr (%s) status = %d", tc.locale, rec.Code)
		}
		body := rec.Body.String()
		if !strings.Contains(body, `<html lang="`+tc.locale+`" data-ssr-locale="`+tc.locale+`"`) {
			t.Fatalf("GET /qr (%s) missing SSR locale html attr, body=%s", tc.locale, body)
		}
		if !strings.Contains(body, `<div class="boot-text" id="bootText">`+tc.wantText+`</div>`) {
			t.Fatalf("GET /qr (%s) missing SSR bootText %q, body=%s", tc.locale, tc.wantText, body)
		}
	}
}

func TestTrailingDOMOnlyPendingApplyDomGuard(t *testing.T) {
	idxRaw, err := uiFS.ReadFile("index.html")
	if err != nil {
		t.Fatalf("read index.html: %v", err)
	}
	idxStr := string(idxRaw)
	if !strings.Contains(idxStr, "document.documentElement.dataset.ssrLocale") {
		t.Fatal("index.html bootMask script must honor data-ssr-locale before fallback")
	}
	if !strings.Contains(idxStr, "QI18N.applyDom(document, { onlyPending: true })") {
		t.Fatal("index.html trailing script must apply pending i18n nodes synchronously")
	}

	i18nRaw, err := uiFS.ReadFile("web/js/i18n.js")
	if err != nil {
		t.Fatalf("read i18n.js: %v", err)
	}
	i18nStr := string(i18nRaw)
	for _, must := range []string{"dataset.ssrLocale", "opts.onlyPending", "appliedNodeLocale"} {
		if !strings.Contains(i18nStr, must) {
			t.Fatalf("i18n.js missing %q", must)
		}
	}

	swRaw, err := uiFS.ReadFile("web/js/settings_rewrite_win.js")
	if err != nil {
		t.Fatalf("read settings_rewrite_win.js: %v", err)
	}
	hideBody, ok := extractJSFuncBody(string(swRaw), "hideBootMask")
	if !ok {
		t.Fatal("settings_rewrite_win.js missing hideBootMask")
	}
	if !strings.Contains(hideBody, "onlyPending: true") {
		t.Fatal("hideBootMask must apply pending i18n nodes before revealing window")
	}
	if !strings.Contains(hideBody, "const instantReveal = typeof window.childWinReady === 'function';") {
		t.Fatal("hideBootMask must instant-reveal all child windows waiting for childWinReady")
	}
	if strings.Contains(hideBody, "requestAnimationFrame(()=>{ notifyChildWinReady(); })") {
		t.Fatal("hideBootMask must not gate childWinReady behind rAF on hidden HWND")
	}
}

func TestSSRI18nVersionHashForImmutableCache(t *testing.T) {
	srv := newTestServerWithProxy(t)
	srv.cfgMu.Lock()
	srv.cfg.Locale = "en"
	srv.cfgMu.Unlock()

	rec := getUI(t, srv, "/settings")
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /settings status = %d", rec.Code)
	}
	body := rec.Body.String()
	if !strings.Contains(body, `data-ssr-i18n-v="`) {
		t.Fatal("rendered HTML missing data-ssr-i18n-v hash attribute")
	}
	if !strings.Contains(body, `data-ssr-i18n-def-v="`) {
		t.Fatal("non-default locale rendered HTML missing data-ssr-i18n-def-v hash attribute")
	}
}
