import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const entryPoint = path.join(__dirname, "entry.js");
const outfile = path.resolve(__dirname, "../../src/core/internal/uisrv/editor.bundle.js");

const banner = `/*!
 * CodeMirror 6 prebuilt editor bundle (window.QCM)
 * Copyright (C) 2018-2025 by Marijn Haverbeke <marijn@haverbeke.berlin> and others
 * SPDX-License-Identifier: MIT
 * Rebuild: cd tools/editor-bundle/ && npm ci && npm run build
 * See THIRD_PARTY_NOTICES.md for full license text and rebuild notes.
 */`;

const result = await esbuild.build({
  entryPoints: [entryPoint],
  bundle: true,
  minify: true,
  format: "iife",
  platform: "browser",
  target: ["es2020"],
  outfile,
  metafile: true,
  legalComments: "none",
  banner: { js: banner },
  logLevel: "info",
});

// Check for duplicate singleton CodeMirror packages in the metafile.
const singletonPkgs = [
  "@codemirror/state",
  "@codemirror/view",
  "@codemirror/language",
  "@lezer/common",
];
const seen = new Map();
for (const inputPath of Object.keys(result.metafile.inputs)) {
  const norm = inputPath.replace(/\\/g, "/");
  for (const pkg of singletonPkgs) {
    const marker = `node_modules/${pkg}/`;
    const idx = norm.lastIndexOf(marker);
    if (idx !== -1) {
      const root = norm.slice(0, idx + marker.length);
      if (!seen.has(pkg)) seen.set(pkg, new Set());
      seen.get(pkg).add(root);
    }
  }
}

let dupFound = false;
for (const [pkg, roots] of seen.entries()) {
  if (roots.size > 1) {
    console.error(`ERROR: Duplicate instances of ${pkg}:`, [...roots]);
    dupFound = true;
  } else {
    console.log(`Singleton OK: ${pkg} (${[...roots][0]})`);
  }
}
if (dupFound) {
  process.exit(1);
}

const raw = fs.readFileSync(outfile);
const gzip = zlib.gzipSync(raw, { level: 9 });
console.log(
  `Built ${path.relative(process.cwd(), outfile)}: raw=${raw.length} bytes (${(raw.length / 1024).toFixed(1)} KiB), gzip=${gzip.length} bytes (${(gzip.length / 1024).toFixed(1)} KiB)`
);
