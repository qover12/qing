package uisrv

import (
	"os/exec"
	"strings"
	"testing"
)

// TestAIChatUXContracts 守护 AI 对话三项核心体验改造的静态不变量：
// 1. 思考过程预览走平滑限速匀速像素滚动（不再叠加速度比例突冲与指数阻尼）；
// 2. 流式 Markdown 走块级增量同步与选区保护，代码块顶栏与整轮/用户复制按钮显式不可选中；
// 3. 模型浮层双入口刷新上游具备 inflight 防重、loading/ok/err 反馈与汇总提示。
func TestAIChatUXContracts(t *testing.T) {
	read := func(rel string) string {
		t.Helper()
		b, err := uiFS.ReadFile(rel)
		if err != nil {
			t.Fatalf("读取 %s 失败: %v", rel, err)
		}
		return string(b)
	}

	chatJS := read("web/js/ai_chat_settings.js")
	cardsJS := read("web/js/ai_cards_tasks.js")
	detailCSS := read("web/css/detail_rules.css")
	dialogsCSS := read("web/css/dialogs_extra.css")

	// 1. 思考块主流多行自动展开 + 纵向吸底 + 完成后自动折叠
	tickBody, ok := extractJSFuncBody(cardsJS, "aiReasoningTick")
	if !ok {
		t.Fatal("未找到 aiReasoningTick")
	}
	for _, want := range []string{"st.follow", "scrollTop", "scrollHeight", "has-top-fade"} {
		if !strings.Contains(tickBody, want) {
			t.Fatalf("aiReasoningTick 缺少纵向吸底滚动关键字段 %q", want)
		}
	}
	for _, forbid := range []string{"Math.exp(-dt", "catchUp", "translate3d("} {
		if strings.Contains(tickBody, forbid) {
			t.Fatalf("aiReasoningTick 不应保留旧的单行横向滚动片段 %q", forbid)
		}
	}
	createBody, ok := extractJSFuncBody(cardsJS, "aiReasoningCreateIn")
	if !ok || !strings.Contains(createBody, "ai-rsn-streaming open") {
		t.Fatal("aiReasoningCreateIn 应在思考中默认展开紧凑多行框（ai-rsn-streaming open）")
	}
	for _, sel := range []string{".ai-rsn.ai-rsn-streaming .ai-rsn-body", ".ai-rsn-body.has-top-fade"} {
		if !strings.Contains(detailCSS, sel) {
			t.Fatalf("detail_rules.css 缺少主流思考块样式 %q", sel)
		}
	}

	// 2. 流式 Markdown 块级增量同步 + 选区保护 + 一键复制按钮
	for _, fn := range []string{"aiMdParseBlocks", "aiBuildBlockNode", "aiSyncMarkdownBlocks", "aiMakeCopyBtn", "aiTurnEnsureActions", "aiTurnAppend"} {
		if !strings.Contains(chatJS, "function "+fn+"(") {
			t.Fatalf("ai_chat_settings.js 缺少函数 %s", fn)
		}
	}
	for _, fn := range []string{"aiScheduleMarkdown", "aiFlushMarkdown"} {
		body, found := extractJSFuncBody(cardsJS, fn)
		if !found {
			t.Fatalf("未找到 %s", fn)
		}
		if !strings.Contains(body, "aiSyncMarkdownBlocks(") {
			t.Fatalf("%s 必须改用 aiSyncMarkdownBlocks 增量更新，禁止全量覆盖 innerHTML", fn)
		}
		if strings.Contains(body, ".innerHTML = aiMdRender(") {
			t.Fatalf("%s 不得再全量写入 innerHTML 导致划选闪烁", fn)
		}
	}
	for _, block := range []string{
		".ai-md-codebar{",
		".ai-md-codecopy,.ai-copy-act,.ai-user-copy{",
		".ai-md-codewrap-btn,.ai-md-codefold-btn{",
		".ai-md-code-more{",
		".ai-md-tw-more{",
		".ai-turn-acts{",
	} {
		idx := strings.Index(detailCSS, block)
		if idx < 0 {
			t.Fatalf("detail_rules.css 缺少样式块 %q", block)
		}
		end := strings.Index(detailCSS[idx:], "}")
		if end < 0 || !strings.Contains(detailCSS[idx:idx+end], "user-select:none") {
			t.Fatalf("detail_rules.css 中 %q 必须显式设置 user-select:none 防止复制按钮混入剪贴板", block)
		}
	}
	for _, sel := range []string{
		".ai-md-codewrap", ".ai-md-codebar", ".ai-md-codecopy", ".ai-md-codewrap-btn",
		".ai-md-codefold-btn", ".ai-md-code-more", ".ai-md-tw-shell", ".ai-md-tw-more",
		".ai-md-code.is-sel", ".ai-md-table .ai-md-code", ".ai-turn-acts", ".ai-user-copy",
	} {
		if !strings.Contains(detailCSS, sel) {
			t.Fatalf("detail_rules.css 缺少样式选择器 %q", sel)
		}
	}
	if !strings.Contains(detailCSS, ".ai-md-table{border-collapse:separate;border-spacing:16px 0;table-layout:auto;") {
		t.Fatal("detail_rules.css 必须显式覆盖全局 table-layout:fixed 并启用无竖线分段横线表格样式")
	}

	// 3. 选择模型刷新上游双入口反馈
	for _, fn := range []string{"aiModelRefreshSingle", "aiModelRefreshAll", "aiSyncRefreshAllBtn"} {
		if !strings.Contains(cardsJS, "function "+fn+"(") {
			t.Fatalf("ai_cards_tasks.js 缺少函数 %s", fn)
		}
	}
	for _, key := range []string{
		"aic.copy_code",
		"aic.copy_msg",
		"aic.wrap_code",
		"aic.fold_code",
		"aic.code_lines_n",
		"aic.expand_code_n",
		"aic.collapse_code",
		"aic.table_actions",
		"aic.copy_table_tsv",
		"aic.copy_table_md",
		"aic.copied_table_tsv",
		"aic.copied_table_md",
		"aic.refreshing_upstream",
		"aic.upstream_refreshed_new",
		"aic.upstream_refreshed_latest",
		"aic.upstream_refresh_partial",
		"aic.upstream_refresh_all_fail",
		"aic.upstream_refresh_ep_fail",
		"aic.upstream_refresh_empty",
	} {
		if !strings.Contains(chatJS+cardsJS, key) {
			t.Fatalf("AI 前端未引用新增 i18n 键 %q", key)
		}
	}
	for _, cls := range []string{".amp-refresh.is-loading", ".amp-refresh.is-ok", ".amp-refresh.is-err", ".amp-gact.is-loading", ".amp-gact.is-ok", ".amp-gact.is-err"} {
		if !strings.Contains(dialogsCSS, cls) {
			t.Fatalf("dialogs_extra.css 缺少刷新上游反馈样式 %q", cls)
		}
	}
}

