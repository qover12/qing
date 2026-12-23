package uisrv

import (
	"os/exec"
	"strings"
	"testing"
)

// TestCtrlASelectAllContracts 守护主窗口调试列表与 10 个多选规则/配置表的 Ctrl+A 全选契约：
// 1. bindCtrlAGuard 挂在 window 冒泡阶段兜底，绝不在 document 阶段抢先 preventDefault；
// 2. isTypingEl 仅屏蔽文本输入类控件，checkbox/radio/button/submit/reset 不拦截 Ctrl+A；
// 3. 主窗口 bindListKeyboard 保持严格区域感知且关闭详情时 lastArea 复位为 list；
// 4. 5 个自管多选规则表统一使用 ruleListSelectAll 仅选当前可见文件夹与已展开规则；
// 5. 5 个 QLIST.bindRows 托管表均开启 multi: true 且共享 QLIST 的 Ctrl+A 逻辑。
func TestCtrlASelectAllContracts(t *testing.T) {
	read := func(rel string) string {
		t.Helper()
		b, err := uiFS.ReadFile(rel)
		if err != nil {
			t.Fatalf("读取 %s 失败: %v", rel, err)
		}
		return string(b)
	}

	bpExecJS := read("web/js/rules_bp_exec.js")
	guardBody, ok := extractJSFuncBody(bpExecJS, "bindCtrlAGuard")
	if !ok {
		t.Fatal("未找到 bindCtrlAGuard")
	}
	if !strings.Contains(guardBody, "window.addEventListener('keydown'") {
		t.Fatal("bindCtrlAGuard 必须挂在 window.addEventListener('keydown', ..., false) 冒泡阶段，不能抢占 document 列表处理器")
	}
	if strings.Contains(guardBody, "document.addEventListener('keydown'") {
		t.Fatal("bindCtrlAGuard 不得继续挂在 document 上，否则会短路后注册的 bindListKeyboard/QLIST 处理器")
	}

	captionJS := read("web/js/caption_theme.js")
	typingBody, ok := extractJSFuncBody(captionJS, "isTypingEl")
	if !ok {
		t.Fatal("未找到 isTypingEl")
	}
	for _, want := range []string{"'checkbox'", "'radio'", "'button'", "'submit'", "'reset'"} {
		if !strings.Contains(typingBody, want) {
			t.Fatalf("isTypingEl 缺少对非文本 INPUT 类型 %s 的排除", want)
		}
	}

	edxJS := read("web/js/edx_editor.js")
	areaBody, ok := extractJSFuncBody(edxJS, "resolveMainInteractionArea")
	if !ok {
		t.Fatal("未找到 resolveMainInteractionArea")
	}
	for _, want := range []string{
		"const detOpen = !!state.detailOpen;",
		"if(state.lastArea === 'detail')",
		"if(detOpen && dp)",
		"isFlowListVisible()",
	} {
		if !strings.Contains(areaBody, want) {
			t.Fatalf("resolveMainInteractionArea 缺少预期逻辑 %q", want)
		}
	}

	kbBody, ok := extractJSFuncBody(edxJS, "bindListKeyboard")
	if !ok {
		t.Fatal("未找到 bindListKeyboard")
	}
	for _, want := range []string{
		"!e.altKey && !e.shiftKey",
		"if(hasMainBlockingOverlay()) return;",
		"const resolved = resolveMainInteractionArea();",
		"if(resolved.area === 'list')",
		"selectAllFlows();",
	} {
		if !strings.Contains(kbBody, want) {
			t.Fatalf("bindListKeyboard 缺少预期逻辑 %q", want)
		}
	}

	flowActJS := read("web/js/flow_actions.js")
	closeDetBody, ok := extractJSFuncBody(flowActJS, "closeDetail")
	if !ok {
		t.Fatal("未找到 closeDetail")
	}
	if !strings.Contains(closeDetBody, "if(state.lastArea === 'detail') state.lastArea = 'list';") {
		t.Fatal("closeDetail 必须在关闭详情时将 state.lastArea 从 detail 复位为 list")
	}

	qlistJS := read("web/js/qlist.js")
	for _, want := range []string{
		"if(e.defaultPrevented) return;",
		"if((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === 'a' || e.key === 'A'))",
		"#cfmDlg.show",
	} {
		if !strings.Contains(qlistJS, want) {
			t.Fatalf("qlist.js 缺少预期逻辑 %q", want)
		}
	}

	// 5 个自管多选规则表统一使用 ruleListSelectAll
	for _, tc := range []struct {
		file string
		want string
	}{
		{"web/js/rules_rewrite_list.js", "function ruleListSelectAll("},
		{"web/js/rules_rewrite_list.js", "case 'selectall': ruleListSelectAll($('#ruleRows'), state.rwSel, state.rwSelF);"},
		{"web/js/rules_breakpoint.js", "case 'selectall': ruleListSelectAll(document.getElementById('bpRows'), state.bpSel, state.bpSelF);"},
		{"web/js/rules_gateway_qr.js", "ruleListSelectAll(document.getElementById('gwRows'), state.gwSel, state.gwSelF);"},
		{"web/js/rules_mirror.js", "ruleListSelectAll($('#itcRows'), itcS.sel, itcS.selF);"},
		{"web/js/rules_scripts.js", "ruleListSelectAll(tbAll, L.sel, L.selF);"},
	} {
		if !strings.Contains(read(tc.file), tc.want) {
			t.Fatalf("%s 缺少预期片段 %q", tc.file, tc.want)
		}
	}

	// 5 个 QLIST.bindRows 托管表均开启 multi: true
	for _, tc := range []struct {
		file string
		id   string
	}{
		{"web/js/rules_hosts.js", "QLIST.bindRows('hosts'"},
		{"web/js/rules_throttle_win.js", "QLIST.bindRows('thRows'"},
		{"web/js/ssl_proxy_win.js", "QLIST.bindRows('sslRows'"},
		{"web/js/tool_windows.js", "QLIST.bindRows('rpBody'"},
		{"web/js/upstream_proxy.js", "QLIST.bindRows('upRows'"},
	} {
		src := read(tc.file)
		idx := strings.Index(src, tc.id)
		if idx < 0 {
			t.Fatalf("%s 未找到 %s", tc.file, tc.id)
		}
		end := idx + 160
		if end > len(src) {
			end = len(src)
		}
		if !strings.Contains(src[idx:end], "multi: true") {
			t.Fatalf("%s 中 %s 未开启 multi: true", tc.file, tc.id)
		}
	}
}

