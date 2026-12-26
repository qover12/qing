// ui_bundle.go —— 界面静态资源内存合并（CSS/JS Bundle）、子路由 DOM 裁剪与预编译 HTML 缓存。
//
// 背景：
//  1. index.html 引入 18 个阻塞渲染的 CSS 与 70+ 个同步 JS，HTTP/1.1 同源 6 连接上限导致
//     严重瀑布流（实测主窗 nav→firstPaint ~1.73s，子窗 140-314ms 仅消耗在 HTML 正则+os.Stat）。
//  2. 所有 29 个窗口共用 3286 行 index.html，子窗口需要解析全部无关窗口的大块 DOM。
//
// 方案：
// · 服务端在内存中将连续外链 CSS 合并为 1 个 Bundle、将连续外链 JS（以含代码的内联 <script>
//
//	为界严格保序）合并为少量 Bundle，URL 带内容短哈希 `?v=<id>` 走 `immutable` 强缓存；
//
// · 仅裁剪确定互斥的独立顶层窗口 DOM 容器（公共浮层/弹窗/菜单/标题栏/#bootMask 一律保留）；
// · 缓存预编译 HTML，并在 disk 热重载时随源文件 mtime/size 变化自动失效重建；
// · 开关：QING_UI_BUNDLE=0/false/off/... 可随时回退原零散资源模式用于排障或 A/B 对比。
package uisrv

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"os"
	"qing/core/internal/i18n"
	"regexp"
	"strings"
	"sync"
	"time"
)

const uiBundleEnv = "QING_UI_BUNDLE"

// uiBundleEnabled 默认开启；显式否定值关闭（与 QING_CHILD_LIBS / QING_UI_DISK 同口径）。
func uiBundleEnabled() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(uiBundleEnv))) {
	case "0", "false", "off", "no", "disable", "disabled":
		return false
	}
	return true
}

// childDOMKeepRoutes 定义「独立顶层窗口容器 id → 允许保留该容器的路由集合」。
// 仅纳入确定互斥的大块业务页面容器；公共浮层、确认框、Toast、菜单、标题栏与共享编辑对话框
// 不在此表内，在全部路由下完整保留，确保 29 个窗口零功能回归。
var childDOMKeepRoutes = map[string]map[string]bool{
	"bodyRow":      {"/detail": true},
	"setDrawer":    {"/settings": true},
	"aiPage":       {"/ai": true},
	"termPage":     {"/terminal": true},
	"codecPage":    {"/codec": true},
	"dtPage":       {"/devtools": true},
	"ipqPage":      {"/ipquery": true},
	"coPage":       {"/curlopt": true},
	"rpPage":       {"/reverseproxy": true},
	"scPage":       {"/shortcuts": true},
	"mcpPage":      {"/mcpwin": true},
	"throttlePage": {"/throttlewin": true},
	"hostsPage":    {"/hostswin": true},
	"gwPage":       {"/gateway": true},
	"sslPage":      {"/ssl": true},
	"sslAbPage":    {"/ssl-autobypass": true},
	"qwPage":       {"/qr": true},
	"bpPage":       {"/breakpoint": true, "/bpedit": true},
	"bpexecPage":   {"/bpexec": true, "/bpresp": true},
	"itcPage":      {"/mirror": true, "/script": true, "/scriptedit": true, "/scripttpl": true},
	"grpcPage":     {"/grpc": true},
	"protoPage":    {"/protobuf": true},
	"diffPage":     {"/diff": true},
}

// childDOMOrder 固定遍历顺序，保证每次编译输出字节完全确定。
var childDOMOrder = []string{
	"bodyRow", "setDrawer", "aiPage",
	"termPage", "codecPage", "dtPage", "ipqPage", "coPage", "rpPage", "scPage",
	"mcpPage", "throttlePage", "hostsPage",
	"gwPage", "sslPage", "sslAbPage", "qwPage", "bpPage", "bpexecPage", "itcPage",
	"grpcPage", "protoPage", "diffPage",
}

// trimDOMForChildRoute 仅对已知子路由裁剪无关的独立顶层窗口容器；
// 主窗（"/"、"/index.html"）与未知路由一律原样返回。
func trimDOMForChildRoute(data []byte, route string) []byte {
	if _, ok := childLibNeedsByRoute[route]; !ok {
		return data
	}
	out := data
	for _, id := range childDOMOrder {
		if keep := childDOMKeepRoutes[id]; keep[route] {
			continue
		}
		out = removeDivByID(out, id)
	}
	return out
}