// TestAIChatUXBehaviorWithNode 使用本机 Node 沙箱验证匀速滚动速度上限、块级增量复用与选区保护、
// 以及刷新上游 inflight 去重与汇总提示逻辑。
func TestAIChatUXBehaviorWithNode(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("本机未安装 node，跳过 JS 行为子测")
	}
	chatBytes, err := uiFS.ReadFile("web/js/ai_chat_settings.js")
	if err != nil {
		t.Fatalf("读取 ai_chat_settings.js 失败: %v", err)
	}
	cardsBytes, err := uiFS.ReadFile("web/js/ai_cards_tasks.js")
	if err != nil {
		t.Fatalf("读取 ai_cards_tasks.js 失败: %v", err)
	}

	harness := `
const assert = require('assert');
const vm = require('vm');

function makeEl(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    _className: '',
    get className(){ return Array.from(this.classList._set).join(' '); },
    set className(v){ this._className = String(v || ''); this.classList._set = new Set(this._className.split(/\s+/).filter(Boolean)); },
    dataset: {},
    attrs: {},
    style: { setProperty(){} },
    children: [],
    childNodes: [],
    parentNode: null,
    hidden: false,
    disabled: false,
    clientWidth: 200,
    scrollWidth: 200,
    clientHeight: 132,
    scrollHeight: 132,
    scrollTop: 0,
    _listeners: {},
    _text: '',
    _html: '',
    classList: {
      _set: new Set(String(tag || '').length ? [] : []),
      add(c){ String(c).split(/\s+/).filter(Boolean).forEach(x => this._set.add(x)); },
      remove(c){ String(c).split(/\s+/).filter(Boolean).forEach(x => this._set.delete(x)); },
      contains(c){ return this._set.has(c); },
      toggle(c, f){ if(f === undefined){ if(this._set.has(c)) this._set.delete(c); else this._set.add(c); } else if(f) this._set.add(c); else this._set.delete(c); }
    },
    setAttribute(k, v){ this.attrs[k] = String(v); },
    removeAttribute(k){ delete this.attrs[k]; },
    addEventListener(ev, fn){ (this._listeners[ev] = this._listeners[ev] || []).push(fn); },
    removeEventListener(){},
    dispatchEvent(ev){ (this._listeners[ev] || []).forEach(fn => fn()); },
    appendChild(ch){
      ch.parentNode = this;
      this.children.push(ch);
      this.childNodes.push(ch);
      return ch;
    },
    insertBefore(ch, ref){
      ch.parentNode = this;
      const idx = this.children.indexOf(ref);
      if(idx >= 0){ this.children.splice(idx, 0, ch); this.childNodes.splice(idx, 0, ch); }
      else { this.children.push(ch); this.childNodes.push(ch); }
      return ch;
    },
    replaceChild(n, o){
      const idx = this.children.indexOf(o);
      if(idx >= 0){ n.parentNode = this; o.parentNode = null; this.children[idx] = n; this.childNodes[idx] = n; }
      return o;
    },
    removeChild(o){
      const idx = this.children.indexOf(o);
      if(idx >= 0){ o.parentNode = null; this.children.splice(idx, 1); this.childNodes.splice(idx, 1); }
      return o;
    },
    get lastElementChild(){ return this.children[this.children.length - 1] || null; },
    contains(n){
      if(!n) return false;
      if(n === this) return true;
      return this.children.some(c => c.contains && c.contains(n));
    },
    querySelector(){ return null; },
    querySelectorAll(){ return []; },
    get textContent(){ return this._text; },
    set textContent(v){ this._text = String(v == null ? '' : v); this.scrollWidth = this._text.length * 10; },
    get innerHTML(){ return this._html; },
    set innerHTML(v){
      this._html = String(v == null ? '' : v);
      if(this.tagName === 'TEMPLATE'){
        const m = this._html.match(/^<([a-z0-9]+)/i);
        const child = makeEl(m ? m[1] : 'div');
        child._html = this._html;
        this.content = { firstElementChild: child };
      }
    }
  };
  return el;
}

const toasts = [];
let activeSel = null;
const chatEl = makeEl('div');
const refreshBtn = makeEl('button');
const popEl = makeEl('div'); popEl.hidden = false;
const bodyEl = makeEl('div');
let fetchCalls = 0;

const ctx = {
  console, setTimeout, clearTimeout, setInterval, clearInterval, Promise, Set, Array, Object, Math, Date, Number, String, Error,
  CORE: 'http://127.0.0.1:9001',
  AI_WIN: false,
  qEsc: s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])),
  qhl: code => String(code == null ? '' : code),
  qSvg: name => '<svg data-ico="' + name + '"></svg>',
  qSetIcon: () => {},
  qCopyText: () => Promise.resolve(true),
  QI18N: { t: (k, p) => p ? k + ':' + JSON.stringify(p) : k },
  toast: m => toasts.push(m),
  requestAnimationFrame: null,
  cancelAnimationFrame: () => {},
  performance: { now: () => 1000 },
  localStorage: { getItem: () => null, setItem: () => {} },
  fetch: async (url, opts) => {
    fetchCalls++;
    const body = JSON.parse(opts.body);
    if(body.profileId === 'p_fail'){
      return { ok: false, status: 502, text: async () => 'bad gateway' };
    }
    return { ok: true, status: 200, json: async () => ({ models: [{ id: 'm1' }, { id: 'm2' }] }) };
  },
  window: { addEventListener(){}, matchMedia: () => ({ matches: false }) },
  document: {
    readyState: 'complete',
    body: { classList: { contains: () => false, add(){} }, dataset: {} },
    createElement: makeEl,
    addEventListener(){},
    getSelection: () => activeSel,
    getElementById: id => ({ aiChat: chatEl, aiModelRefresh: refreshBtn, aiModelPop: popEl, aiModelBody: bodyEl }[id] || null)
  }
};
ctx.window.document = ctx.document;
vm.createContext(ctx);
vm.runInContext(process.env.CHAT_JS, ctx);
vm.runInContext(process.env.CARDS_JS, ctx);

// 1. 验证思考块：思考中自动展开紧凑多行框纵向吸底 + 手动上滚暂停吸底 + 完成后未手动干预则自动折叠
const rsnSt = ctx.aiReasoningCreateIn(chatEl);
assert(rsnSt.wrap.classList.contains('open') && rsnSt.wrap.classList.contains('ai-rsn-streaming'), '思考中应自动展开紧凑多行框');
assert.strictEqual(rsnSt.body.hidden, false);
rsnSt.text = '第一行\n第二行\n第三行\n第四行\n第五行\n第六行\n第七行';
rsnSt.bodyDirty = true;
rsnSt.body.scrollHeight = 320;
ctx.aiReasoningTick(rsnSt);
assert.strictEqual(rsnSt.bodyC.textContent, rsnSt.text);
assert.strictEqual(rsnSt.body.scrollTop, 320, '流式思考中应自动纵向吸底');
assert(rsnSt.body.classList.contains('has-top-fade'), '溢出滚底后应显示顶部淡出遮罩');
// 模拟用户手动向上滚动：应暂停吸底，不再强拉回底部
rsnSt.body.scrollTop = 40;
rsnSt.body.dispatchEvent('scroll');
assert.strictEqual(rsnSt.follow, false, '用户手动上滚应暂停吸底');
rsnSt.text += '\n第八行';
rsnSt.bodyDirty = true;
rsnSt.body.scrollHeight = 380;
ctx.aiReasoningTick(rsnSt);
assert.strictEqual(rsnSt.body.scrollTop, 40, '暂停吸底期间不应拉回底部');
// 思考结束且用户未手动点击折叠/展开：应自动收起
ctx.aiReasoningFinalizeOne(rsnSt);
assert.strictEqual(rsnSt.wrap.classList.contains('open'), false, '思考结束且未手动干预应自动折叠');
assert.strictEqual(rsnSt.wrap.classList.contains('ai-rsn-done'), true);
assert.strictEqual(rsnSt.body.hidden, true);
// 若用户手动点过，则完成后尊重用户状态不强行折叠
const rsnManual = ctx.aiReasoningCreateIn(chatEl);
rsnManual.manual = true;
ctx.aiReasoningFinalizeOne(rsnManual);
assert.strictEqual(rsnManual.wrap.classList.contains('open'), true, '用户手动干预后完成后应保留展开状态');

// 2. 验证块级增量复用与选区保护（前置已定型块引用不变；选区触及尾块时暂缓替换，取消选区后补刷）
const seg = makeEl('div');
chatEl.appendChild(seg);
assert.strictEqual(ctx.aiSyncMarkdownBlocks(seg, '第一段\n\n` + "```js\\nconst a = 1;\\n```" + `'), true);
const firstP = seg.children[0];
const codeWrap = seg.children[1];
assert.strictEqual(codeWrap.__aiBlockType, 'code');
assert.strictEqual(ctx.aiSyncMarkdownBlocks(seg, '第一段\n\n` + "```js\\nconst a = 1;\\nconst b = 2;\\n```" + `'), true);
assert.strictEqual(seg.children[0], firstP, '前置段落 DOM 必须原样复用');
assert.strictEqual(seg.children[1], codeWrap, '代码块外壳与复制按钮 DOM 必须原样复用');
assert.strictEqual(codeWrap.__aiCodeText, 'const a = 1;\nconst b = 2;');

// 模拟选区落在尾段，验证尾段不被覆盖，取消选区后自动补刷
ctx.aiSyncMarkdownBlocks(seg, '第一段\n\n第二段初始');
const secondP = seg.children[1];
activeSel = { isCollapsed: false, rangeCount: 1, anchorNode: secondP, focusNode: secondP, getRangeAt: () => ({ intersectsNode: n => n === secondP }) };
assert.strictEqual(ctx.aiSyncMarkdownBlocks(seg, '第一段\n\n第二段更新后'), false, '选区触及尾块时应暂缓替换');
assert.strictEqual(seg.children[1], secondP, '受保护尾块引用不应被替换');
activeSel = null;
ctx.aiFlushDeferredMarkdown();
assert.notStrictEqual(seg.children[1], secondP, '取消选区后应自动补刷尾块');

// 2b. 验证行内代码防 * 误伤、双反引号、删除线、任务列表、表格转义管道与对齐类、表格复用及长代码块默认收起
const BT = String.fromCharCode(96);
const FENCE = BT + BT + BT;
const inlineRes = ctx.aiMdInline('匹配 ' + BT + '*.demo.local/v1/*' + BT + ' 与 ' + BT + BT + ' ' + BT + 'raw' + BT + ' ' + BT + BT + ' 和 ~~旧值~~');
assert(!inlineRes.includes('<em>'), '行内代码里的星号不得被误解析成斜体: ' + inlineRes);
assert(inlineRes.includes('<code class="ai-md-code">*.demo.local/v1/*</code>'), '行内通配符应原样保留');
assert(inlineRes.includes('<code class="ai-md-code">' + BT + 'raw' + BT + '</code>'), '双反引号应保留内部反引号');
assert(inlineRes.includes('<del>旧值</del>'), '应支持删除线语法');

const mdSeg = makeEl('div');
chatEl.appendChild(mdSeg);
const richMd = [
  '| 字段 | 值 | 耗时 |',
  '| :--- | :---: | ---: |',
  '| ' + BT + 'Mode' + BT + ' | ' + BT + 'a' + BT + ' \\| ' + BT + 'b' + BT + ' | 12ms |',
  '',
  '- [x] 已核查',
  '- [ ] 待验证',
  '  - 子项说明',
  '',
  FENCE + 'bash',
  'line1', 'line2', 'line3', 'line4', 'line5', 'line6', 'line7', 'line8', 'line9',
  FENCE
].join('\n');
assert.strictEqual(ctx.aiSyncMarkdownBlocks(mdSeg, richMd), true);
const tblShell = mdSeg.children[0];
assert.strictEqual(tblShell.__aiBlockType, 'table', '表格应生成可复用 table 块');
assert(tblShell.__aiTableHtml.includes('class="ai-md-ac"') && tblShell.__aiTableHtml.includes('class="ai-md-ar"'), '表格列对齐应输出语义类而非内联样式');
assert(tblShell.__aiTableTsv.includes('a | b'), '转义管道应在 TSV 中正确还原');
assert.strictEqual(ctx.aiSyncMarkdownBlocks(mdSeg, richMd.replace('12ms', '15ms')), true);
assert.strictEqual(mdSeg.children[0], tblShell, '表格流式更新应原样复用外壳与三点操作按钮');
assert(tblShell.__aiTableTsv.includes('15ms'), '表格 TSV 应同步更新');
const longCodeWrap = mdSeg.children[2];
assert.strictEqual(longCodeWrap.__aiBlockType, 'code');
assert(longCodeWrap.classList.contains('is-collapsible') && longCodeWrap.classList.contains('is-collapsed'), '超过 8 行的长代码块应默认收起');
longCodeWrap.__aiMoreBtn.onclick({ stopPropagation(){} });
assert(!longCodeWrap.classList.contains('is-collapsed'), '点击展开按钮后应展开代码块');
assert.strictEqual(ctx.aiSyncMarkdownBlocks(mdSeg, richMd.replace('line9', 'line9\nline10')), true);
assert(!longCodeWrap.classList.contains('is-collapsed'), '用户手动展开后，流式追加行不应重新强行折叠');

// 3. 验证刷新上游：空接入点提示 + inflight 防重 + 部分失败汇总提示
const aiSRef = vm.runInContext('aiS', ctx);
(async () => {
  aiSRef.cfgProfiles = [];
  await ctx.aiModelRefreshAll();
  assert(toasts.some(m => m.includes('aic.upstream_refresh_empty')), '无接入点应弹提示');

  toasts.length = 0;
  aiSRef.cfgProfiles = [
    { id: 'p_ok', name: '主端点', models: ['m1'] },
    { id: 'p_fail', name: '故障端点', models: [] }
  ];
  const [r1, r2] = await Promise.all([
    ctx.aiModelFetchUpstream('p_ok', true),
    ctx.aiModelFetchUpstream('p_ok', true)
  ]);
  assert.strictEqual(fetchCalls, 1, '并发同接入点应复用 inflight 请求');
  assert.strictEqual(r1.added, 1);
  assert.strictEqual(r2.total, 2);

  await ctx.aiModelRefreshAll();
  assert(toasts.some(m => m.includes('aic.upstream_refresh_partial') && m.includes('故障端点')), '部分失败应弹汇总提示并带失败端点名');
  console.log('AI_UX_NODE_OK');
})().catch(e => { console.error(e); process.exit(1); });
`

	cmd := exec.Command(nodeBin, "-e", harness)
	cmd.Env = append(cmd.Environ(),
		"CHAT_JS="+string(chatBytes),
		"CARDS_JS="+string(cardsBytes),
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("Node 行为验证失败: %v\n输出:\n%s", err, string(out))
	}
	if !strings.Contains(string(out), "AI_UX_NODE_OK") {
		t.Fatalf("Node 行为验证未输出成功标记:\n%s", string(out))
	}
}

