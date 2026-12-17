#!/usr/bin/env node
// Dead-export guard: fails when `src/` exports something no other file references.
//
// `tsc` already rejects unused *locals* (`noUnusedLocals`), but an unused `export`
// is invisible to it: the keyword makes the binding "used". Over a few releases that
// is how 350 orphaned functions, components and types accumulated (one component was
// reachable only from its own test). This script is the missing half.
//
// What counts as a reference: a static import, a re-export, a namespace import,
// `import("…")` at any depth (lazy routes), or `new URL("./x.ts", import.meta.url)`
// (workers, worklets). A whole-word occurrence anywhere else in the repository also
// counts, so a name wired through a string (a Tauri command, an event type) is kept.
//
// Exports that only tests import are *reported*, not failed: exporting a pure function
// for its unit test is a deliberate pattern here.
//
// Usage: node scripts/check-dead-exports.mjs [--list]
import { parseSync } from "oxc-parser";
import { readFileSync, statSync, existsSync, readdirSync } from "node:fs";
import { join, dirname, resolve, relative } from "node:path";

const norm = (p) => p.replace(/\\/g, "/").replace(/^[a-z]:(?=\/|$)/, (d) => d.toUpperCase());
const root = norm(resolve(import.meta.dirname, ".."));
const SRC = `${norm(join(root, "src"))}/`;
// `src-tauri/resources` (the extension scripts Pi loads) counts as a *consumer* so a
// name they import is kept, but its own exports are not audited: those files are
// entry points loaded by path, not modules in a graph. `pi-runtime/` is bundled
// output (gitignored) and `examples/` is vendored Pi sample code.
const ROOTS = ["src", "tests", "scripts", "src-tauri/resources"].map((p) => norm(join(root, p)));
const SKIP_DIRS = [
  norm(join(root, "src-tauri/resources/pi-runtime")),
  norm(join(root, "src-tauri/resources/examples")),
  norm(join(root, "src-tauri/resources/node-runtime")),
  norm(join(root, "src-tauri/resources/pi-computer-use")),
];
const listOnly = process.argv.includes("--list");

const walk = (dir, out = []) => {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name === "target") continue;
    const full = norm(join(dir, name));
    if (SKIP_DIRS.some((skipped) => full === skipped)) continue;
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|mts|mjs|js|rs)$/.test(name) && !/\.d\.ts$/.test(full)) out.push(full);
  }
  return out;
};

const allFiles = ROOTS.flatMap((d) => walk(d));
const tsFiles = allFiles.filter((f) => /\.(ts|tsx|mts|mjs|js)$/.test(f));
const srcFiles = tsFiles.filter((f) => f.startsWith(SRC));
const isTest = (f) => /\.test\.(ts|tsx)$/.test(f) || f.includes("/tests/") || f.includes("/scripts/");