// trimMainWindowUnused 剥离主窗路由下仅独立子窗使用的 DOM 容器与静态脚本/样式，
// 减少主窗首屏 HTML/CSS/JS 解析体积；各子窗路由仍完整保留各自容器与依赖。
func trimMainWindowUnused(data []byte) []byte {
	for _, tag := range [][]byte{
		childLibTagHostsCSS,
		childLibTagHostsJS,
		childLibTagGrpcProtoCSS,
		childLibTagGrpcWinJS,
		childLibTagProtoWinJS,
		childLibTagDiffWinCSS,
		childLibTagDiffWinJS,
		childLibTagAIChat,
		childLibTagAISettingsDrawer,
		childLibTagAICards,
		childLibTagAISidebar,
		childLibTagAITasksSettings,
		childLibTagAIInputSkills,
		childLibTagDynAssist,
		childLibTagModAssist,
		childLibTagThrottleWin,
	} {
		data = bytes.ReplaceAll(data, tag, nil)
	}
	for _, id := range childDOMOrder {
		if id == "bodyRow" {
			continue
		}
		data = removeDivByID(data, id)
	}
	return data
}

// mainDeferredScripts 是主窗首屏渲染完成前无需阻塞解析的重型模块（总计 ~1.13 MB）：
// 编辑器（CodeMirror 6）、高亮引擎、镜像/脚本弹窗、详情查看器扩展与 REST 调试台。
// 主窗通过 preload 提前拉取，在首帧上屏后异步执行（刚好覆盖 180ms 原生淡出窗口）。
var mainDeferredScripts = []struct {
	name string
	tag  []byte
}{
	{"editor.bundle.js", childLibTagEditor},
	{"web/js/rules_mirror.js", childLibTagMirror},
	{"hljs.bundle.js", childLibTagHLJS},
	{"web/js/script_intellisense.js", childLibTagScriptIntellisense},
	{"web/js/rules_scripts.js", childLibTagScripts},
	{"detail.js", childLibTagDetailJS},
	{"web/js/detail_viewers.js", childLibTagDetailViewers},
	{"web/js/detail_preview.js", childLibTagDetailPreview},
	{"web/js/detail_render.js", childLibTagDetailRender},
	{"rest.js", childLibTagRestJS},
	{"web/js/rest_editor.js", childLibTagRestEditor},
	{"web/js/rest_response.js", childLibTagRestResponse},
	{"web/js/rest_ws.js", childLibTagRestWS},
	{"web/js/rest_sidebar.js", childLibTagRestSidebar},
}

// deferMainHeavyScripts 将主窗非首屏重型脚本抽离为单个不可变延迟 Bundle，
// 在 <head> 注入 preload 并在 </body> 前注入按需/首帧后自动加载器。
func (b *uiBundler) deferMainHeavyScripts(html []byte, u *uiAssets, used map[string]string) []byte {
	var buf bytes.Buffer
	included := make([]int, 0, len(mainDeferredScripts))
	for idx, item := range mainDeferredScripts {
		if !bytes.Contains(html, item.tag) {
			continue
		}
		d, h, err := u.readWithHash(item.name)
		if err != nil {
			continue
		}
		used[item.name] = h
		buf.WriteString("\n;/* --- ")
		buf.WriteString(item.name)
		buf.WriteString(" --- */\n")
		buf.Write(d)
		buf.WriteString("\n;")
		included = append(included, idx)
	}
	if len(included) == 0 {
		return html
	}
	content := buf.Bytes()
	id := bundleHash16(content)
	b.putBundle("js", id, content)
	url := "/__bundle/js/" + id + ".js?v=" + id

	out := html
	for _, idx := range included {
		out = bytes.ReplaceAll(out, mainDeferredScripts[idx].tag, nil)
	}
	preload := []byte(`<link rel="preload" as="script" href="` + url + `">` + "\n</head>")
	if idx := bytes.Index(out, []byte("</head>")); idx >= 0 {
		tmp := make([]byte, 0, len(out)+len(preload))
		tmp = append(tmp, out[:idx]...)
		tmp = append(tmp, preload...)
		tmp = append(tmp, out[idx+len("</head>"):]...)
		out = tmp
	}
	loader := []byte(`<script>(function(){var p=null,url=` + `"` + url + `";` +
		`window.__qingLoadDeferred=function(){if(p)return p;p=new Promise(function(res){` +
		`var s=document.createElement('script');s.src=url;s.async=true;` +
		`s.onload=function(){try{if(window.QRest&&typeof sidePaneNow==='function'){var sp=sidePaneNow();` +
		`if(sp==='collections'&&typeof QRest.renderCollectionsPane==='function')QRest.renderCollectionsPane();` +
		`else if(sp==='envs'&&typeof QRest.renderEnvsPane==='function')QRest.renderEnvsPane();}` +
		`if(typeof renderDetail==='function'&&typeof state!=='undefined'&&state&&state.selectedId)renderDetail();` +
		`}catch(e){}res(true);};s.onerror=function(){res(false);};document.body.appendChild(s);});return p;};` +
		`window.addEventListener('DOMContentLoaded',function(){setTimeout(function(){if(window.__qingLoadDeferred)window.__qingLoadDeferred();},0);},{once:true});` +
		`})();</script>` + "\n</body>")
	if idx := bytes.LastIndex(out, []byte("</body>")); idx >= 0 {
		tmp := make([]byte, 0, len(out)+len(loader))
		tmp = append(tmp, out[:idx]...)
		tmp = append(tmp, loader...)
		tmp = append(tmp, out[idx+len("</body>"):]...)
		out = tmp
	}
	return out
}