// TestAIFlowPickerChildRouteRenderWithNode 守护 /ai 独立窗口「选择抓包条目」弹窗的渲染链路：
// 1. /ai 子路由按 childlibs.go 裁剪掉 detail_forms.js，但仍能正常加载公共基础层与表格渲染模块；
// 2. headerVal 定义在全窗必载的 core_icons_state.js，避免 flowIcon(f) 在 /ai 中抛出 ReferenceError 导致列表空白；
// 3. 在不加载 detail_forms.js 的 Node 沙箱中执行实时列表与历史批次加载，验证各类抓包条目均可渲染到 tbody。
func TestAIFlowPickerChildRouteRenderWithNode(t *testing.T) {
	indexHTML, err := uiFS.ReadFile("index.html")
	if err != nil {
		t.Fatalf("读取 index.html 失败: %v", err)
	}
	trimmedAI, ok := trimIndexForChildRoute(indexHTML, "/ai")
	if !ok {
		t.Fatal("期望 /ai 命中子路由裁剪")
	}
	aiHTML := string(trimmedAI)
	if strings.Contains(aiHTML, "/web/js/detail_forms.js") {
		t.Fatal("/ai 子路由应保持裁剪 detail_forms.js")
	}
	for _, wantScript := range []string{
		"/web/js/core_icons_state.js",
		"/web/js/flow_columns.js",
		"/web/js/flow_columns_ui.js",
		"/web/js/ai_chat_settings.js",
		"/web/js/ai_cards_tasks.js",
	} {
		if !strings.Contains(aiHTML, wantScript) {
			t.Fatalf("/ai 子路由缺少脚本 %s", wantScript)
		}
	}

	readJS := func(rel string) string {
		t.Helper()
		b, err := uiFS.ReadFile(rel)
		if err != nil {
			t.Fatalf("读取 %s 失败: %v", rel, err)
		}
		return string(b)
	}
	coreJS := readJS("web/js/core_icons_state.js")
	detailFormsJS := readJS("web/js/detail_forms.js")
	if !strings.Contains(coreJS, "function headerVal(") {
		t.Fatal("core_icons_state.js 必须声明公共工具函数 headerVal")
	}
	if strings.Contains(detailFormsJS, "function headerVal(") {
		t.Fatal("detail_forms.js 不应重复声明 headerVal")
	}

	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("本机未安装 node，跳过 JS 行为子测")
	}
	flowColsJS := readJS("web/js/flow_columns.js")
	flowColsUIJS := readJS("web/js/flow_columns_ui.js")
	chatJS := readJS("web/js/ai_chat_settings.js")
	cardsJS := readJS("web/js/ai_cards_tasks.js")

	harness := `
const assert = require('assert');
const vm = require('vm');

function makeEl(tag, id) {
  const el = {
    id: id || '',
    tagName: String(tag || 'div').toUpperCase(),
    _className: '',
    get className(){ return Array.from(this.classList._set).join(' '); },
    set className(v){ this._className = String(v || ''); this.classList._set = new Set(this._className.split(/\s+/).filter(Boolean)); },
    dataset: {},
    attrs: {},
    style: { setProperty(){} },
    children: [],
    childNodes: [],
    parentNode: null,
    hidden: false,
    disabled: false,
    value: '',
    clientWidth: 860,
    clientHeight: 420,
    scrollHeight: 420,
    scrollTop: 0,
    offsetWidth: 860,
    _text: '',
    _html: '',
    classList: {
      _set: new Set(),
      add(c){ String(c).split(/\s+/).filter(Boolean).forEach(x => this._set.add(x)); },
      remove(c){ String(c).split(/\s+/).filter(Boolean).forEach(x => this._set.delete(x)); },
      contains(c){ return this._set.has(c); },
      toggle(c, f){ if(f === undefined){ if(this._set.has(c)) this._set.delete(c); else this._set.add(c); } else if(f) this._set.add(c); else this._set.delete(c); }
    },
    setAttribute(k, v){ this.attrs[k] = String(v); },
    getAttribute(k){ return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
    removeAttribute(k){ delete this.attrs[k]; },
    addEventListener(){},
    removeEventListener(){},
    appendChild(ch){ ch.parentNode = this; this.children.push(ch); this.childNodes.push(ch); return ch; },
    querySelector(){ return null; },
    querySelectorAll(){ return []; },
    get textContent(){ return this._text; },
    set textContent(v){ this._text = String(v == null ? '' : v); },
    get innerHTML(){ return this._html; },
    set innerHTML(v){ this._html = String(v == null ? '' : v); if(this._html === '') { this.children = []; this.childNodes = []; } }
  };
  return el;
}

const domById = {
  aiFpList: makeEl('div', 'aiFpList'),
  aiFpTable: makeEl('table', 'aiFpTable'),
  aiFpBody: makeEl('tbody', 'aiFpBody'),
  aiFpEmpty: makeEl('div', 'aiFpEmpty'),
  aiFpSearch: makeEl('input', 'aiFpSearch'),
  aiFpCount: makeEl('span', 'aiFpCount'),
  aiFpOnlySel: makeEl('button', 'aiFpOnlySel'),
  aiFpClearSel: makeEl('button', 'aiFpClearSel'),
  aiFpMoreWrap: makeEl('div', 'aiFpMoreWrap'),
  aiFpMoreBtn: makeEl('button', 'aiFpMoreBtn'),
  aiFpBatchWrap: makeEl('div', 'aiFpBatchWrap'),
  aiFpBatch: makeEl('select', 'aiFpBatch'),
  aiFpTabs: makeEl('div', 'aiFpTabs'),
  aiFlowPickOverlay: makeEl('div', 'aiFlowPickOverlay'),
  aiFlowPickDlg: makeEl('div', 'aiFlowPickDlg'),
};

const liveFlows = [
  { id: 'f-101', method: 'GET', statusCode: 200, url: 'https://api.example.com/v1/orders', host: 'api.example.com', respContentType: 'application/json', durationMs: 42, totalSize: 1280, reqStartMs: 1700000000000 },
  { id: 'f-102', method: 'POST', statusCode: 500, url: 'https://api.example.com/v1/submit', host: 'api.example.com', respContentType: 'text/plain', durationMs: 135, totalSize: 512, reqStartMs: 1700000001000, replay: true },
  { id: 'f-103', method: 'CONNECT', statusCode: 200, url: 'https://tunnel.example.com:443', host: 'tunnel.example.com', tunnel: true, durationMs: 12, reqStartMs: 1700000002000 },
  { id: 'f-104', method: 'GET', statusCode: 101, url: 'wss://ws.example.com/chat', host: 'ws.example.com', isWebSocket: true, durationMs: 8, reqStartMs: 1700000003000 },
  { id: 'f-105', method: 'GET', statusCode: 0, url: 'https://slow.example.com/pending', host: 'slow.example.com', pending: true, reqStartMs: 1700000004000 },
  { id: 'f-106', method: 'GET', statusCode: 0, url: 'https://err.example.com/fail', host: 'err.example.com', error: 'dial tcp timeout', reqStartMs: 1700000005000 }
];

const histFlows = [
  { id: 'f-9', method: 'GET', statusCode: 200, url: 'https://hist.example.com/item', host: 'hist.example.com', respContentType: 'text/html', durationMs: 25, totalSize: 2048, reqStartMs: 1699990000000 }
];

const tFn = (k, p) => p ? k + ':' + JSON.stringify(p) : k;
const ctx = {
  console, setTimeout, clearTimeout, setInterval, clearInterval, Promise, Set, Map, Array, Object, Math, Date, Number, String, Error, URL, URLSearchParams,
  location: { protocol: 'http:', port: '9001', origin: 'http://127.0.0.1:9001', pathname: '/ai', search: '' },
  QI18N: { t: tFn },
  t: tFn,
  toast: () => {},
  requestAnimationFrame: null,
  cancelAnimationFrame: () => {},
  performance: { now: () => 1000 },
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  fetch: async (url) => {
    const s = String(url || '');
    if(s.includes('/api/flows?lite=1')){
      return { ok: true, status: 200, json: async () => liveFlows };
    }
    if(s.includes('/api/history/batches')){
      return { ok: true, status: 200, json: async () => ({ batches: [{ id: 'b-1', name: '批次1', count: 1 }] }) };
    }
    if(s.includes('/api/history/batch/b-1')){
      return { ok: true, status: 200, json: async () => ({ flows: histFlows, total: 1, offset: 0, hasMore: false }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  },
  window: { addEventListener(){}, matchMedia: () => ({ matches: false }) },
  document: {
    readyState: 'complete',
    body: { classList: { contains: () => false, add(){}, remove(){} }, dataset: {} },
    createElement: tag => makeEl(tag),
    addEventListener(){},
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: id => domById[id] || null
  }
};
ctx.window.document = ctx.document;
ctx.window.QI18N = ctx.QI18N;
ctx.window.t = tFn;

vm.createContext(ctx);
vm.runInContext(process.env.CORE_JS, ctx);
vm.runInContext(process.env.FLOW_COLS_JS, ctx);
vm.runInContext(process.env.FLOW_COLS_UI_JS, ctx);
vm.runInContext(process.env.CHAT_JS, ctx);
vm.runInContext(process.env.CARDS_JS, ctx);

(async () => {
  assert.strictEqual(typeof ctx.headerVal, 'function', 'headerVal 必须在基础层可用');
  await ctx.aiFpLoadLive();
  assert.strictEqual(domById.aiFpEmpty.hidden, true, '实时列表有数据时不应显示空态');
  const liveHTML = domById.aiFpBody.innerHTML;
  assert(liveHTML.includes('data-fp-key="f-101"'), '应渲染普通 JSON HTTP 条目');
  assert(liveHTML.includes('data-fp-key="f-102"') && liveHTML.includes('rp-mark'), '应渲染重放 500 条目');
  assert(liveHTML.includes('data-fp-key="f-103"'), '应渲染 CONNECT 隧道条目');
  assert(liveHTML.includes('data-fp-key="f-104"'), '应渲染 WebSocket 条目');
  assert(liveHTML.includes('data-fp-key="f-105"'), '应渲染进行中条目');
  assert(liveHTML.includes('data-fp-key="f-106"'), '应渲染错误条目');

  ctx.aiFpSetTab('history', { animate: false });
  // 等待 aiFpLoadHistoryBatches 异步完成
  await ctx.aiFpLoadHistoryBatches();
  assert.strictEqual(domById.aiFpEmpty.hidden, true, '历史批次有数据时不应显示空态');
  assert(domById.aiFpBody.innerHTML.includes('https://hist.example.com/item'), '应渲染历史批次条目');
  console.log('AI_FLOW_PICKER_NODE_OK');
})().catch(e => { console.error(e); process.exit(1); });
`

	cmd := exec.Command(nodeBin, "-e", harness)
	cmd.Env = append(cmd.Environ(),
		"CORE_JS="+coreJS,
		"FLOW_COLS_JS="+flowColsJS,
		"FLOW_COLS_UI_JS="+flowColsUIJS,
		"CHAT_JS="+chatJS,
		"CARDS_JS="+cardsJS,
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("Node 抓包条目选择器验证失败: %v\n输出:\n%s", err, string(out))
	}
	if !strings.Contains(string(out), "AI_FLOW_PICKER_NODE_OK") {
		t.Fatalf("Node 抓包条目选择器验证未输出成功标记:\n%s", string(out))
	}
}