const resolveSpecifier = (specifier, fromFile) => {
  let base;
  if (specifier.startsWith("@/")) base = norm(join(SRC, specifier.slice(2)));
  else if (specifier.startsWith(".")) base = norm(resolve(dirname(fromFile), specifier));
  else return null;
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}.mts`, `${base}.js`, norm(join(base, "index.ts")), norm(join(base, "index.tsx"))]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
};

const usage = new Map(); // file -> Map(name -> Set(importers))
const fileExports = new Map(); // file -> Map(name -> line)
const fileImports = new Map(); // file -> Set(files)
const record = (target, name, importer) => {
  if (!usage.has(target)) usage.set(target, new Map());
  const names = usage.get(target);
  if (!names.has(name)) names.set(name, new Set());
  names.get(name).add(importer);
};
const lineOf = (text, pos) => { let line = 1; for (let i = 0; i < pos; i++) if (text.charCodeAt(i) === 10) line++; return line; };

let corpus = "";
for (const file of tsFiles) {
  const text = readFileSync(file, "utf8");
  corpus += `\n${text}`;
  const result = parseSync(file, text, { lang: file.endsWith(".tsx") ? "tsx" : "ts", showSourcemap: false });
  if (result.errors.length) throw new Error(`${relative(root, file)}: ${result.errors.map((e) => e.message).join("; ")}`);
  const imports = new Set();
  fileImports.set(file, imports);
  const exports = new Map();
  fileExports.set(file, exports);
  const addExport = (name, pos) => { if (!exports.has(name)) exports.set(name, lineOf(text, pos)); };

  const stack = [result.program];
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node.type !== "string") continue;
    switch (node.type) {
      case "ImportDeclaration": {
        const target = resolveSpecifier(node.source.value, file);
        if (!target) break;
        imports.add(target);
        for (const specifier of node.specifiers) {
          if (specifier.type === "ImportDefaultSpecifier") record(target, "default", file);
          else if (specifier.type === "ImportNamespaceSpecifier") record(target, "*", file);
          else record(target, specifier.imported.name, file);
        }
        break;
      }
      case "ExportAllDeclaration": {
        const target = resolveSpecifier(node.source.value, file);
        if (target) { imports.add(target); record(target, "*", file); }
        break;
      }
      case "ExportNamedDeclaration": {
        if (node.source) {
          const target = resolveSpecifier(node.source.value, file);
          if (target) { imports.add(target); for (const s of node.specifiers) record(target, s.local.name, file); }
          break;
        }
        if (node.declaration) {
          const d = node.declaration;
          if (d.type === "VariableDeclaration") { for (const declaration of d.declarations) if (declaration.id.type === "Identifier") addExport(declaration.id.name, declaration.start); }
          else if (d.id) addExport(d.id.name, d.start);
        }
        for (const s of node.specifiers) addExport(s.exported.name ?? s.exported.value, s.start);
        break;
      }
      case "ExportDefaultDeclaration": addExport("default", node.start); break;
      case "ImportExpression": {
        if (node.source.type === "Literal" && typeof node.source.value === "string") {
          const target = resolveSpecifier(node.source.value, file);
          if (target) { imports.add(target); record(target, "*", file); }
        }
        break;
      }
    }
    for (const key of Object.keys(node)) {
      const value = node[key];
      if (Array.isArray(value)) { for (const item of value) if (item && typeof item === "object") stack.push(item); }
      else if (value && typeof value === "object" && typeof value.type === "string") stack.push(value);
    }
  }
  for (const match of text.matchAll(/new URL\(\s*["'`]([^"'`]+)["'`]\s*,\s*import\.meta\.url\s*\)/g)) {
    const target = resolveSpecifier(match[1], file);
    if (target) { imports.add(target); record(target, "*", file); }
  }
}
// Rust sources reference TS names only in prose; include them so a name quoted in a
// doc comment still counts as "mentioned" (we are conservative: deleting is the risky part).
for (const file of allFiles.filter((f) => f.endsWith(".rs"))) corpus += `\n${readFileSync(file, "utf8")}`;

const wordCounts = new Map();
const countWords = (name) => {
  if (wordCounts.has(name)) return wordCounts.get(name);
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const count = (corpus.match(new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`, "g")) ?? []).length;
  wordCounts.set(name, count);
  return count;
};

const reachable = (entries) => {
  const seen = new Set();
  const queue = [...entries];
  while (queue.length) { const f = queue.pop(); if (seen.has(f)) continue; seen.add(f); for (const dep of fileImports.get(f) ?? []) queue.push(dep); }
  return seen;
};
const appEntries = [norm(join(SRC, "main.tsx")), norm(join(SRC, "quick-composer/main.tsx")), norm(join(SRC, "companion/main.tsx"))];
const appReachable = reachable(appEntries);
const testReachable = reachable([...appEntries, ...tsFiles.filter(isTest)]);

const dead = [];
const testOnly = [];
for (const [file, exports] of fileExports) {
  if (!file.startsWith(SRC)) continue;
  const used = usage.get(file);
  for (const [name, line] of exports) {
    const importers = used?.get(name);
    if (importers?.size) {
      if (![...importers].some((f) => !isTest(f))) testOnly.push(`${relative(root, file)}:${line} ${name}`);
      continue;
    }
    if (used?.has("*")) continue; // a namespace import may use it
    // `default` 在全仓作为 JS/Rust 关键字高频出现，不能走词频豁免，否则任何死默认导出都永不检出。
    if (name !== "default") {
      // Mentioned somewhere outside its own declaration? Then keep it (string wiring).
      const own = readFileSync(file, "utf8");
      const declared = (own.match(new RegExp(`(?<![\\w$])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w$])`, "g")) ?? []).length;
      if (countWords(name) > declared) continue;
    }
    dead.push(`${relative(root, file)}:${line} ${name}`);
  }
}
const unreachable = srcFiles.filter((f) => !appReachable.has(f) && !testReachable.has(f)).map((f) => relative(root, f));

console.log(`scanned ${tsFiles.length} TS files`);
if (listOnly) {
  for (const row of testOnly) console.log(`  test-only  ${row}`);
}
if (unreachable.length) {
  console.error("\nUnreachable files (nothing imports them, not even tests):");
  for (const row of unreachable) console.error(`  ${row}`);
}
if (dead.length) {
  console.error("\nExports nothing references (delete them, or drop the `export`):");
  for (const row of dead) console.error(`  ${row}`);
}
if (!dead.length && !unreachable.length) {
  console.log(`no dead exports (${testOnly.length} test-only exports${listOnly ? " listed above" : "; run with --list to see them"})`);
}
process.exit(dead.length || unreachable.length ? 1 : 0);