// buildI18nBootSnippet 生成当前生效语言（及默认兜底语言）的预注入脚本片段，
// 内联进不可变 JS Bundle 的 i18n.js 之前，彻底消除首屏同步 XMLHttpRequest。
func buildI18nBootSnippet(u *uiAssets, loc string, used map[string]string) []byte {
	locales := []string{loc}
	if loc != i18n.DefaultLocale {
		locales = append(locales, i18n.DefaultLocale)
	}
	var buf bytes.Buffer
	wrote := false
	for _, l := range locales {
		rel := "web/i18n/" + l + ".json"
		d, h, err := u.readWithHash(rel)
		if err != nil || len(d) == 0 {
			continue
		}
		used[rel] = h
		if !wrote {
			buf.WriteString("\n;window.__QING_I18N_BOOT__=window.__QING_I18N_BOOT__||{};\n")
			wrote = true
		}
		buf.WriteString(`window.__QING_I18N_BOOT__["`)
		buf.WriteString(l)
		buf.WriteString(`"]=`)
		buf.Write(bytes.TrimSpace(d))
		buf.WriteString(";\n")
	}
	if !wrote {
		return nil
	}
	return buf.Bytes()
}

// removeDivByID 精确移除 `<div ... id="<id>" ...>...</div>` 整块（按嵌套 <div> 配平）。
// 未找到或标签未配平时原样返回，避免破坏文档结构。
func removeDivByID(src []byte, id string) []byte {
	needle := []byte(`id="` + id + `"`)
	pos := 0
	for pos < len(src) {
		idx := bytes.Index(src[pos:], needle)
		if idx < 0 {
			return src
		}
		idx += pos
		// 向前找所属的 `<`（必须在同一开标签内，中间不能有 `>`）
		openStart := bytes.LastIndexByte(src[:idx], '<')
		if openStart < 0 || bytes.IndexByte(src[openStart:idx], '>') >= 0 {
			pos = idx + len(needle)
			continue
		}
		// 确认标签名就是 `<div`（后接空白或 `>`）
		after := src[openStart+1:]
		if len(after) < 4 || !bytes.EqualFold(after[:3], []byte("div")) || (after[3] != ' ' && after[3] != '\t' && after[3] != '\n' && after[3] != '\r' && after[3] != '>') {
			pos = idx + len(needle)
			continue
		}
		openEnd := bytes.IndexByte(src[idx:], '>')
		if openEnd < 0 {
			return src
		}
		openEnd += idx + 1
		// 自闭合 `<div .../>` 直接切掉即可
		if openEnd >= 2 && src[openEnd-2] == '/' {
			out := make([]byte, 0, len(src)-(openEnd-openStart))
			out = append(out, src[:openStart]...)
			out = append(out, src[openEnd:]...)
			return out
		}
		// 向下配平嵌套 `<div>` / `</div>`
		depth := 1
		scan := openEnd
		for scan < len(src) && depth > 0 {
			lt := bytes.IndexByte(src[scan:], '<')
			if lt < 0 {
				return src // 未配平，安全放弃
			}
			lt += scan
			// 跳过 HTML 注释 `<!-- ... -->`
			if bytes.HasPrefix(src[lt:], []byte("<!--")) {
				endCmt := bytes.Index(src[lt+4:], []byte("-->"))
				if endCmt < 0 {
					return src
				}
				scan = lt + 4 + endCmt + 3
				continue
			}
			gt := bytes.IndexByte(src[lt:], '>')
			if gt < 0 {
				return src
			}
			tagEnd := lt + gt + 1
			inner := src[lt+1 : lt+gt]
			if len(inner) >= 4 && inner[0] == '/' && bytes.EqualFold(inner[1:4], []byte("div")) && (len(inner) == 4 || inner[4] == ' ' || inner[4] == '\t' || inner[4] == '\n' || inner[4] == '\r') {
				depth--
				scan = tagEnd
				if depth == 0 {
					out := make([]byte, 0, len(src)-(tagEnd-openStart))
					out = append(out, src[:openStart]...)
					out = append(out, src[tagEnd:]...)
					return out
				}
				continue
			}
			if len(inner) >= 3 && bytes.EqualFold(inner[:3], []byte("div")) && (len(inner) == 3 || inner[3] == ' ' || inner[3] == '\t' || inner[3] == '\n' || inner[3] == '\r' || inner[3] == '/') {
				if inner[len(inner)-1] != '/' {
					depth++
				}
			}
			scan = tagEnd
		}
		return src
	}
	return src
}