// TestLayerModalLockAndWheelRegressionWithNode 在 Node 沙箱中真实运行 layer.js + confirm.js +
// AI 浮层/弹窗代码，验证以下 5 条模态锁与滚轮交互不变量：
// 1. 从 #aiCtxList 点击打开「选择抓包条目」弹窗后，立即收起 #aiCtxList 并解除 #aiPage 的 pointer-events:none；
// 2. 在 #aiModelPop 打开状态下弹出 #cfmDlg 时，确认框不被 lockContent 锁死，点击/滚轮不误关模型浮层，Esc 优先关闭确认框；
// 3. QMOTION.closedByState 识别 .thdev-pop（.on）与 .ai-trigpop（hidden），退场过渡期不再误锁底层；
// 4. #aiTriggerPop 进入 LAYER 栈后经键盘路径 closePop() 立刻同步解锁；
// 5. #aiPromptDlg 在侧栏右键菜单打开时拉起，自动收起菜单并解锁 #aiPage。
func TestLayerModalLockAndWheelRegressionWithNode(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("本机未安装 node，跳过 JS 行为子测")
	}
	readJS := func(rel string) string {
		t.Helper()
		b, err := uiFS.ReadFile(rel)
		if err != nil {
			t.Fatalf("读取 %s 失败: %v", rel, err)
		}
		return string(b)
	}
	layerJS := readJS("web/js/layer.js")
	confirmJS := readJS("web/js/confirm.js")
	chatJS := readJS("web/js/ai_chat_settings.js")
	cardsJS := readJS("web/js/ai_cards_tasks.js")
	sidebarJS := readJS("web/js/ai_sidebar.js")
	inputJS := readJS("web/js/ai_input_skills.js")

	harness := `
const assert = require('assert');
const vm = require('vm');

function makeEl(tag, id, cls) {
  const el = {
    nodeType: 1,
    id: id || '',
    tagName: String(tag || 'div').toUpperCase(),
    _hidden: false,
    attrs: {},
    dataset: {},
    style: { pointerEvents: '', setProperty(){} },
    children: [],
    parentNode: null,
    value: '',
    clientHeight: 420,
    scrollTop: 0,
    offsetWidth: 400,
    _text: '',
    _html: '',
    classList: {
      _set: new Set(String(cls || '').split(/\s+/).filter(Boolean)),
      add(c){ String(c).split(/\s+/).filter(Boolean).forEach(x => this._set.add(x)); },
      remove(c){ String(c).split(/\s+/).filter(Boolean).forEach(x => this._set.delete(x)); },
      contains(c){ return this._set.has(c); },
      toggle(c, f){ if(f === undefined){ if(this._set.has(c)) this._set.delete(c); else this._set.add(c); } else if(f) this._set.add(c); else this._set.delete(c); }
    },
    get className(){ return Array.from(this.classList._set).join(' '); },
    set className(v){ this.classList._set = new Set(String(v || '').split(/\s+/).filter(Boolean)); },
    get hidden(){ return this._hidden; },
    set hidden(v){
      this._hidden = !!v;
      if(this._hidden) this.attrs.hidden = '';
      else delete this.attrs.hidden;
    },
    hasAttribute(k){ return k === 'hidden' ? this._hidden : Object.prototype.hasOwnProperty.call(this.attrs, k); },
    setAttribute(k, v){ if(k === 'hidden') this.hidden = true; else this.attrs[k] = String(v); },
    getAttribute(k){ return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
    removeAttribute(k){ if(k === 'hidden') this.hidden = false; else delete this.attrs[k]; },
    addEventListener(){},
    removeEventListener(){},
    focus(){},
    select(){},
    click(){ if(typeof this.onclick === 'function') this.onclick({ stopPropagation(){}, preventDefault(){} }); },
    appendChild(ch){ ch.parentNode = this; this.children.push(ch); return ch; },
    contains(n){
      if(!n) return false;
      if(n === this) return true;
      return this.children.some(c => c.contains && c.contains(n));
    },
    getClientRects(){
      if(this._hidden) return [];
      if(this._rectOnShowOnly && !this.classList.contains('show') && !this.classList.contains('on')) return [];
      return [{ width: 320, height: 240 }];
    },
    querySelector(){ return null; },
    querySelectorAll(){ return []; },
    get textContent(){ return this._text; },
    set textContent(v){ this._text = String(v == null ? '' : v); },
    get innerHTML(){ return this._html; },
    set innerHTML(v){ this._html = String(v == null ? '' : v); }
  };
  return el;
}

const docListeners = { capture: {}, bubble: {} };
const winListeners = { capture: {}, bubble: {} };
function regEv(store, ev, fn, opt){
  const cap = typeof opt === 'boolean' ? opt : !!(opt && opt.capture);
  const bucket = cap ? store.capture : store.bubble;
  (bucket[ev] = bucket[ev] || []).push(fn);
}
function fireEv(store, ev, e){
  for(const fn of (store.capture[ev] || [])) fn(e);
  for(const fn of (store.bubble[ev] || [])) fn(e);
}

const aiPage = makeEl('div', 'aiPage');
const aiCtxBtn = makeEl('button', 'aiCtxBtn');
const aiCtxList = makeEl('div', 'aiCtxList', 'ai-ctxlist'); aiCtxList.hidden = true;
const aiCtxPick = makeEl('button', 'aiCtxPick'); aiCtxList.appendChild(aiCtxPick);
const aiModelBtn = makeEl('button', 'aiModelBtn');
const aiModelPop = makeEl('div', 'aiModelPop', 'ai-modelpop'); aiModelPop.hidden = true;
const aiModelSearch = makeEl('input', 'aiModelSearch'); aiModelPop.appendChild(aiModelSearch);
const aiModelBody = makeEl('div', 'aiModelBody'); aiModelPop.appendChild(aiModelBody);
const aiPlusBtn = makeEl('button', 'aiPlusBtn');
const aiPlusMenu = makeEl('div', 'aiPlusMenu', 'ai-plusmenu'); aiPlusMenu.hidden = true;
const aiInput = makeEl('textarea', 'aiInput');
const aiTriggerPop = makeEl('div', 'aiTriggerPop', 'ai-trigpop'); aiTriggerPop.hidden = true;
const aiTrigBody = makeEl('div', 'aiTrigBody'); aiTriggerPop.appendChild(aiTrigBody);
const aiFlowPickOverlay = makeEl('div', 'aiFlowPickOverlay', 'overlay'); aiFlowPickOverlay._rectOnShowOnly = true;
const aiFlowPickDlg = makeEl('div', 'aiFlowPickDlg', 'rpd'); aiFlowPickDlg._rectOnShowOnly = true;
const aiFpList = makeEl('div', 'aiFpList'); aiFlowPickDlg.appendChild(aiFpList);
const aiFpBody = makeEl('tbody', 'aiFpBody'); aiFpList.appendChild(aiFpBody);
const aiFpEmpty = makeEl('div', 'aiFpEmpty'); aiFpList.appendChild(aiFpEmpty);
const aiFpSearch = makeEl('input', 'aiFpSearch'); aiFlowPickDlg.appendChild(aiFpSearch);
const aiFpCount = makeEl('span', 'aiFpCount'); aiFlowPickDlg.appendChild(aiFpCount);
const aiFpTabs = makeEl('div', 'aiFpTabs'); aiFlowPickDlg.appendChild(aiFpTabs);
const aiSbMenu = makeEl('div', 'aiSbMenu', 'cmenu'); aiSbMenu._rectOnShowOnly = true;
const aiSbSubMenu = makeEl('div', 'aiSbSubMenu', 'cmenu'); aiSbSubMenu._rectOnShowOnly = true;
const aiPromptOverlay = makeEl('div', 'aiPromptOverlay', 'overlay'); aiPromptOverlay._rectOnShowOnly = true;
const aiPromptDlg = makeEl('div', 'aiPromptDlg', 'rpd'); aiPromptDlg._rectOnShowOnly = true;
const aiPromptTitle = makeEl('span', 'aiPromptTitle'); aiPromptDlg.appendChild(aiPromptTitle);
const aiPromptInput = makeEl('input', 'aiPromptInput'); aiPromptDlg.appendChild(aiPromptInput);
const aiPromptErr = makeEl('div', 'aiPromptErr'); aiPromptDlg.appendChild(aiPromptErr);
const aiPromptOk = makeEl('button', 'aiPromptOk'); aiPromptDlg.appendChild(aiPromptOk);
const aiPromptCancel = makeEl('button', 'aiPromptCancel'); aiPromptDlg.appendChild(aiPromptCancel);

aiPage.appendChild(aiCtxBtn);
aiPage.appendChild(aiCtxList);
aiPage.appendChild(aiModelBtn);
aiPage.appendChild(aiModelPop);
aiPage.appendChild(aiPlusBtn);
aiPage.appendChild(aiPlusMenu);
aiPage.appendChild(aiInput);
aiPage.appendChild(aiTriggerPop);
aiPage.appendChild(aiFlowPickOverlay);
aiPage.appendChild(aiFlowPickDlg);
aiPage.appendChild(aiPromptOverlay);
aiPage.appendChild(aiPromptDlg);

const cfmOverlay = makeEl('div', 'cfmOverlay', 'overlay'); cfmOverlay._rectOnShowOnly = true;
const cfmDlg = makeEl('div', 'cfmDlg', 'rpd'); cfmDlg._rectOnShowOnly = true;
const cfmText = makeEl('div', 'cfmText'); cfmDlg.appendChild(cfmText);
const cfmOk = makeEl('button', 'cfmOk'); cfmDlg.appendChild(cfmOk);
const cfmCancel = makeEl('button', 'cfmCancel'); cfmDlg.appendChild(cfmCancel);
const cfmAlt = makeEl('button', 'cfmAlt'); cfmDlg.appendChild(cfmAlt);

const thDevPop = makeEl('div', 'thDevPop', 'thdev-pop');

const body = makeEl('body');
body.appendChild(aiPage);
body.appendChild(aiSbMenu);
body.appendChild(aiSbSubMenu);
body.appendChild(cfmOverlay);
body.appendChild(cfmDlg);
body.appendChild(thDevPop);

const byId = {
  aiPage, aiCtxBtn, aiCtxList, aiCtxPick, aiModelBtn, aiModelPop, aiModelSearch, aiModelBody,
  aiPlusBtn, aiPlusMenu, aiInput, aiTriggerPop, aiTrigBody, aiFlowPickOverlay, aiFlowPickDlg,
  aiFpList, aiFpBody, aiFpEmpty, aiFpSearch, aiFpCount, aiFpTabs, aiSbMenu, aiSbSubMenu,
  aiPromptOverlay, aiPromptDlg, aiPromptTitle, aiPromptInput, aiPromptErr, aiPromptOk, aiPromptCancel,
  cfmOverlay, cfmDlg, cfmText, cfmOk, cfmCancel, cfmAlt, thDevPop
};

const tFn = (k, p) => p ? k + ':' + JSON.stringify(p) : k;
const ctx = {
  console, setTimeout, clearTimeout, setInterval, clearInterval, Promise, Set, Map, WeakMap, Array, Object, Math, Date, Number, String, Error,
  CORE: 'http://127.0.0.1:9001',
  AI_WIN: true,
  QI18N: { t: tFn },
  t: tFn,
  $: sel => (sel && sel[0] === '#') ? (byId[sel.slice(1)] || null) : null,
  qEsc: s => String(s == null ? '' : s),
  qSvg: name => '<svg data-ico="' + name + '"></svg>',
  qSetIcon: () => {},
  qhl: code => String(code == null ? '' : code),
  qCopyText: () => Promise.resolve(true),
  toast: () => {},
  requestAnimationFrame: null,
  cancelAnimationFrame: () => {},
  performance: { now: () => 1000 },
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  fetch: async () => ({ ok: true, status: 200, json: async () => [] }),
  document: {
    readyState: 'complete',
    body,
    createElement: tag => makeEl(tag),
    getElementById: id => byId[id] || null,
    querySelector: sel => (sel && sel[0] === '#') ? (byId[sel.slice(1)] || null) : null,
    querySelectorAll: () => [],
    addEventListener: (ev, fn, opt) => regEv(docListeners, ev, fn, opt),
    removeEventListener(){},
    hasFocus: () => true
  },
  window: {
    innerWidth: 1280,
    innerHeight: 720,
    CSS: { supports: () => true },
    addEventListener: (ev, fn, opt) => regEv(winListeners, ev, fn, opt),
    removeEventListener(){},
    matchMedia: () => ({ matches: false })
  }
};
ctx.window.document = ctx.document;
ctx.window.QI18N = ctx.QI18N;
ctx.window.t = tFn;

vm.createContext(ctx);
vm.runInContext(process.env.LAYER_JS, ctx);
ctx.window.LAYER = ctx.LAYER;
ctx.window.QMOTION = ctx.QMOTION;
vm.runInContext(process.env.CONFIRM_JS, ctx);
vm.runInContext(process.env.CHAT_JS, ctx);
vm.runInContext(process.env.CARDS_JS, ctx);
vm.runInContext(process.env.SIDEBAR_JS, ctx);
vm.runInContext(process.env.INPUT_JS, ctx);

(async () => {
  // 1. 展开 #aiCtxList 后打开 #aiFlowPickDlg：必须关闭 #aiCtxList 并解锁 #aiPage（滚轮首帧即生效）
  ctx.aiCtxToggle(true);
  assert.strictEqual(ctx.LAYER.locked(), true, '展开 #aiCtxList 后应进入 LAYER 锁定');
  assert.strictEqual(aiPage.style.pointerEvents, 'none', '锁定期间 #aiPage 为 pointer-events:none');
  ctx.aiOpenFlowPicker();
  assert.strictEqual(aiCtxList.hidden, true, '打开抓包选择器时应同步收起 #aiCtxList');
  assert.strictEqual(ctx.LAYER.locked(), false, '打开抓包选择器后必须解除 LAYER 模态锁');
  assert.strictEqual(aiPage.style.pointerEvents, '', '解除锁定后 #aiPage.style.pointerEvents 必须复位为空');
  ctx.aiCloseFlowPicker();

  // 2. #aiModelPop 上叠加 #cfmDlg：确认框豁免 pointer-events:none、交互不误关底层、Esc 优先关确认框
  ctx.aiModelPopOpen(true);
  assert.strictEqual(ctx.LAYER.locked(), true);
  assert.strictEqual(cfmDlg.style.pointerEvents, '', '#cfmDlg 不得被 LAYER 锁为 pointer-events:none');
  assert.strictEqual(cfmOverlay.style.pointerEvents, '', '#cfmOverlay 不得被 LAYER 锁为 pointer-events:none');
  const pCfm1 = ctx.openConfirm({ text: '确认添加全部模型？' });
  assert.strictEqual(cfmDlg.classList.contains('show'), true);
  // 在确认框内滚轮 + 滚动不应关闭底层 #aiModelPop
  fireEv(winListeners, 'wheel', { target: cfmText, composedPath: () => [cfmText, cfmDlg] });
  fireEv(winListeners, 'scroll', { target: cfmText, composedPath: () => [cfmText, cfmDlg] });
  assert.strictEqual(aiModelPop.hidden, false, '确认框内滚轮/滚动不得误关底层 #aiModelPop');
  // 点击确认框确定按钮：pointerdown 不触发 outside 关闭底层，也不吞掉 click
  const pdEv = { target: cfmOk, button: 0, composedPath: () => [cfmOk, cfmDlg] };
  fireEv(docListeners, 'pointerdown', pdEv);
  let clickSwallowed = false;
  fireEv(docListeners, 'click', {
    target: cfmOk,
    preventDefault(){ clickSwallowed = true; },
    stopPropagation(){ clickSwallowed = true; },
    stopImmediatePropagation(){ clickSwallowed = true; }
  });
  assert.strictEqual(clickSwallowed, false, '确认框内点击不得被 LAYER 吞掉');
  assert.strictEqual(aiModelPop.hidden, false, '确认框内点击后底层 #aiModelPop 仍应保持打开');
  cfmOk.click();
  assert.strictEqual(await pCfm1, true);

  // 再弹确认框测试 Esc：应优先关闭 #cfmDlg 而保留 #aiModelPop
  const pCfm2 = ctx.openConfirm({ text: '再次确认？' });
  let escPrevented = false;
  fireEv(docListeners, 'keydown', {
    key: 'Escape',
    defaultPrevented: false,
    preventDefault(){ this.defaultPrevented = true; escPrevented = true; },
    stopImmediatePropagation(){}
  });
  assert.strictEqual(escPrevented, true, 'Esc 应被顶层 #cfmDlg 消费');
  assert.strictEqual(await pCfm2, false, 'Esc 应按取消关闭 #cfmDlg');
  assert.strictEqual(aiModelPop.hidden, false, 'Esc 关掉确认框后底层 #aiModelPop 仍应保持打开');
  ctx.aiModelPopOpen(false);
  assert.strictEqual(ctx.LAYER.locked(), false);

  // 3. QMOTION.closedByState 对 .thdev-pop 与 .ai-trigpop 的退场态判定
  assert.strictEqual(ctx.QMOTION.closedByState(thDevPop), true, '.thdev-pop 无 .on 时应判已关闭');
  thDevPop.classList.add('on');
  assert.strictEqual(ctx.QMOTION.closedByState(thDevPop), false, '.thdev-pop 带 .on 时应判打开');
  thDevPop.classList.remove('on');
  assert.strictEqual(ctx.QMOTION.closedByState(aiTriggerPop), true, '.ai-trigpop 带 hidden 时应判已关闭');

  // 4. #aiTriggerPop 进入 LAYER 栈后经键盘路径 closePop() 立刻解锁
  aiTriggerPop.hidden = false;
  ctx.LAYER.reg({ id: 'aiTriggerPop', els: [() => aiTriggerPop], anchors: [() => aiInput], close: () => { aiTriggerPop.hidden = true; } });
  ctx.LAYER.sync();
  assert.strictEqual(ctx.LAYER.locked(), true);
  ctx.window.AIINPUT.closePop();
  assert.strictEqual(aiTriggerPop.hidden, true);
  assert.strictEqual(ctx.LAYER.locked(), false, 'aiTriggerPop.closePop() 后必须立刻解锁 LAYER');

  // 5. 侧栏右键菜单打开状态下弹出 #aiPromptDlg：自动收起菜单并解锁 #aiPage
  aiSbMenu.classList.add('show');
  ctx.LAYER.reg({ id: 'aiSbMenu', els: [() => aiSbMenu, () => aiSbSubMenu], close: () => { aiSbMenu.classList.remove('show'); } });
  ctx.LAYER.sync();
  assert.strictEqual(ctx.LAYER.locked(), true);
  const pPrompt = ctx.window.AISIDEBAR.openPromptDialog({ title: '重命名' });
  assert.strictEqual(aiSbMenu.classList.contains('show'), false, '打开 #aiPromptDlg 时应自动收起侧栏菜单');
  assert.strictEqual(ctx.LAYER.locked(), false, '打开 #aiPromptDlg 后必须解除 LAYER 锁定');
  aiPromptCancel.click();
  assert.strictEqual(await pPrompt, null);

  console.log('LAYER_MODAL_LOCK_NODE_OK');
})().catch(e => { console.error(e); process.exit(1); });
`

	cmd := exec.Command(nodeBin, "-e", harness)
	cmd.Env = append(cmd.Environ(),
		"LAYER_JS="+layerJS,
		"CONFIRM_JS="+confirmJS,
		"CHAT_JS="+chatJS,
		"CARDS_JS="+cardsJS,
		"SIDEBAR_JS="+sidebarJS,
		"INPUT_JS="+inputJS,
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("Node LAYER 模态锁与滚轮回归验证失败: %v\n输出:\n%s", err, string(out))
	}
	if !strings.Contains(string(out), "LAYER_MODAL_LOCK_NODE_OK") {
		t.Fatalf("Node LAYER 模态锁与滚轮回归验证未输出成功标记:\n%s", string(out))
	}
}
