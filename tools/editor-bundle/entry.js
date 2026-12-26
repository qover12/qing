import {
  EditorState,
  Compartment,
  StateField,
  StateEffect,
  EditorSelection,
  Prec,
  Text,
} from "@codemirror/state";

import {
  EditorView,
  keymap,
  Decoration,
  ViewPlugin,
  MatchDecorator,
  placeholder,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  drawSelection,
  panels,
  showPanel,
  tooltips,
  hoverTooltip,
  showTooltip,
  getTooltip,
} from "@codemirror/view";

import {
  defaultKeymap,
  history,
  historyKeymap,
  undo,
  redo,
  indentWithTab,
  indentMore,
  indentLess,
  selectAll,
  toggleComment,
  insertNewlineAndIndent,
} from "@codemirror/commands";

import {
  SearchQuery,
  openSearchPanel,
  closeSearchPanel,
  findNext,
  findPrevious,
  replaceNext,
  replaceAll,
  searchKeymap,
  search,
  setSearchQuery,
  getSearchQuery,
  searchPanelOpen,
  highlightSelectionMatches,
  SearchCursor,
  RegExpCursor,
} from "@codemirror/search";

import {
  autocompletion,
  completionKeymap,
  acceptCompletion,
  closeCompletion,
  startCompletion,
  completionStatus,
  snippetCompletion,
  closeBrackets,
  closeBracketsKeymap,
  completeFromList,
} from "@codemirror/autocomplete";

import {
  linter,
  lintGutter,
  setDiagnostics,
  nextDiagnostic,
  openLintPanel,
  closeLintPanel,
  diagnosticCount,
  forEachDiagnostic,
} from "@codemirror/lint";

import {
  json,
  jsonLanguage,
  jsonParseLinter,
} from "@codemirror/lang-json";

import {
  xml,
  xmlLanguage,
} from "@codemirror/lang-xml";

import {
  python,
  pythonLanguage,
} from "@codemirror/lang-python";

import {
  LanguageSupport,
  Language,
  StreamLanguage,
  StringStream,
  syntaxHighlighting,
  HighlightStyle,
  defaultHighlightStyle,
  bracketMatching,
  indentOnInput,
  indentUnit,
  foldGutter,
  foldKeymap,
  syntaxTree,
  ensureSyntaxTree,
} from "@codemirror/language";

import { tags } from "@lezer/highlight";

const QCM = {
  // @codemirror/state
  EditorState,
  Compartment,
  StateField,
  StateEffect,
  EditorSelection,
  Prec,
  Text,
  // @codemirror/view
  EditorView,
  keymap,
  Decoration,
  ViewPlugin,
  MatchDecorator,
  placeholder,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  drawSelection,
  panels,
  showPanel,
  tooltips,
  hoverTooltip,
  showTooltip,
  getTooltip,
  // @codemirror/commands
  defaultKeymap,
  history,
  historyKeymap,
  undo,
  redo,
  indentWithTab,
  indentMore,
  indentLess,
  selectAll,
  toggleComment,
  insertNewlineAndIndent,
  // @codemirror/search
  SearchQuery,
  openSearchPanel,
  closeSearchPanel,
  findNext,
  findPrevious,
  replaceNext,
  replaceAll,
  searchKeymap,
  search,
  setSearchQuery,
  getSearchQuery,
  searchPanelOpen,
  highlightSelectionMatches,
  SearchCursor,
  RegExpCursor,
  // @codemirror/autocomplete
  autocompletion,
  completionKeymap,
  acceptCompletion,
  closeCompletion,
  startCompletion,
  completionStatus,
  snippetCompletion,
  closeBrackets,
  closeBracketsKeymap,
  completeFromList,
  // @codemirror/lint
  linter,
  lintGutter,
  setDiagnostics,
  nextDiagnostic,
  openLintPanel,
  closeLintPanel,
  diagnosticCount,
  forEachDiagnostic,
  // @codemirror/lang-json
  json,
  jsonLanguage,
  jsonParseLinter,
  // @codemirror/lang-xml
  xml,
  xmlLanguage,
  // @codemirror/lang-python
  python,
  pythonLanguage,
  // @codemirror/language
  LanguageSupport,
  Language,
  StreamLanguage,
  StringStream,
  syntaxHighlighting,
  HighlightStyle,
  defaultHighlightStyle,
  bracketMatching,
  indentOnInput,
  indentUnit,
  foldGutter,
  foldKeymap,
  syntaxTree,
  ensureSyntaxTree,
  // @lezer/highlight
  tags,
};

if (typeof window !== "undefined") {
  window.QCM = QCM;
}