type bundleEntry struct {
	kind    string // "css" or "js"
	content []byte
}

type htmlCacheKey struct {
	route          string
	theme          string
	accent         string
	accentExplicit bool
	accentLegacy   bool
	locale         string
	childLibsOn    bool
	bundleOn       bool
}

type htmlCacheEntry struct {
	html      []byte
	checkedAt time.Time
	files     []string
	hashes    map[string]string
}

type uiBundler struct {
	mu      sync.RWMutex
	bundles map[string]bundleEntry // key: "css:<id>" or "js:<id>"
	order   []string               // 简单 FIFO 上限控制，防热更新无限增长
	html    map[htmlCacheKey]*htmlCacheEntry
}

const maxBundleEntries = 96

func newUIBundler() *uiBundler {
	return &uiBundler{
		bundles: make(map[string]bundleEntry),
		html:    make(map[htmlCacheKey]*htmlCacheEntry),
	}
}

func (b *uiBundler) putBundle(kind, id string, content []byte) {
	k := kind + ":" + id
	b.mu.Lock()
	defer b.mu.Unlock()
	if _, exists := b.bundles[k]; exists {
		return
	}
	b.bundles[k] = bundleEntry{kind: kind, content: content}
	b.order = append(b.order, k)
	for len(b.order) > maxBundleEntries {
		old := b.order[0]
		b.order = b.order[1:]
		delete(b.bundles, old)
	}
}

func (b *uiBundler) getBundle(kind, id string) ([]byte, bool) {
	b.mu.RLock()
	e, ok := b.bundles[kind+":"+id]
	b.mu.RUnlock()
	return e.content, ok
}

func bundleHash16(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:8])
}

var (
	cssLinkTagRe   = regexp.MustCompile(`<link\s+rel="stylesheet"\s+href="/([^"?]+\.css)">`)
	scriptTagAnyRe = regexp.MustCompile(`(?s)<script(?:\s+src="/([^"?]+\.js)")?\s*>(.*?)</script>`)
	htmlCommentRe  = regexp.MustCompile(`(?s)<!--.*?-->`)
	jsBlockCmtRe   = regexp.MustCompile(`(?s)/\*.*?\*/`)
	jsLineCmtRe    = regexp.MustCompile(`(?m)//[^\n]*`)
)

// isWhitespaceOrHTMLComment 判断两段标签之间是否只隔着空白与 HTML 注释。
func isWhitespaceOrHTMLComment(seg []byte) bool {
	cleaned := htmlCommentRe.ReplaceAll(seg, nil)
	return len(bytes.TrimSpace(cleaned)) == 0
}

