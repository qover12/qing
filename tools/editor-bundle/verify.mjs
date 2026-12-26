import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const bundlePath = path.resolve(__dirname, "../../src/core/internal/uisrv/editor.bundle.js");
const code = fs.readFileSync(bundlePath, "utf8");
const rawBytes = Buffer.byteLength(code, "utf8");
const gzipBytes = zlib.gzipSync(Buffer.from(code, "utf8"), { level: 9 }).length;

// Verify MIT banner header
assert.ok(code.startsWith("/*!"), "Bundle must start with license banner");
assert.ok(code.includes("CodeMirror 6 prebuilt editor bundle (window.QCM)"), "Missing bundle title");
assert.ok(code.includes("SPDX-License-Identifier: MIT"), "Missing SPDX MIT header");
assert.ok(code.includes("tools/editor-bundle/"), "Missing rebuild note pointing to tools/editor-bundle/");

// Minimal browser-like DOM stub sufficient for CodeMirror 6 module evaluation
function makeEl(tag = "div") {
  const el = {
    tagName: tag.toUpperCase(),
    nodeType: 1,
    style: {},
    classList: {
      add() {},
      remove() {},
      contains() { return false; },
      toggle() {},
    },
    setAttribute() {},
    getAttribute() { return null; },
    removeAttribute() {},
    appendChild(child) { return child; },
    removeChild(child) { return child; },
    insertBefore(child) { return child; },
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    getBoundingClientRect() { return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }; },
    parentNode: null,
    childNodes: [],
    textContent: "",
    innerHTML: "",
  };
  return el;
}

const doc = {
  nodeType: 9,
  documentElement: makeEl("html"),
  head: makeEl("head"),
  body: makeEl("body"),
  createElement: (tag) => makeEl(tag),
  createElementNS: (_ns, tag) => makeEl(tag),
  createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
  createDocumentFragment: () => makeEl("fragment"),
  addEventListener() {},
  removeEventListener() {},
  querySelector() { return null; },
  querySelectorAll() { return []; },
  getSelection() { return { rangeCount: 0, getRangeAt() { return null; } }; },
  activeElement: null,
  defaultView: null,
  styleSheets: [],
  adoptedStyleSheets: [],
};

const ctx = {
  window: null,
  self: null,
  globalThis: null,
  document: doc,
  navigator: {
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36",
    platform: "MacIntel",
    vendor: "",
    maxTouchPoints: 0,
  },
  MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
  ResizeObserver: class { observe() {} disconnect() {} },
  IntersectionObserver: class { observe() {} disconnect() {} },
  requestAnimationFrame: () => 0,
  cancelAnimationFrame: () => {},
  getComputedStyle: () => ({ getPropertyValue: () => "" }),
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  HTMLElement: class {},
  Element: class {},
  Node: class {},
  Text: class {},
  Document: class {},
  SVGElement: class {},
  ShadowRoot: class {},
  DOMRect: class {},
  CSSStyleSheet: class { replaceSync() {} },
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  queueMicrotask,
};
ctx.window = ctx;
ctx.self = ctx;
ctx.globalThis = ctx;
doc.defaultView = ctx;

vm.createContext(ctx);
vm.runInContext(code, ctx, { filename: "editor.bundle.js" });

const QCM = ctx.window.QCM;
assert.ok(QCM && typeof QCM === "object", "window.QCM must be defined");

const expectedExports = {
  // Existing 66 exports
  EditorState: "function",
  Compartment: "function",
  StateField: "function",
  StateEffect: "function",
  EditorSelection: "function",
  Prec: "object",
  Text: "function",
  EditorView: "function",
  keymap: "object",
  Decoration: "function",
  ViewPlugin: "function",
  MatchDecorator: "function",
  placeholder: "function",
  lineNumbers: "function",
  highlightActiveLine: "function",
  highlightActiveLineGutter: "function",
  highlightSpecialChars: "function",
  drawSelection: "function",
  panels: "function",
  showPanel: "object",
  tooltips: "function",
  hoverTooltip: "function",
  defaultKeymap: "object",
  history: "function",
  historyKeymap: "object",
  undo: "function",
  redo: "function",
  indentWithTab: "object",
  indentMore: "function",
  indentLess: "function",
  selectAll: "function",
  toggleComment: "function",
  insertNewlineAndIndent: "function",
  SearchQuery: "function",
  openSearchPanel: "function",
  closeSearchPanel: "function",
  findNext: "function",
  findPrevious: "function",
  replaceNext: "function",
  replaceAll: "function",
  searchKeymap: "object",
  search: "function",
  setSearchQuery: "object",
  getSearchQuery: "function",
  searchPanelOpen: "function",
  highlightSelectionMatches: "function",
  SearchCursor: "function",
  RegExpCursor: "function",
  json: "function",
  jsonLanguage: "object",
  jsonParseLinter: "function",
  xml: "function",
  xmlLanguage: "object",
  LanguageSupport: "function",
  Language: "function",
  StreamLanguage: "function",
  StringStream: "function",
  syntaxHighlighting: "function",
  HighlightStyle: "function",
  defaultHighlightStyle: "object",
  bracketMatching: "function",
  indentOnInput: "function",
  indentUnit: "object",
  foldGutter: "function",
  foldKeymap: "object",
  tags: "object",

  // New 24 exports
  autocompletion: "function",
  completionKeymap: "object",
  acceptCompletion: "function",
  closeCompletion: "function",
  startCompletion: "function",
  completionStatus: "function",
  snippetCompletion: "function",
  closeBrackets: "function",
  closeBracketsKeymap: "object",
  completeFromList: "function",
  linter: "function",
  lintGutter: "function",
  setDiagnostics: "function",
  nextDiagnostic: "function",
  openLintPanel: "function",
  closeLintPanel: "function",
  diagnosticCount: "function",
  forEachDiagnostic: "function",
  python: "function",
  pythonLanguage: "object",
  syntaxTree: "function",
  ensureSyntaxTree: "function",
  showTooltip: "object",
  getTooltip: "function",
};

