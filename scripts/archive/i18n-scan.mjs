#!/usr/bin/env node
/**
 * i18n 文案扫描 v2（只读）。
 *
 * 相比 v1 的改进：
 *   - 扫描 .astro 的 frontmatter（v1 直接跳过，漏掉了 label/hint 等常量表）
 *   - 扫描 src/features/storefront（v1 没扫，漏掉 Add to cart / Account / Menu 等）
 *   - 输出带行号与上下文类型（text / attr / string），方便逐条核对
 *
 * 输出：i18n-candidates.json
 *
 * 用法：
 *   node scripts/i18n-scan.mjs
 *   node scripts/i18n-scan.mjs --json-only
 */
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, relative, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OUT_FILE = join(ROOT, 'i18n-candidates.json');

const SCAN_DIRS = [
  'src/pages',
  'src/components',
  'src/layouts',
  'src/themes',
  'src/features/storefront',
];

// 后台、API、图片、partials 不做 i18n；这些文件也不扫。
const EXCLUDE_PATH = /[\\/](admin|api|images|partials)[\\/]/;
const EXCLUDE_FILE = new Set([
  'AdminLayout.astro',
  'FilterBar.astro',
  'MethodToggle.astro',
  'SecretField.astro',
  'llms.txt.ts',
  'sitemap.xml.ts',
  'robots.txt.ts',
]);
const SKIP_FILE = /\.(test|spec)\.ts$|\.d\.ts$/;
const EXTS = new Set(['.astro', '.ts']);

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (
      EXTS.has(extname(entry.name)) &&
      !SKIP_FILE.test(entry.name) &&
      !EXCLUDE_FILE.has(entry.name) &&
      !EXCLUDE_PATH.test(full)
    ) {
      out.push(full);
    }
  }
  return out;
}

/** 明显不是文案的字符串直接过滤，减少后续人工/模型工作量。 */
function looksLikeCode(s) {
  if (!s) return true;
  if (s.length < 2 || s.length > 200) return true;
  if (/[{}]/.test(s)) return true;
  if (/^(https?:|\/|\.\/|\.\.\/|#|data:|mailto:|tel:)/.test(s)) return true;
  if (/^[\w.+-]+@[\w.-]+$/.test(s)) return true;
  if (/^[\d\s.,:%$+\-()]+$/.test(s)) return true;
  if (/^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)$/.test(s)) return true;
  if (/^(application|text|image|font|video)\//.test(s)) return true;
  if (/^[a-z][a-zA-Z0-9]*$/.test(s)) return true; // camelCase 标识符
  if (/^[a-z0-9_-]+$/.test(s)) return true; // 单个小写 token
  if (/^[A-Z0-9_]+$/.test(s)) return true; // 常量
  if (/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(s)) return true; // kebab-case
  if (/^[a-z]+(?:[A-Z][a-z0-9]*)+$/.test(s)) return true; // camelCase
  if (/[=;<>]/.test(s)) return true; // 代码片段
  if (/^[\w-]+\s*[:=]/.test(s)) return true; // key: value 片段
  if (/^(className|class|href|src|alt|title|placeholder)$/i.test(s)) return true;
  // 必须含字母
  if (!/[A-Za-z\u00c0-\u024f\u3040-\u30ff\u4e00-\u9faf]/.test(s)) return true;
  return false;
}

function lineAt(src, index) {
  return src.slice(0, index).split('\n').length;
}

/** 去掉注释块、script/style，避免把代码里的字符串当文案。 */
function stripNonMarkup(template) {
  return template
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '');
}

function scanTemplate(src, templateOffset, file, out) {
  const cleaned = stripNonMarkup(src);
  // 文本节点：>Text<
  const textRe = />([^<>{}]+)</g;
  let m;
  while ((m = textRe.exec(cleaned))) {
    const raw = m[1];
    const text = raw.replace(/\s+/g, ' ').trim();
    if (!text || looksLikeCode(text)) continue;
    out.push({
      file,
      line: lineAt(src, templateOffset + m.index),
      kind: 'text',
      text,
    });
  }
  // 字面量属性：attr="Text"
  const attrRe = /\b(title|placeholder|aria-label|alt|content|label)="([^"]+)"/g;
  while ((m = attrRe.exec(cleaned))) {
    const text = m[2].replace(/\s+/g, ' ').trim();
    if (!text || looksLikeCode(text)) continue;
    out.push({
      file,
      line: lineAt(src, templateOffset + m.index),
      kind: 'attr',
      attr: m[1],
      text,
    });
  }
}

function scanFrontmatter(src, frontmatter, offset, file, out) {
  // 去掉 import 行，避免把模块路径/类型名当文案
  const withoutImports = frontmatter.replace(/^\s*import\s.*$/gm, (s) =>
    ' '.repeat(s.length),
  );
  const strRe = /(['"`])((?:\\.|(?!\1)[^\\\n]){2,200})\1/g;
  let m;
  while ((m = strRe.exec(withoutImports))) {
    const text = m[2].replace(/\s+/g, ' ').trim();
    if (!text || looksLikeCode(text)) continue;
    // 只保留像句子/标签的：含空格，或首字母大写且不是标识符
    if (!/\s/.test(text) && !/^[A-Z]/.test(text)) continue;
    out.push({
      file,
      line: lineAt(src, offset + m.index),
      kind: 'string',
      text,
    });
  }
}

function scanAstro(src, file) {
  const out = [];
  const fmMatch = src.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (fmMatch) {
    scanFrontmatter(src, fmMatch[1], 4, file, out);
    scanTemplate(src, 4 + fmMatch[1].length, file, out);
  } else {
    scanTemplate(src, 0, file, out);
  }
  return out;
}

function scanTs(src, file) {
  const out = [];
  const strRe = /(['"`])((?:\\.|(?!\1)[^\\\n]){2,200})\1/g;
  let m;
  while ((m = strRe.exec(src))) {
    const text = m[2].replace(/\s+/g, ' ').trim();
    if (!text || looksLikeCode(text)) continue;
    if (!/\s/.test(text) && !/^[A-Z]/.test(text)) continue;
    out.push({ file, line: lineAt(src, m.index), kind: 'string', text });
  }
  return out;
}

const files = SCAN_DIRS.flatMap((d) => walk(join(ROOT, d)));
const candidates = [];
for (const full of files) {
  const src = readFileSync(full, 'utf8');
  const file = relative(ROOT, full);
  const hits = extname(full) === '.astro' ? scanAstro(src, file) : scanTs(src, file);
  candidates.push(...hits);
}

// 去重：同文件同文本只留一条（保留第一次出现的上下文）
const seen = new Set();
const deduped = [];
for (const c of candidates) {
  const k = `${c.file}\u0000${c.text}`;
  if (seen.has(k)) continue;
  seen.add(k);
  deduped.push(c);
}

const byFile = {};
for (const c of deduped) (byFile[c.file] ??= []).push(c);

const report = {
  generatedAt: new Date().toISOString(),
  scannedFiles: files.length,
  rawHits: candidates.length,
  unique: deduped.length,
  byFile,
};
writeFileSync(OUT_FILE, JSON.stringify(report, null, 2));

if (!process.argv.includes('--json-only')) {
  console.log(`scanned ${files.length} files, ${candidates.length} hits, ${deduped.length} unique`);
  for (const [file, items] of Object.entries(byFile)) {
    console.log(`\n# ${file} (${items.length})`);
    for (const i of items) console.log(`  ${i.line}\t${i.kind}\t${i.text}`);
  }
}
