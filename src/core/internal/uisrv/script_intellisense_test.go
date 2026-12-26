package uisrv

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"testing"
)

func repoRootFromUisrv(t *testing.T) string {
	t.Helper()
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("failed to resolve test file path via runtime.Caller")
	}
	// src/core/internal/uisrv -> repo root (4 levels up)
	return filepath.Clean(filepath.Join(filepath.Dir(thisFile), "..", "..", "..", ".."))
}

func extractRefKeys(t *testing.T, paths ...string) []string {
	t.Helper()
	re := regexp.MustCompile(`sc\.intel_[a-z0-9_]+`)
	seen := make(map[string]bool)
	for _, p := range paths {
		data, err := os.ReadFile(p)
		if err != nil {
			t.Fatalf("read %s: %v", p, err)
		}
		for _, m := range re.FindAllString(string(data), -1) {
			// Skip dynamic prefix literal 'sc.intel_diag_' + code
			if strings.HasSuffix(m, "_") {
				continue
			}
			seen[m] = true
		}
	}
	keys := make([]string, 0, len(seen))
	for k := range seen {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func extractPlaceholders(s string) []string {
	re := regexp.MustCompile(`\{([a-zA-Z_][a-zA-Z0-9_]*)\}`)
	seen := make(map[string]bool)
	for _, m := range re.FindAllStringSubmatch(s, -1) {
		seen[m[1]] = true
	}
	out := make([]string, 0, len(seen))
	for k := range seen {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func loadJSONStringMap(t *testing.T, path string) map[string]string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	var m map[string]string
	if err := json.Unmarshal(data, &m); err != nil {
		t.Fatalf("unmarshal %s: %v", path, err)
	}
	return m
}

func sliceEqual(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func TestScriptIntelliSenseSchemaParity(t *testing.T) {
	pyBin, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not available in PATH")
	}
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not available in PATH")
	}

	root := repoRootFromUisrv(t)
	pyFile := filepath.Join(root, "src", "core", "internal", "proxy", "script_runner.py")
	jsFile := filepath.Join(root, "src", "core", "internal", "uisrv", "web", "js", "script_intellisense.js")

	const pyScript = `
import ast, json, pathlib, sys

path = pathlib.Path(sys.argv[1])
tree = ast.parse(path.read_text(encoding="utf-8"))
targets = ["HTTPFlow", "Request", "Response", "Headers", "_QueryProxy", "_CtxLogger"]
classes = {}

for node in tree.body:
    if not isinstance(node, ast.ClassDef) or node.name not in targets:
        continue
    props = set()
    methods = set()
    for stmt in node.body:
        if isinstance(stmt, ast.FunctionDef):
            if stmt.name == "__init__":
                for sub in ast.walk(stmt):
                    if (
                        isinstance(sub, ast.Attribute)
                        and isinstance(sub.value, ast.Name)
                        and sub.value.id == "self"
                        and not sub.attr.startswith("_")
                    ):
                        props.add(sub.attr)
                continue
            if stmt.name.startswith("_"):
                continue
            is_prop = any(isinstance(d, ast.Name) and d.id == "property" for d in stmt.decorator_list)
            is_setter_or_del = any(
                isinstance(d, ast.Attribute) and d.attr in ("setter", "deleter")
                for d in stmt.decorator_list
            )
            if is_prop:
                props.add(stmt.name)
            elif is_setter_or_del:
                continue
            else:
                methods.add(stmt.name)
    classes[node.name] = {
        "properties": sorted(props),
        "methods": sorted(methods),
    }

# Also extract diagnostic codes and param keys passed to _make_diag(...)
diag_params = {}
for node in ast.walk(tree):
    if (
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Name)
        and node.func.id == "_make_diag"
        and len(node.args) >= 1
        and isinstance(node.args[0], ast.Constant)
        and isinstance(node.args[0].value, str)
    ):
        code = node.args[0].value
        pkeys = set()
        if len(node.args) >= 8 and isinstance(node.args[7], ast.Dict):
            for k in node.args[7].keys:
                if isinstance(k, ast.Constant) and isinstance(k.value, str):
                    pkeys.add(k.value)
        if code not in diag_params:
            diag_params[code] = set()
        diag_params[code].update(pkeys)

print(json.dumps({
    "classes": classes,
    "diagParams": {k: sorted(v) for k, v in sorted(diag_params.items())},
}))
`

	type classSchema struct {
		Properties []string `json:"properties"`
		Methods    []string `json:"methods"`
	}
	var pyOut struct {
		Classes    map[string]classSchema `json:"classes"`
		DiagParams map[string][]string    `json:"diagParams"`
	}
	cmd := exec.Command(pyBin, "-c", pyScript, pyFile)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("python3 schema extract failed: %v\nstderr: %s", err, stderr.String())
	}
	if err := json.Unmarshal(out, &pyOut); err != nil {
		t.Fatalf("unmarshal python schema: %v\nraw: %s", err, string(out))
	}

	const nodeScript = `
const fs = require('fs');
const vm = require('vm');
const ctx = { window: {}, document: {}, console };
vm.runInNewContext(fs.readFileSync(process.argv[1], 'utf8'), ctx);
const sc = ctx.window.QPY_INTEL._schema.classes;
const out = {};
for (const k of Object.keys(sc)) {
  out[k] = {
    properties: Object.keys(sc[k].properties || {}).sort(),
    methods: Object.keys(sc[k].methods || {}).sort(),
  };
}
console.log(JSON.stringify(out));
`
	stderr.Reset()
	ncmd := exec.Command(nodeBin, "-e", nodeScript, jsFile)
	ncmd.Stderr = &stderr
	nout, err := ncmd.Output()
	if err != nil {
		t.Fatalf("node schema extract failed: %v\nstderr: %s", err, stderr.String())
	}
	var jsClasses map[string]classSchema
	if err := json.Unmarshal(nout, &jsClasses); err != nil {
		t.Fatalf("unmarshal js schema: %v\nraw: %s", err, string(nout))
	}

	// Compare class sets in both directions.
	allClasses := make(map[string]bool)
	for k := range pyOut.Classes {
		allClasses[k] = true
	}
	for k := range jsClasses {
		allClasses[k] = true
	}
	sortedClasses := make([]string, 0, len(allClasses))
	for k := range allClasses {
		sortedClasses = append(sortedClasses, k)
	}
	sort.Strings(sortedClasses)

	for _, cls := range sortedClasses {
		pyCls, inPy := pyOut.Classes[cls]
		jsCls, inJS := jsClasses[cls]
		if !inPy {
			t.Errorf("stale class %q in script_intellisense.js _schema (not in script_runner.py)", cls)
			continue
		}
		if !inJS {
			t.Errorf("missing class %q in script_intellisense.js _schema (defined in script_runner.py)", cls)
			continue
		}
		diffSet(t, cls+" properties", pyCls.Properties, jsCls.Properties)
		diffSet(t, cls+" methods", pyCls.Methods, jsCls.Methods)
	}

	// Verify diagnostic param names match i18n placeholders in zh-CN & en.
	zhMap := loadJSONStringMap(t, filepath.Join(root, "i18n", "zh-CN", "desktop", "sc.json"))
	enMap := loadJSONStringMap(t, filepath.Join(root, "i18n", "en", "desktop", "sc.json"))
	for code, pyParams := range pyOut.DiagParams {
		fullKey := "desktop.sc.intel_diag_" + code
		expected := pyParams
		if code == "syntax_error" && len(expected) == 0 {
			// JS populates params.msg from fallback message when backend omits params.
			expected = []string{"msg"}
		}
		sort.Strings(expected)
		for loc, m := range map[string]map[string]string{"zh-CN": zhMap, "en": enMap} {
			val, ok := m[fullKey]
			if !ok {
				t.Errorf("missing %s key %q for diagnostic code %q", loc, fullKey, code)
				continue
			}
			got := extractPlaceholders(val)
			if !sliceEqual(expected, got) {
				t.Errorf("%s %s placeholders=%v, want %v (from script_runner.py)", loc, fullKey, got, expected)
			}
		}
	}
}

func diffSet(t *testing.T, label string, pyItems, jsItems []string) {
	t.Helper()
	pySet := make(map[string]bool, len(pyItems))
	for _, x := range pyItems {
		pySet[x] = true
	}
	jsSet := make(map[string]bool, len(jsItems))
	for _, x := range jsItems {
		jsSet[x] = true
	}
	for _, x := range pyItems {
		if !jsSet[x] {
			t.Errorf("%s: missing %q from script_intellisense.js _schema", label, x)
		}
	}
	for _, x := range jsItems {
		if !pySet[x] {
			t.Errorf("%s: extra stale %q in script_intellisense.js _schema (not in script_runner.py)", label, x)
		}
	}
}

func TestScriptIntelliSenseBundleIntegration(t *testing.T) {
	root := repoRootFromUisrv(t)
	intelJS := filepath.Join(root, "src", "core", "internal", "uisrv", "web", "js", "script_intellisense.js")
	rulesJS := filepath.Join(root, "src", "core", "internal", "uisrv", "web", "js", "rules_scripts.js")
	bundleJS := filepath.Join(root, "src", "core", "internal", "uisrv", "editor.bundle.js")

	// 1. Always verify all referenced sc.intel_* keys exist across zh-CN & en (and all stable locales).
	refKeys := extractRefKeys(t, intelJS, rulesJS)
	if len(refKeys) == 0 {
		t.Fatal("expected sc.intel_* key references in script_intellisense.js / rules_scripts.js")
	}
	locales := []string{"zh-CN", "zh-TW", "en", "ja", "ko"}
	maps := make(map[string]map[string]string, len(locales))
	for _, loc := range locales {
		maps[loc] = loadJSONStringMap(t, filepath.Join(root, "i18n", loc, "desktop", "sc.json"))
	}
	for _, k := range refKeys {
		fullKey := "desktop." + k
		zhVal, ok := maps["zh-CN"][fullKey]
		if !ok || strings.TrimSpace(zhVal) == "" {
			t.Errorf("missing or empty zh-CN key %q", fullKey)
			continue
		}
		zhPH := extractPlaceholders(zhVal)
		for _, loc := range locales[1:] {
			val, ok := maps[loc][fullKey]
			if !ok || strings.TrimSpace(val) == "" {
				t.Errorf("missing or empty %s key %q", loc, fullKey)
				continue
			}
			locPH := extractPlaceholders(val)
			if !sliceEqual(zhPH, locPH) {
				t.Errorf("%s %s placeholders=%v != zh-CN %v", loc, fullKey, locPH, zhPH)
			}
		}
	}

	// 2. Node VM integration smoke test with editor.bundle.js + script_intellisense.js.
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not available in PATH")
	}

	const nodeTest = `
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');

const bundlePath = process.argv[1];
const intelPath = process.argv[2];

const noop = () => {};
const makeEl = () => ({
  style: {},
  classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
  setAttribute: noop, getAttribute: () => null, removeAttribute: noop,
  appendChild: noop, removeChild: noop, addEventListener: noop, removeEventListener: noop,
  querySelector: () => null, querySelectorAll: () => [],
  getBoundingClientRect: () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }),
  ownerDocument: null,
});
const doc = {
  createElement: makeEl, createElementNS: makeEl, createTextNode: () => ({}),
  createDocumentFragment: makeEl,
  head: makeEl(), body: makeEl(), documentElement: makeEl(),
  addEventListener: noop, removeEventListener: noop,
  getSelection: () => ({ rangeCount: 0 }),
};
const ctx = {
  console, setTimeout, clearTimeout, setInterval, clearInterval,
  queueMicrotask, Promise, URL, AbortController,
  navigator: { userAgent: 'node', platform: 'MacIntel', maxTouchPoints: 0 },
  document: doc,
  requestAnimationFrame: (fn) => setTimeout(fn, 0),
  cancelAnimationFrame: clearTimeout,
  MutationObserver: class { observe() {} disconnect() {} },
  ResizeObserver: class { observe() {} disconnect() {} },
  getComputedStyle: () => ({ getPropertyValue: () => '' }),
  matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
  devicePixelRatio: 1,
  fetch: () => Promise.reject(new Error('network disabled in test')),
};
ctx.window = ctx;
ctx.self = ctx;
ctx.globalThis = ctx;

vm.runInNewContext(fs.readFileSync(bundlePath, 'utf8'), ctx, { filename: 'editor.bundle.js' });
vm.runInNewContext(fs.readFileSync(intelPath, 'utf8'), ctx, { filename: 'script_intellisense.js' });

const Q = ctx.QCM;
const INTEL = ctx.window.QPY_INTEL;
assert(Q && typeof Q.python === 'function', 'QCM.python must be available');
assert(INTEL && typeof INTEL.extensions === 'function', 'QPY_INTEL.extensions must be available');

// Wrap QCM hooks to inspect registered extensions in writable vs read-only modes.
function captureSetup(opts) {
  const rec = { completionSources: [], hoverCount: 0, lintCount: 0 };
  const origAC = Q.autocompletion;
  const origHover = Q.hoverTooltip;
  const origLinter = Q.linter;
  Q.autocompletion = function (cfg) {
    if (cfg && Array.isArray(cfg.override)) {
      rec.completionSources.push(...cfg.override);
    }
    return origAC.call(this, cfg);
  };
  Q.hoverTooltip = function () {
    rec.hoverCount++;
    return origHover.apply(this, arguments);
  };
  Q.linter = function () {
    rec.lintCount++;
    return origLinter.apply(this, arguments);
  };
  try {
    rec.exts = INTEL.extensions(opts);
  } finally {
    Q.autocompletion = origAC;
    Q.hoverTooltip = origHover;
    Q.linter = origLinter;
  }
  return rec;
}

function makeCompletionContext(state, pos, explicit) {
  return {
    state,
    pos,
    explicit: !!explicit,
    matchBefore(re) {
      const line = state.doc.lineAt(pos);
      const before = line.text.slice(0, pos - line.from);
      const m = before.match(new RegExp(re.source + '$'));
      if (!m) return null;
      return { from: pos - m[0].length, to: pos, text: m[0] };
    },
  };
}

// Writable EditorState + completion source
const writable = captureSetup({ readOnly: false });
assert.strictEqual(writable.completionSources.length, 1, 'writable mode must register 1 completion source');
assert(writable.hoverCount >= 1, 'writable mode must register hover tooltip');
assert(writable.lintCount >= 1, 'writable mode must register linter');
const pyComp = writable.completionSources[0];

// Case A: flow.request. -> Request members
{
  const src = 'def request(flow):\n    flow.request.';
  const state = Q.EditorState.create({ doc: src, extensions: [Q.python(), writable.exts] });
  const res = pyComp(makeCompletionContext(state, src.length, false));
  assert(res && Array.isArray(res.options), 'expected completion result on flow.request.');
  const labels = new Set(res.options.map((o) => o.label));
  for (const want of ['headers', 'query', 'method', 'url', 'text', 'json']) {
    assert(labels.has(want), 'missing completion ' + want + ' on flow.request.');
  }
}

// Case B: local type tracking (req = flow.request\nreq.)
{
  const src = 'def request(flow):\n    req = flow.request\n    req.';
  const state = Q.EditorState.create({ doc: src, extensions: [Q.python(), writable.exts] });
  const res = pyComp(makeCompletionContext(state, src.length, false));
  assert(res && Array.isArray(res.options), 'expected completion result on req.');
  const labels = new Set(res.options.map((o) => o.label));
  for (const want of ['headers', 'query', 'method', 'url', 'text', 'json']) {
    assert(labels.has(want), 'missing completion ' + want + ' on tracked local req.');
  }
}

// Case C: inside a # comment with explicit: false -> null
{
  const src = 'def request(flow):\n    # flow.request.';
  const state = Q.EditorState.create({ doc: src, extensions: [Q.python(), writable.exts] });
  // Ensure Lezer Python tree is built up to doc length before checking comment suppression.
  if (typeof Q.ensureSyntaxTree === 'function') {
    Q.ensureSyntaxTree(state, src.length, 500);
  }
  const res = pyComp(makeCompletionContext(state, src.length, false));
  assert.strictEqual(res, null, 'completion inside comment with explicit=false must be suppressed');
}

// Case D: read-only mode disables completion source while keeping hover and lint
{
  const ro = captureSetup({ readOnly: true });
  const state = Q.EditorState.create({ doc: 'def request(flow):\n    pass\n', extensions: [Q.python(), ro.exts] });
  assert(state.doc.lines >= 2, 'read-only EditorState should mount cleanly');
  assert.strictEqual(ro.completionSources.length, 0, 'read-only mode must disable completion source');
  assert(ro.hoverCount >= 1, 'read-only mode must keep hover tooltip');
  assert(ro.lintCount >= 1, 'read-only mode must keep linter');
}

console.log('INTEGRATION_OK');
`
	cmd := exec.Command(nodeBin, "-e", nodeTest, bundleJS, intelJS)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("node bundle integration failed: %v\noutput: %s\nstderr: %s", err, string(out), stderr.String())
	}
	if !strings.Contains(string(out), "INTEGRATION_OK") {
		t.Fatalf("unexpected integration test output: %s", string(out))
	}
}