// TestCtrlASelectAllBehaviorNode 通过 Node.js 真实执行关键 JS 函数，验证：
// 1. bindCtrlAGuard 挂在 window 后不抢占先/后注册的 document 列表 Ctrl+A；
// 2. isTypingEl 放行 checkbox/radio/button，屏蔽 text/search/textarea/select/contentEditable；
// 3. ruleListSelectAll 仅选中当前 DOM 可见文件夹与已展开可见规则，并就地更新 .sel 与 selAnchor。
func TestCtrlASelectAllBehaviorNode(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node 不可用，跳过 JS 行为单测")
	}

	read := func(rel string) string {
		t.Helper()
		b, err := uiFS.ReadFile(rel)
		if err != nil {
			t.Fatalf("读取 %s 失败: %v", rel, err)
		}
		return string(b)
	}

	typingBody, ok := extractJSFuncBody(read("web/js/caption_theme.js"), "isTypingEl")
	if !ok {
		t.Fatal("提取 isTypingEl 失败")
	}
	guardBody, ok := extractJSFuncBody(read("web/js/rules_bp_exec.js"), "bindCtrlAGuard")
	if !ok {
		t.Fatal("提取 bindCtrlAGuard 失败")
	}
	rwJS := read("web/js/rules_rewrite_list.js")
	keyBody, ok := extractJSFuncBody(rwJS, "ruleListKey")
	if !ok {
		t.Fatal("提取 ruleListKey 失败")
	}
	keysBody, ok := extractJSFuncBody(rwJS, "ruleListKeys")
	if !ok {
		t.Fatal("提取 ruleListKeys 失败")
	}
	paintBody, ok := extractJSFuncBody(rwJS, "ruleListPaint")
	if !ok {
		t.Fatal("提取 ruleListPaint 失败")
	}
	selAllBody, ok := extractJSFuncBody(rwJS, "ruleListSelectAll")
	if !ok {
		t.Fatal("提取 ruleListSelectAll 失败")
	}

	script := strings.Join([]string{
		"const assert = require('assert');",
		"const docListeners = [];",
		"const winListeners = [];",
		"global.document = {",
		"  activeElement: { tagName: 'BODY', classList: { contains: () => false } },",
		"  addEventListener: (ev, fn) => { if (ev === 'keydown') docListeners.push(fn); },",
		"};",
		"global.window = {",
		"  addEventListener: (ev, fn) => { if (ev === 'keydown') winListeners.push(fn); },",
		"};",
		"function isTypingEl(el){" + typingBody + "}",
		"function bindCtrlAGuard(){" + guardBody + "}",
		"function ruleListKey(tr){" + keyBody + "}",
		"function ruleListKeys(tb){" + keysBody + "}",
		"function ruleListPaint(tb, selRules, selFolders){" + paintBody + "}",
		"function ruleListSelectAll(tb, selRules, selFolders){" + selAllBody + "}",
		"// 1. isTypingEl 精确区分文本控件与按钮/复选框",
		"assert.strictEqual(isTypingEl({ tagName: 'INPUT', type: 'text' }), true);",
		"assert.strictEqual(isTypingEl({ tagName: 'INPUT', type: 'search' }), true);",
		"assert.strictEqual(isTypingEl({ tagName: 'TEXTAREA' }), true);",
		"assert.strictEqual(isTypingEl({ tagName: 'SELECT' }), true);",
		"assert.strictEqual(isTypingEl({ tagName: 'DIV', isContentEditable: true }), true);",
		"assert.strictEqual(isTypingEl({ tagName: 'INPUT', type: 'checkbox' }), false);",
		"assert.strictEqual(isTypingEl({ tagName: 'INPUT', type: 'radio' }), false);",
		"assert.strictEqual(isTypingEl({ tagName: 'INPUT', type: 'button' }), false);",
		"assert.strictEqual(isTypingEl({ tagName: 'BUTTON' }), false);",
		"",
		"// 2. 先注册 bindCtrlAGuard，再注册 document 列表处理器：冒泡顺序 document -> window",
		"bindCtrlAGuard();",
		"let listSelectAllCalls = 0;",
		"document.addEventListener('keydown', (e) => {",
		"  if (e.defaultPrevented) return;",
		"  if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'a') {",
		"    e.preventDefault();",
		"    listSelectAllCalls++;",
		"  }",
		"});",
		"function dispatchKey(ev) {",
		"  const e = Object.assign({ defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } }, ev);",
		"  for (const fn of docListeners) fn(e);",
		"  for (const fn of winListeners) fn(e);",
		"  return e;",
		"}",
		"document.activeElement = { tagName: 'INPUT', type: 'checkbox', classList: { contains: () => false } };",
		"const ev1 = dispatchKey({ ctrlKey: true, key: 'a' });",
		"assert.strictEqual(listSelectAllCalls, 1);",
		"assert.strictEqual(ev1.defaultPrevented, true);",
		"",
		"// 输入框内：兜底不拦截",
		"docListeners.length = 0;",
		"document.activeElement = { tagName: 'INPUT', type: 'text', classList: { contains: () => false } };",
		"const ev2 = dispatchKey({ ctrlKey: true, key: 'a' });",
		"assert.strictEqual(ev2.defaultPrevented, false);",
		"",
		"// 无列表处理的空白页面：window 兜底吞掉 Ctrl+A 防止整页全选",
		"document.activeElement = { tagName: 'BODY', classList: { contains: () => false } };",
		"const ev3 = dispatchKey({ ctrlKey: true, key: 'a' });",
		"assert.strictEqual(ev3.defaultPrevented, true);",
		"",
		"// 3. ruleListSelectAll 仅选中当前 DOM 可见文件夹和已展开规则",
		"function makeTr(opts) {",
		"  const cls = new Set(opts.folder ? ['folder'] : []);",
		"  return {",
		"    classList: {",
		"      contains: (c) => cls.has(c),",
		"      toggle: (c, on) => { if (on) cls.add(c); else cls.delete(c); },",
		"    },",
		"    getAttribute: (k) => {",
		"      if (k === 'data-folder') return opts.folder ? opts.folderPath : null;",
		"      if (k === 'data-id') return opts.id || null;",
		"      return null;",
		"    },",
		"  };",
		"}",
		"const rows = [",
		"  makeTr({ folder: true, folderPath: 'API' }),",
		"  makeTr({ id: 'r1' }),",
		"  makeTr({ folder: true, folderPath: 'Collapsed' }),",
		"  makeTr({ id: 'r2' }),",
		"];",
		"const tbCls = new Set(['sel-dimmed']);",
		"const tb = {",
		"  dataset: {},",
		"  classList: { remove: (c) => tbCls.delete(c), contains: (c) => tbCls.has(c) },",
		"  querySelectorAll: () => rows,",
		"};",
		"const selRules = new Set(['hidden_rule']);",
		"const selFolders = new Set(['HiddenFolder']);",
		"assert.strictEqual(ruleListSelectAll(tb, selRules, selFolders), true);",
		"assert.deepStrictEqual(Array.from(selRules).sort(), ['r1', 'r2']);",
		"assert.deepStrictEqual(Array.from(selFolders).sort(), ['API', 'Collapsed']);",
		"assert.strictEqual(tb.dataset.selAnchor, 'f:API');",
		"assert.strictEqual(tbCls.has('sel-dimmed'), false);",
		"assert.strictEqual(rows.every((r) => r.classList.contains('sel')), true);",
		"console.log('CTRL_A_NODE_TESTS_OK');",
	}, "\n")

	cmd := exec.Command("node", "-e", script)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("Node 行为单测失败: %v\n%s", err, string(out))
	}
	if !strings.Contains(string(out), "CTRL_A_NODE_TESTS_OK") {
		t.Fatalf("Node 行为单测未输出成功标记: %s", string(out))
	}
}