// isEmptyOrCommentJS 判断内联 <script> 的主体是否不含任何可执行语句（仅空白与注释）。
func isEmptyOrCommentJS(body []byte) bool {
	s := jsBlockCmtRe.ReplaceAll(body, nil)
	s = jsLineCmtRe.ReplaceAll(s, nil)
	return len(bytes.TrimSpace(s)) == 0
}

// bundleCSSLinks 将 HTML 中连续的本地 <link rel="stylesheet"> 合并为单个内存 CSS Bundle。
func (b *uiBundler) bundleCSSLinks(html []byte, u *uiAssets, used map[string]string) []byte {
	locs := cssLinkTagRe.FindAllSubmatchIndex(html, -1)
	if len(locs) == 0 {
		return html
	}
	var out bytes.Buffer
	out.Grow(len(html))
	cursor := 0
	i := 0
	for i < len(locs) {
		name := string(html[locs[i][2]:locs[i][3]])
		if !uiAssetAllowed(name) {
			out.Write(html[cursor:locs[i][1]])
			cursor = locs[i][1]
			i++
			continue
		}
		// 收集从 i 起连续的本地 CSS 标签
		j := i + 1
		names := []string{name}
		for j < len(locs) {
			gap := html[locs[j-1][1]:locs[j][0]]
			if !isWhitespaceOrHTMLComment(gap) {
				break
			}
			nextName := string(html[locs[j][2]:locs[j][3]])
			if !uiAssetAllowed(nextName) {
				break
			}
			names = append(names, nextName)
			j++
		}
		out.Write(html[cursor:locs[i][0]])
		if len(names) == 1 {
			h := u.hashOf(names[0])
			used[names[0]] = h
			if h != "" {
				out.WriteString(`<link rel="stylesheet" href="/` + names[0] + `?v=` + h + `">`)
			} else {
				out.Write(html[locs[i][0]:locs[i][1]])
			}
		} else {
			var buf bytes.Buffer
			allOK := true
			for _, n := range names {
				d, h, err := u.readWithHash(n)
				if err != nil {
					allOK = false
					break
				}
				used[n] = h
				buf.WriteString("\n/* --- ")
				buf.WriteString(n)
				buf.WriteString(" --- */\n")
				buf.Write(d)
				buf.WriteByte('\n')
			}
			if allOK {
				content := buf.Bytes()
				id := bundleHash16(content)
				b.putBundle("css", id, content)
				out.WriteString(`<link rel="stylesheet" href="/__bundle/css/` + id + `.css?v=` + id + `">`)
			} else {
				out.Write(html[locs[i][0]:locs[j-1][1]])
			}
		}
		cursor = locs[j-1][1]
		i = j
	}
	out.Write(html[cursor:])
	return out.Bytes()
}

