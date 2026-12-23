package uisrv

import (
	"net/http/httptest"
	"strings"
	"testing"
)

func TestDiffWindowRoutingAndTrimming(t *testing.T) {
	t.Setenv(uiDiskEnv, "0")
	t.Setenv(uiBundleEnv, "1")
	t.Setenv(childLibsEnv, "1")

	indexHTML, err := uiFS.ReadFile("index.html")
	if err != nil {
		t.Fatalf("读取内嵌 index.html 失败: %v", err)
	}

	// 1. /diff 子路由必须保留 diff 与工具窗引导依赖，裁剪无关重模块
	rec := httptest.NewRecorder()
	if !serveIndexWithChildLibs(rec, indexHTML, "/diff") {
		t.Fatalf("/diff 未命中 serveIndexWithChildLibs")
	}
	body := rec.Body.String()
	for _, must := range []string{
		`<link rel="stylesheet" href="/web/css/diff_win.css">`,
		`<script src="/web/js/diff_win.js"></script>`,
		`<script src="/web/js/tool_shortcuts_export.js"></script>`,
		`id="diffPage"`,
	} {
		if !strings.Contains(body, must) {
			t.Errorf("/diff 缺少必需内容: %s", must)
		}
	}
	for _, drop := range []string{
		`/rest.js`,
		`/detail.js`,
		`/editor.bundle.js`,
		`/hljs.bundle.js`,
		`/web/js/grpc_win.js`,
		`/web/js/protobuf_win.js`,
		`/web/js/ai_chat_settings.js`,
	} {
		if strings.Contains(body, drop) {
			t.Errorf("/diff 不应加载无关脚本: %s", drop)
		}
	}

	// 2. 主窗 / 应剥离仅子窗专属的 #diffPage 与 diff_win 资源，/diff 完整保留容器
	srv := &Server{
		ui:      newUIAssetsAt(""),
		bundler: newUIBundler(),
	}
	srv.ui.diskOn = false

	mainHTML, err := srv.renderIndexHTML("/", "dark")
	if err != nil {
		t.Fatalf("renderIndexHTML(/): %v", err)
	}
	if strings.Contains(string(mainHTML), `id="diffPage"`) {
		t.Errorf("主窗 / 不应包含子窗专属容器 #diffPage")
	}

	diffHTML, err := srv.renderIndexHTML("/diff", "dark")
	if err != nil {
		t.Fatalf("renderIndexHTML(/diff): %v", err)
	}
	diffStr := string(diffHTML)
	for _, must := range []string{`id="diffPage"`, `id="childTitleBar"`, `id="bootMask"`} {
		if !strings.Contains(diffStr, must) {
			t.Errorf("/diff Bundle 渲染缺少关键 DOM: %s", must)
		}
	}
	for _, dropDOM := range []string{`id="grpcPage"`, `id="protoPage"`, `id="hostsPage"`} {
		if strings.Contains(diffStr, dropDOM) {
			t.Errorf("/diff Bundle 渲染不应包含无关容器: %s", dropDOM)
		}
	}

	// 3. 真实 HTTP 入口 handleUI 守卫：/diff 及全部已登记子路由必须返回 200（防止遗漏白名单 404）
	for route := range childLibNeedsByRoute {
		recUI := httptest.NewRecorder()
		reqUI := httptest.NewRequest("GET", route, nil)
		srv.handleUI(recUI, reqUI)
		if recUI.Code != 200 {
			t.Errorf("GET %s via handleUI = %d, want 200", route, recUI.Code)
		}
	}
	recDiff := httptest.NewRecorder()
	srv.handleUI(recDiff, httptest.NewRequest("GET", "/diff", nil))
	if recDiff.Code != 200 || !strings.Contains(recDiff.Body.String(), `id="diffPage"`) {
		t.Fatalf("GET /diff via handleUI code=%d, 缺少 #diffPage", recDiff.Code)
	}
}
