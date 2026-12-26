package uisrv

import (
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func TestConsoleLogView_ContractAndStyling(t *testing.T) {
	tabsJS := string(embedOf(t, "web/js/detail_body_tabs.js"))
	formsJS := string(embedOf(t, "web/js/detail_forms.js"))
	scriptsJS := string(embedOf(t, "web/js/rules_scripts.js"))
	detailCSS := string(embedOf(t, "web/css/detail_rules.css"))
	scriptsCSS := string(embedOf(t, "web/css/rules_scripts.css"))
	renderJS := string(embedOf(t, "web/js/detail_render.js"))
	toastJS := string(embedOf(t, "web/js/toast_search_save.js"))
	indexHTML := embedOf(t, "index.html")

	// 1. detail_body_tabs.js & detail_rules.css must be present on /, /detail, and /scriptedit.
	for _, route := range []string{"/detail", "/scriptedit"} {
		trimmed, ok := trimIndexForChildRoute(indexHTML, route)
		if !ok {
			t.Fatalf("trimIndexForChildRoute(%q) returned ok=false", route)
		}
		html := string(trimmed)
		if !strings.Contains(html, `/web/js/detail_body_tabs.js`) {
			t.Fatalf("route %s missing detail_body_tabs.js", route)
		}
		if !strings.Contains(html, `/web/css/detail_rules.css`) {
			t.Fatalf("route %s missing detail_rules.css", route)
		}
	}

	// 2. Shared QKVOverlay & QConsoleLogView module & consumers.
	if !strings.Contains(tabsJS, "window.QKVOverlay = (function(){") {
		t.Fatalf("detail_body_tabs.js must define window.QKVOverlay so /, /detail, and /scriptedit share it")
	}
	if strings.Contains(formsJS, "window.QKVOverlay = (function(){") {
		t.Fatalf("detail_forms.js must not duplicate window.QKVOverlay definition")
	}
	for _, must := range []string{
		"window.QConsoleLogView",
		"normalizeLogEntries",
		"splitLogSegments",
		"renderLogsHTML",
		"window.QConsoleLogView.renderLogsHTML(e.logs, { source: ruleName })",
		"defaultPretty: true",
	} {
		if !strings.Contains(tabsJS, must) {
			t.Fatalf("detail_body_tabs.js missing %q", must)
		}
	}
	for _, forbid := range []string{"qclog-jt-toggle", "qclog-jt-children", "qclog-jt-view"} {
		if strings.Contains(tabsJS, forbid) {
			t.Fatalf("detail_body_tabs.js must not contain inline JSON tree marker %q", forbid)
		}
	}
	if strings.Count(scriptsJS, "QConsoleLogView.renderLogsHTML") < 2 {
		t.Fatalf("rules_scripts.js must use QConsoleLogView.renderLogsHTML for both live console and dry-run logs")
	}
	for _, must := range []string{"#qsRoot .qs-log-console", "#qsRoot .qs-dr-console"} {
		if !strings.Contains(scriptsCSS, must) {
			t.Fatalf("rules_scripts.css missing %q", must)
		}
	}

	// 3. Ctrl+F skip selectors in both detail_render.js and toast_search_save.js.
	for _, skip := range []string{".qclog-ico", ".qclog-jt-copy"} {
		if !strings.Contains(renderJS, skip) {
			t.Fatalf("detail_render.js missing Ctrl+F skip selector %q", skip)
		}
		if !strings.Contains(toastJS, skip) {
			t.Fatalf("toast_search_save.js missing Ctrl+F skip selector %q", skip)
		}
	}

	// 4. CSS tokens only in .qclog-* section (no hardcoded hex/rgb/hsl colors, no --accent-text flood on lvl-info).
	secIdx := strings.Index(detailCSS, ".qclog-list{")
	if secIdx < 0 {
		t.Fatalf("detail_rules.css missing .qclog-list block")
	}
	qclogCSS := detailCSS[secIdx:]
	if endIdx := strings.Index(qclogCSS, ".qsc-err-box{"); endIdx > 0 {
		qclogCSS = qclogCSS[:endIdx]
	}
	hardcodedColorRe := regexp.MustCompile(`(?i)(#[0-9a-f]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\()`)
	if m := hardcodedColorRe.FindString(qclogCSS); m != "" {
		t.Fatalf("detail_rules.css .qclog-* must not hardcode color %q; use theme CSS variables", m)
	}
	for _, tok := range []string{
		"--hl-attr", "--hl-string", "--hl-number", "--hl-literal", "--hl-punctuation",
		"--warn-bg", "--err-bg", "--divider",
	} {
		if !strings.Contains(qclogCSS, tok) {
			t.Fatalf("detail_rules.css .qclog-* missing expected token %q", tok)
		}
	}
	if strings.Contains(qclogCSS, "--accent-text") {
		t.Fatalf("detail_rules.css .qclog-* must not flood info/log text with --accent-text")
	}
}

func TestConsoleLogView_JSBehavior(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not available in PATH")
	}
	jsPath, err := filepath.Abs(filepath.Join("web", "js", "detail_body_tabs.js"))
	if err != nil {
		t.Fatalf("Abs: %v", err)
	}

	script := `
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');
const eq = (a, b, msg) => assert.strictEqual(JSON.stringify(a), JSON.stringify(b), msg);

class El {
  constructor(tag, parent) {
    this.tagName = String(tag || 'DIV').toUpperCase();
    this.children = [];
    this.parentElement = parent || null;
    this.attrs = {};
    this._classSet = new Set();
    this._text = '';
    this._html = '';
    this.isConnected = true;
    this.classList = {
      add: (...cs) => cs.forEach(c => c && this._classSet.add(c)),
      remove: (...cs) => cs.forEach(c => this._classSet.delete(c)),
      contains: (c) => this._classSet.has(c),
      toggle: (c, force) => {
        const has = this._classSet.has(c);
        const next = force === undefined ? !has : !!force;
        if (next) this._classSet.add(c); else this._classSet.delete(c);
        return next;
      }
    };
  }
  set className(v) { this._classSet = new Set(String(v || '').split(/\s+/).filter(Boolean)); }
  get className() { return Array.from(this._classSet).join(' '); }
  set textContent(v) { this._text = String(v); }
  get textContent() { return this._text; }
  set innerHTML(v) { this._html = String(v); }
  get innerHTML() { return this._html; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] !== undefined ? this.attrs[k] : null; }
  appendChild(child) {
    if (child && child._isFrag) {
      child.children.forEach(c => { c.parentElement = this; this.children.push(c); });
      return child;
    }
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  remove() {
    if (this.parentElement) {
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
    }
    this.isConnected = false;
  }
  matches(sel) {
    return sel.split(',').some(s => {
      s = s.trim();
      const attrM = s.match(/^(\.[a-z0-9_-]+)\[([a-z0-9_-]+)\]$/i);
      if (attrM) return this.classList.contains(attrM[1].slice(1)) && this.getAttribute(attrM[2]) !== null;
      if (s.startsWith('.')) return this.classList.contains(s.slice(1));
      return false;
    });
  }
  closest(sel) {
    let cur = this;
    while (cur) {
      if (cur.matches(sel)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
}

const listeners = {};
const copied = [];
const kvCalls = [];
let selectionText = '';
const sandbox = {
  window: {},
  document: {
    addEventListener: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); },
    createElement: (tag) => new El(tag),
    createDocumentFragment: () => ({ _isFrag: true, children: [], appendChild(c){ this.children.push(c); return c; } })
  },
  getSelection: () => selectionText,
  QKVOverlay: {
    openReadonly: (el, text, opts) => { kvCalls.push({ el, text, opts }); },
    isOpen: () => false,
    anchor: () => null,
    close: () => {}
  },
  qEsc: (s) => String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;'),
  qSvg: (id, cls) => '<svg class="' + (cls || '') + '" data-ic="' + id + '"></svg>',
  qCopyText: (txt) => { copied.push(txt); return Promise.resolve(true); },
  QI18N: { t: (k, p) => k === 'aic.show_more_n' ? ('Show more (' + p.n + ' more)') : k },
  setTimeout, clearTimeout
};
sandbox.window = sandbox;
sandbox.window.getSelection = sandbox.getSelection;
sandbox.esc = sandbox.qEsc;

const src = fs.readFileSync(process.argv[1], 'utf8');
const start = src.indexOf('window.QConsoleLogView = (function(){');
const end = src.indexOf('function formatScriptLogBlockCopy(');
assert(start > 0 && end > start);
vm.runInNewContext(src.slice(start, end), sandbox);

const Q = sandbox.window.QConsoleLogView;
eq(Q.parseLogLevel('[INFO] hi'), { level: 'info', text: 'hi' });
eq(Q.parseLogLevel('[WARNING] w'), { level: 'warn', text: 'w' });
eq(Q.parseLogLevel('[STDERR] e'), { level: 'err', text: 'e' });
eq(Q.parseLogLevel('[DEBUG] d'), { level: 'debug', text: 'd' });
eq(Q.parseLogLevel('raw'), { level: 'log', text: 'raw' });

// Legacy multi-line JSON merge (including closing line trailing text)
const legacy = [
  '[INFO] header line',
  '[INFO] {',
  '[INFO]   "args": {},',
  '[INFO]   "msg": "keep } brace"',
  '[INFO] }',
  '[INFO] next'
];
const norm = Q.normalizeLogEntries(legacy);
assert.strictEqual(norm.length, 3);
eq(JSON.parse(norm[1].text), { args: {}, msg: 'keep } brace' });

// Mixed text + JSON
const segs = Q.splitLogSegments('patched JSON response for 1 http://httpbin.org/get\n{\n  "args": {},\n  "method": "GET"\n}');
assert.strictEqual(segs.length, 2);
assert.strictEqual(segs[0].type, 'text');
assert.strictEqual(segs[1].type, 'json');
eq(segs[1].value, { args: {}, method: 'GET' });

// Single-line syntax-highlighted JSON preview (no inline tree) + copy + direct QKVOverlay open
const sampleObj = { headers: { 'User-Agent': 'curl/8.7.1' }, items: [{ name: 'alpha' }], ok: true };
const html = Q.renderLogsHTML(['[INFO] ' + JSON.stringify(sampleObj)], { source: 'Any' });
assert(!html.includes('[INFO]'));
assert(!html.includes('qclog-jt-toggle'));
assert(!html.includes('qclog-jt-view'));
assert(!html.includes('qclog-jt-children'));
assert(html.includes('qclog-jt-preview'));
assert(html.includes('qclog-jt-copy'));
const id = html.match(/data-qclog-jt="(\d+)"/)[1];

const listEl = new El('div');
listEl.className = 'qclog-list';
listEl.setAttribute('data-qclog-src', 'Any');
const rowEl = new El('div', listEl);
rowEl.className = 'qclog-row lvl-info';
rowEl.setAttribute('data-qclog-lvl', 'info');
listEl.appendChild(rowEl);
const rootEl = new El('div', rowEl);
rootEl.className = 'qclog-jt is-block';
rootEl.setAttribute('data-qclog-jt', id);
rowEl.appendChild(rootEl);
const headEl = new El('div', rootEl);
headEl.className = 'qclog-jt-head';
rootEl.appendChild(headEl);
const cpBtn = new El('button', headEl);
cpBtn.className = 'qclog-jt-copy';
headEl.appendChild(cpBtn);

// 1) Copy button copies pretty JSON WITHOUT opening QKVOverlay
kvCalls.length = 0;
copied.length = 0;
listeners.click[0]({ target: cpBtn, preventDefault(){}, stopPropagation(){} });
eq(JSON.parse(copied[0]), sampleObj);
assert.strictEqual(kvCalls.length, 0);

// 2) Clicking JSON preview head opens QKVOverlay directly with defaultPretty: true and appends NO children
kvCalls.length = 0;
listeners.click[0]({ target: headEl, preventDefault(){}, stopPropagation(){} });
assert.strictEqual(rootEl.children.length, 1);
assert.strictEqual(kvCalls.length, 1);
assert.strictEqual(kvCalls[0].opts.title, 'Any · JSON');
assert.strictEqual(kvCalls[0].opts.defaultPretty, true);
eq(JSON.parse(kvCalls[0].text), sampleObj);

// 3) Keyboard Enter and Space on .qclog-jt-head open QKVOverlay
kvCalls.length = 0;
listeners.keydown[0]({ key: 'Enter', target: headEl, preventDefault(){}, stopPropagation(){} });
listeners.keydown[0]({ key: ' ', target: headEl, preventDefault(){}, stopPropagation(){} });
assert.strictEqual(kvCalls.length, 2);
assert.strictEqual(kvCalls[0].opts.defaultPretty, true);
assert.strictEqual(kvCalls[1].opts.title, 'Any · JSON');

// 4) Selection guard prevents opening on both .qclog-jt-head and .qclog-txt
kvCalls.length = 0;
selectionText = 'headers';
listeners.click[0]({ target: headEl, preventDefault(){}, stopPropagation(){} });
assert.strictEqual(kvCalls.length, 0);

const txtEl = new El('span', rowEl);
txtEl.className = 'qclog-txt';
txtEl.textContent = 'patched response ok';
rowEl.appendChild(txtEl);
selectionText = 'patched';
listeners.click[0]({ target: txtEl, preventDefault(){}, stopPropagation(){} });
assert.strictEqual(kvCalls.length, 0);
selectionText = '';
listeners.click[0]({ target: txtEl, preventDefault(){}, stopPropagation(){} });
assert.strictEqual(kvCalls.length, 1);
assert.strictEqual(kvCalls[0].text, 'patched response ok');
assert.strictEqual(kvCalls[0].opts.title, 'Any · INFO');

// 5) Error stack & alert message
const errEl = new El('pre');
errEl.className = 'qsc-err-pre';
errEl.textContent = 'Traceback: boom';
errEl.setAttribute('data-qkv-title', 'Any · Error');
const alertEl = new El('div');
alertEl.className = 'qal-msg';
alertEl.textContent = 'TLS handshake failed';
alertEl.setAttribute('data-qkv-title', 'TLS · Error');
kvCalls.length = 0;
listeners.click[0]({ target: errEl, preventDefault(){}, stopPropagation(){} });
listeners.click[0]({ target: alertEl, preventDefault(){}, stopPropagation(){} });
assert.strictEqual(kvCalls.length, 2);
assert.strictEqual(kvCalls[0].opts.title, 'Any · Error');
assert.strictEqual(kvCalls[1].opts.title, 'TLS · Error');
`

	cmd := exec.Command(nodeBin, "-e", script, jsPath)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("node JS behavior test failed: %v\n%s", err, string(out))
	}
}