// bundleScripts 将 HTML 中连续的本地 <script src="/...js"> 合并为少量内存 JS Bundle，
// 遇到含可执行语句的内联 <script> 或非空白 HTML 节点时立即分段，严格保持执行顺序。
func (b *uiBundler) bundleScripts(html []byte, u *uiAssets, used map[string]string, loc string) []byte {
	locs := scriptTagAnyRe.FindAllSubmatchIndex(html, -1)
	if len(locs) == 0 {
		return html
	}
	var out bytes.Buffer
	out.Grow(len(html))
	cursor := 0
	i := 0
	for i < len(locs) {
		// 检查是否为本地外链 <script src="...">
		if locs[i][2] < 0 {
			out.Write(html[cursor:locs[i][1]])
			cursor = locs[i][1]
			i++
			continue
		}
		name := string(html[locs[i][2]:locs[i][3]])
		if !uiAssetAllowed(name) {
			out.Write(html[cursor:locs[i][1]])
			cursor = locs[i][1]
			i++
			continue
		}
		names := []string{name}
		lastIncluded := i
		j := i + 1
		for j < len(locs) {
			gap := html[locs[j-1][1]:locs[j][0]]
			if !isWhitespaceOrHTMLComment(gap) {
				break
			}
			if locs[j][2] < 0 {
				// 中间夹着的内联 <script>：仅当纯空/纯注释时可安全跨过
				inlineBody := html[locs[j][4]:locs[j][5]]
				if isEmptyOrCommentJS(inlineBody) {
					j++
					continue
				}
				break
			}
			nextName := string(html[locs[j][2]:locs[j][3]])
			if !uiAssetAllowed(nextName) {
				break
			}
			names = append(names, nextName)
			lastIncluded = j
			j++
		}
		out.Write(html[cursor:locs[i][0]])
		if len(names) == 1 {
			h := u.hashOf(names[0])
			used[names[0]] = h
			if h != "" {
				out.WriteString(`<script src="/` + names[0] + `?v=` + h + `"></script>`)
			} else {
				out.Write(html[locs[i][0]:locs[i][1]])
			}
		} else {
			var buf bytes.Buffer
			allOK := true
			for _, n := range names {
				d, h, err := u.readWithHash(n)
				if err != nil {
					allOK = false
					break
				}
				used[n] = h
				if n == "web/js/i18n.js" && loc != "" {
					if snippet := buildI18nBootSnippet(u, loc, used); len(snippet) > 0 {
						buf.Write(snippet)
					}
				}
				buf.WriteString("\n;/* --- ")
				buf.WriteString(n)
				buf.WriteString(" --- */\n")
				buf.Write(d)
				buf.WriteString("\n;")
			}
			if allOK {
				content := buf.Bytes()
				id := bundleHash16(content)
				b.putBundle("js", id, content)
				out.WriteString(`<script src="/__bundle/js/` + id + `.js?v=` + id + `"></script>`)
			} else {
				out.Write(html[locs[i][0]:locs[lastIncluded][1]])
			}
		}
		cursor = locs[lastIncluded][1]
		i = lastIncluded + 1
	}
	out.Write(html[cursor:])
	return out.Bytes()
}

// PrewarmMainHTML 预先编译并缓存主窗口首页 HTML 与全部 CSS/JS Bundle，
// 在桌面壳初始化 WebView2 期间并行完成，使首次 Navigate 命中纯内存缓存。
func (a *Server) PrewarmMainHTML() {
	_, _ = a.renderIndexHTMLForLocale("/", a.EffectiveThemeOrDefault(), a.EffectiveLocale())
}

// PrewarmChildHTMLs 在主窗口首帧完成后的空闲期后台预编译高频子窗 HTML 与 CSS/JS Bundle，
// 使首次打开这些独立子窗时命中纯内存缓存，省去服务端正则扫描、DOM 裁剪与 Bundle 拼接耗时。
func (a *Server) PrewarmChildHTMLs() {
	if a == nil {
		return
	}
	theme := a.EffectiveThemeOrDefault()
	loc := a.EffectiveLocale()
	for _, route := range []string{
		"/settings",
		"/rewrite",
		"/rewriteedit",
		"/breakpoint",
		"/detail",
		"/bpexec",
		"/bpresp",
	} {
		_, _ = a.renderIndexHTMLForLocale(route, theme, loc)
	}
}

// renderIndexHTML 返回（并缓存）指定路由、当前生效语言与主题的最终 HTML。
// 命中缓存且所有依赖源文件未变时直接返回，免去正则扫描、DOM 裁剪与 Bundle 拼接。
func (a *Server) renderIndexHTML(origPath, effectiveTheme string) ([]byte, error) {
	return a.renderIndexHTMLForLocale(origPath, effectiveTheme, a.EffectiveLocale())
}

