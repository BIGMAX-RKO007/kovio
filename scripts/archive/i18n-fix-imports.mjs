#!/usr/bin/env node
/**
 * 修正 src/pages/[lang]/ 下解析不到的相对 import（迁移时多退/少退了一层）。
 *
 * 做法：对每个相对 import，从当前目录解析；解析不到就逐级去掉开头的 "../"，
 * 直到能在仓库里找到目标。找不到就原样保留并打印告警。
 *
 * 用法：
 *   node scripts/i18n-fix-imports.mjs --dry
 *   node scripts/i18n-fix-imports.mjs
 */
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const START = join(ROOT, 'src/pages/[lang]');
const DRY = process.argv.includes('--dry');
const REL_IMPORT = /((?:from\s+|import\s*)(['"]))(\.{1,2}\/[^'"]+)(\2)/g;

function resolves(fromDir, spec) {
  const base = resolve(fromDir, spec);
  return [
    base,
    `${base}.ts`,
    `${base}.astro`,
    `${base}.js`,
    `${base}/index.ts`,
    `${base}/index.astro`,
  ].some((p) => existsSync(p));
}

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(astro|ts)$/.test(entry.name)) out.push(full);
  }
  return out;
}

let changed = 0;
for (const file of walk(START)) {
  const src = readFileSync(file, 'utf8');
  const dir = dirname(file);
  const fixes = new Map();
  for (const m of src.matchAll(REL_IMPORT)) {
    const spec = m[3];
    if (resolves(dir, spec)) continue;
    let candidate = spec;
    while (candidate.startsWith('../')) {
      candidate = candidate.slice(3);
      if (resolves(dir, candidate)) break;
    }
    if (resolves(dir, candidate)) fixes.set(spec, candidate);
    else console.log(`! unresolved: ${file}  ${spec}`);
  }
  if (fixes.size === 0) continue;
  // 单次替换，避免 A 是 B 的子串时相互污染。
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const alt = [...fixes.keys()].sort((a, b) => b.length - a.length).map(escapeRe).join('|');
  const next = src.replace(new RegExp(alt, 'g'), (m) => fixes.get(m) ?? m);
  changed += fixes.size;
  console.log(`${DRY ? '[dry] ' : ''}${file}  ${[...fixes].map(([a, b]) => `${a} -> ${b}`).join(', ')}`);
  if (!DRY) writeFileSync(file, next);
}

console.log(`\n${DRY ? 'would fix' : 'fixed'} ${changed} imports`);