const actualKeys = Object.keys(QCM);
for (const [key, expectedType] of Object.entries(expectedExports)) {
  assert.ok(Object.prototype.hasOwnProperty.call(QCM, key), `Missing window.QCM.${key}`);
  assert.equal(typeof QCM[key], expectedType, `window.QCM.${key} expected typeof ${expectedType}, got ${typeof QCM[key]}`);
}

assert.ok(Array.isArray(QCM.defaultKeymap), "defaultKeymap must be array");
assert.ok(Array.isArray(QCM.historyKeymap), "historyKeymap must be array");
assert.ok(Array.isArray(QCM.searchKeymap), "searchKeymap must be array");
assert.ok(Array.isArray(QCM.foldKeymap), "foldKeymap must be array");
assert.ok(Array.isArray(QCM.completionKeymap), "completionKeymap must be array");
assert.ok(Array.isArray(QCM.closeBracketsKeymap), "closeBracketsKeymap must be array");

// Functional smoke test: EditorState with python + autocompletion + linter + closeBrackets + lintGutter
const samplePy = `from mitmproxy import http, ctx

def request(flow: http.HTTPFlow):
    ctx.log.info(flow.request.url)
    flow.request.headers["X-Test"] = "1"
`;

const state = QCM.EditorState.create({
  doc: samplePy,
  extensions: [
    QCM.python(),
    QCM.autocompletion(),
    QCM.linter(() => []),
    QCM.lintGutter(),
    QCM.closeBrackets(),
    QCM.indentUnit.of("    "),
    QCM.keymap.of([
      ...QCM.closeBracketsKeymap,
      ...QCM.completionKeymap,
      ...QCM.defaultKeymap,
    ]),
  ],
});

assert.equal(state.doc.toString(), samplePy);
assert.equal(QCM.completionStatus(state), null);
assert.equal(QCM.diagnosticCount(state), 0);

// Test setDiagnostics & forEachDiagnostic
const diagTx = QCM.setDiagnostics(state, [
  { from: 0, to: 4, severity: "warning", message: "test warning" },
]);
const diagState = state.update(diagTx).state;
assert.equal(QCM.diagnosticCount(diagState), 1);
let seenDiag = 0;
QCM.forEachDiagnostic(diagState, (d) => {
  assert.equal(d.message, "test warning");
  seenDiag++;
});
assert.equal(seenDiag, 1);

// Test syntaxTree & pythonLanguage.parser.parse
const tree = QCM.pythonLanguage.parser.parse(samplePy);
assert.ok(tree && tree.length === samplePy.length, "Parsed tree length mismatch");
const nodeNames = [];
tree.iterate({
  enter(node) {
    if (nodeNames.length < 20) nodeNames.push(node.name);
  },
});
assert.ok(nodeNames.includes("Script"), `Expected Script root node, got ${nodeNames.join(",")}`);
assert.ok(nodeNames.includes("ImportStatement"), `Expected ImportStatement node, got ${nodeNames.join(",")}`);

const stateTree = QCM.syntaxTree(state);
assert.ok(stateTree && stateTree.length > 0, "syntaxTree(state) returned empty tree");

// Check no duplicate JSON/XML regressions
const jsonState = QCM.EditorState.create({
  doc: '{"ok":true}',
  extensions: [QCM.json(), QCM.linter(QCM.jsonParseLinter())],
});
assert.equal(jsonState.doc.lines, 1);

const xmlState = QCM.EditorState.create({
  doc: "<root><a/></root>",
  extensions: [QCM.xml()],
});
assert.equal(xmlState.doc.lines, 1);

console.log(`PASS: All ${Object.keys(expectedExports).length} exports verified (QCM has ${actualKeys.length} keys)`);
console.log(`PASS: EditorState created with python(), autocompletion(), linter(), lintGutter(), closeBrackets(), keymaps`);
console.log(`PASS: setDiagnostics / diagnosticCount / forEachDiagnostic verified`);
console.log(`PASS: pythonLanguage.parser.parse root nodes: ${nodeNames.slice(0, 8).join(", ")}`);
console.log(`Size: raw=${rawBytes} bytes (${(rawBytes / 1024).toFixed(1)} KiB), gzip=${gzipBytes} bytes (${(gzipBytes / 1024).toFixed(1)} KiB)`);