// renderIndexHTMLForLocale 返回（并缓存）指定路由、主题与语言的最终 HTML。
func (a *Server) renderIndexHTMLForLocale(origPath, effectiveTheme, effectiveLocale string) ([]byte, error) {
	if a.bundler == nil {
		a.bundler = newUIBundler()
	}
	loc := i18n.NormalizeLocale(effectiveLocale)
	if loc == "" {
		loc = i18n.DefaultLocale
	}
	childLibsOn := childLibsEnabled()
	bundleOn := uiBundleEnabled()
	ssrAccent, accentExplicit, accentLegacy := a.accentSSRState()
	key := htmlCacheKey{
		route:          origPath,
		theme:          effectiveTheme,
		accent:         ssrAccent,
		accentExplicit: accentExplicit,
		accentLegacy:   accentLegacy,
		locale:         loc,
		childLibsOn:    childLibsOn,
		bundleOn:       bundleOn,
	}

	now := time.Now()
	a.bundler.mu.RLock()
	cached := a.bundler.html[key]
	a.bundler.mu.RUnlock()

	if cached != nil {
		// 在 statTTL 窗口内直接命中内存缓存（0 次 os.Stat、0 次正则）
		if a.ui.statTTL > 0 && now.Sub(cached.checkedAt) < a.ui.statTTL {
			return cached.html, nil
		}
		// 窗口到期：校验 index.html 及依赖源文件哈希，未变则直接续期复用
		unchanged := true
		for _, f := range cached.files {
			if a.ui.hashOf(f) != cached.hashes[f] {
				unchanged = false
				break
			}
		}
		if unchanged {
			a.bundler.mu.Lock()
			if cur := a.bundler.html[key]; cur == cached {
				cur.checkedAt = now
			}
			a.bundler.mu.Unlock()
			return cached.html, nil
		}
	}

	raw, idxHash, err := a.ui.readWithHash("index.html")
	if err != nil {
		return nil, err
	}
	used := map[string]string{"index.html": idxHash}
	if h := a.ui.hashOf("web/icons/sprite.svg"); h != "" {
		used["web/icons/sprite.svg"] = h
	}

	bootText := a.bootTextForLocale(loc, bootKeyForRoute(origPath), used)
	i18nRel := "web/i18n/" + loc + ".json"
	i18nHash := used[i18nRel]
	if i18nHash == "" {
		if h := a.ui.hashOf(i18nRel); h != "" {
			i18nHash = h
			used[i18nRel] = h
		}
	}
	defI18nHash := ""
	if loc != i18n.DefaultLocale {
		defRel := "web/i18n/" + i18n.DefaultLocale + ".json"
		defI18nHash = used[defRel]
		if defI18nHash == "" {
			if h := a.ui.hashOf(defRel); h != "" {
				defI18nHash = h
				used[defRel] = h
			}
		}
	}
	data := injectInitialTheme(raw, effectiveTheme)
	data = injectInitialAccent(data, ssrAccent, accentExplicit, accentLegacy)
	data = injectInitialLocale(data, loc, origPath, bootText, i18nHash, defI18nHash)
	if childLibsOn && origPath != "/" && origPath != "/index.html" {
		if trimmed, ok := trimIndexForChildRoute(data, origPath); ok {
			data = trimmed
		}
	}
	if bundleOn {
		if origPath != "/" && origPath != "/index.html" {
			data = trimDOMForChildRoute(data, origPath)
		} else {
			data = trimMainWindowUnused(data)
			data = a.bundler.deferMainHeavyScripts(data, a.ui, used)
		}
		data = a.bundler.bundleCSSLinks(data, a.ui, used)
		data = a.bundler.bundleScripts(data, a.ui, used, loc)
		// 兜底为剩余未合并的单个资产标签（如有）补 ?v=<hash>
		data = a.ui.versionHTML(data)
	} else {
		data = a.ui.versionHTML(data)
	}

	files := make([]string, 0, len(used))
	for f := range used {
		files = append(files, f)
	}
	a.bundler.mu.Lock()
	a.bundler.html[key] = &htmlCacheEntry{
		html:      data,
		checkedAt: now,
		files:     files,
		hashes:    used,
	}
	a.bundler.mu.Unlock()
	return data, nil
}

// handleUIBundle 提供 `/__bundle/css/<id>.css` 与 `/__bundle/js/<id>.js` 内存打包资源。
func (a *Server) handleUIBundle(w http.ResponseWriter, r *http.Request) {
	if a.bundler == nil {
		http.NotFound(w, r)
		return
	}
	rest := strings.TrimPrefix(r.URL.Path, "/__bundle/")
	var kind, id, contentType string
	switch {
	case strings.HasPrefix(rest, "css/") && strings.HasSuffix(rest, ".css"):
		kind = "css"
		id = strings.TrimSuffix(strings.TrimPrefix(rest, "css/"), ".css")
		contentType = "text/css; charset=utf-8"
	case strings.HasPrefix(rest, "js/") && strings.HasSuffix(rest, ".js"):
		kind = "js"
		id = strings.TrimSuffix(strings.TrimPrefix(rest, "js/"), ".js")
		contentType = "application/javascript; charset=utf-8"
	default:
		http.NotFound(w, r)
		return
	}
	content, ok := a.bundler.getBundle(kind, id)
	if !ok {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	_, _ = w.Write(content)
}
