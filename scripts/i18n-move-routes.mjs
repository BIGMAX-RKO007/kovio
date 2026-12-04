#!/usr/bin/env node
/**
 * 阶段④：把 storefront 页面迁到 src/pages/[lang]/ 下，并修正相对 import。
 *
 * 做法：
 *   1. 逐文件 `git mv` 到 src/pages/[lang]/ 下的同路径
 *   2. 记录迁移前的相对 import 目标绝对路径，迁移后重算相对路径写回
 *
 * 保留在根目录：404、payment-setup（面向店主）、robots/sitemap/llms、admin/api/images。
 *
 * 用法：
 *   node scripts/i18n-move-routes.mjs --dry
 *   node scripts/i18n-move-routes.mjs
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, relative, dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DRY = process.argv.includes('--dry');
const PAGES = join(ROOT, 'src/pages');
const DEST = join(PAGES, '[lang]');

const FILES = [
  'index.astro',
  'cart.astro',
  'checkout.astro',
  'express.astro',
  'search.astro',
  'account/index.astro',
  'account/login.astro',
  'account/logout.astro',
  'account/verify.astro',
  'categories/[slug].astro',
  'category/[slug].astro',
  'pages/[slug].astro',
  'pay/[publicId].astro',
  'product/[slug].astro',
  'products/index.astro',
  'products/[slug].astro',
  'order/[token].astro',
  'order/[token]/status.ts',
  'order/[token]/download/[itemPublicId].ts',
];

const REL_IMPORT = /(from\s+|import\s*)(['"])(\.{1,2}\/[^'"]+)\2/g;

function absoluteTarget(file, spec) {
  const base = resolve(dirname(file), spec);
  const candidates = [base, `${base}.ts`, `${base}.astro`, `${base}.js`, `${base}/index.ts`, `${base}/index.astro`];
  return candidates.find((c) => existsSync(c)) ?? null;
}

function posix(p) {
  return p.split(sep).join('/');
}

let moved = 0;
let rewritten = 0;

for (const rel of FILES) {
  const from = join(PAGES, rel);
  const to = join(DEST, rel);
  if (!existsSync(from)) {
    console.log(`skip (missing): ${rel}`);
    continue;
  }
  const src = readFileSync(from, 'utf8');
  const targets = new Map();
  for (const m of src.matchAll(REL_IMPORT)) {
    const abs = absoluteTarget(from, m[3]);
    if (abs) targets.set(m[3], abs);
    else console.log(`  ! unresolved import in ${rel}: ${m[3]}`);
  }

  let next = src;
  const map = new Map();
  for (const [spec, abs] of targets) {
    let relNew = posix(relative(dirname(to), abs));
    if (!relNew.startsWith('.')) relNew = `./${relNew}`;
    map.set(spec, relNew);
    rewritten++;
  }
  if (map.size > 0) {
    const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const alt = [...map.keys()].sort((a, b) => b.length - a.length).map(escapeRe).join('|');
    next = src.replace(new RegExp(alt, 'g'), (m) => map.get(m) ?? m);
  }

  console.log(`${DRY ? '[dry] ' : ''}${rel} -> [lang]/${rel}  (${targets.size} imports)`);
  if (!DRY) {
    mkdirSync(dirname(to), { recursive: true });
    execFileSync('git', ['mv', from, to], { cwd: ROOT, stdio: 'inherit' });
    if (next !== src) writeFileSync(to, next);
    moved++;
  }
}

console.log(`\n${DRY ? 'would move' : 'moved'} ${DRY ? FILES.length : moved} files, rewrote ${rewritten} imports`);
