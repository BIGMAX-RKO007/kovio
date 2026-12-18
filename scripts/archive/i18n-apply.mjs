#!/usr/bin/env node
/**
 * 把 storefront 里的静态英文文案替换成 t('key')。
 *
 * 只处理「整段静态文案」：
 *   - 模板文本节点          >Page not found<        → >{t('store.error.title')}<
 *   - 字面量属性            title="Cart"            → title={t('store.nav.cart')}
 *   - 引号字符串（模板/前置） 'Sold out'             → t('store.product.sold_out')
 *
 * 带插值、或一句话被标签拆开的文案不在这里处理（需要人工合成一句）。
 * 后台 / API / payment-setup 等不在替换范围内。
 *
 * 用法：
 *   node scripts/i18n-apply.mjs --dry     # 只打印将要改的位置
 *   node scripts/i18n-apply.mjs           # 实际写入
 */
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, relative, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DRY = process.argv.includes('--dry');

const SCAN_DIRS = [
  'src/pages',
  'src/components',
  'src/layouts',
  'src/themes',
  'src/features/storefront',
  'src/features/payments/checkout',
  'src/features/products',
];
const EXCLUDE_PATH = /[\\/](admin|api|images|partials)[\\/]/;
const EXCLUDE_FILE = new Set([
  'AdminLayout.astro',
  'FilterBar.astro',
  'MethodToggle.astro',
  'SecretField.astro',
  'ProductForm.astro',
  'payment-setup.astro',
  'llms.txt.ts',
  'sitemap.xml.ts',
  'robots.txt.ts',
]);
const SKIP_FILE = /\.(test|spec)\.ts$|\.d\.ts$/;

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (
      extname(entry.name) === '.astro' &&
      !SKIP_FILE.test(entry.name) &&
      !EXCLUDE_FILE.has(entry.name) &&
      !EXCLUDE_PATH.test(full)
    ) {
      out.push(full);
    }
  }
  return out;
}

const messages = JSON.parse(readFileSync(join(ROOT, 'i18n-messages.json'), 'utf8'));
const en = messages.en;

// 长文案优先，避免 "Search products" 抢在 "Search products…" 前面。
// 带 {param} 的文案是插值句，自动替换会丢参数 —— 留给人工处理。
const entries = Object.entries(en)
  .filter(([, text]) => !/\{\w+\}/.test(text))
  .sort((a, b) => b[1].length - a[1].length);

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 文案 → 正则主体：空白宽松匹配，箭头兼容 HTML 实体。 */
function bodyPattern(text) {
  const words = text.split(/\s+/).map(escapeRe).join('\\s+');
  return words.replace(/←/g, '(?:←|&larr;)').replace(/→/g, '(?:→|&rarr;)');
}

const patterns = entries.map(([key, text]) => ({ key, text, body: bodyPattern(text) }));

/** 拆出 <script>/<style> 段，只对普通模板/前置代码做替换。 */
function splitProtected(text) {
  const parts = [];
  const re = /<(script|style)\b[\s\S]*?<\/\1>/gi;
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    parts.push({ protected: false, text: text.slice(last, m.index) });
    parts.push({ protected: true, text: m[0] });
    last = re.lastIndex;
  }
  parts.push({ protected: false, text: text.slice(last) });
  return parts;
}

function replaceInChunk(chunk, changes) {
  let next = chunk;
  // 1) 文本节点 + 字面量属性 + 引号字符串
  for (const p of patterns) {
    // 文本节点：>Text<  或  >Text{...
    next = next.replace(new RegExp(`>(\\s*)${p.body}(?=\\s*(?:<|\\{))`, 'g'), () => {
      changes.push({ kind: 'text', key: p.key, text: p.text });
      return `>{t('${p.key}')}`;
    });
    // 字面量属性：title="Text"
    next = next.replace(
      new RegExp(
        `\\b(title|placeholder|aria-label|content|description)="(\\s*)${p.body}(\\s*)"`,
        'g',
      ),
      (m, attr) => {
        changes.push({ kind: 'attr', key: p.key, text: p.text, attr });
        return `${attr}={t('${p.key}')}`;
      },
    );
    // 引号字符串（模板表达式与 frontmatter 里的常量表）
    next = next.replace(new RegExp(`(['"])(\\s*)${p.body}(\\s*)\\1`, 'g'), () => {
      changes.push({ kind: 'string', key: p.key, text: p.text });
      return `t('${p.key}')`;
    });
  }
  return next;
}

function applyToText(text, file) {
  const changes = [];
  const parts = splitProtected(text);
  let next = parts
    .map((part) => (part.protected ? part.text : replaceInChunk(part.text, changes)))
    .join('');

  if (changes.length === 0) return { text, changes };

  // 2) 注入 translator（只注入一次）
  if (!/createTranslator/.test(next)) {
    const importPath = relative(dirname(file), join(ROOT, 'src/i18n/ui')).replace(/\\/g, '/');
    const rel = importPath.startsWith('.') ? importPath : `./${importPath}`;
    const injection = `import { createTranslator } from '${rel}';\nconst t = createTranslator(Astro.locals.locale);\n`;
    if (next.startsWith('---')) {
      next = next.replace(/^---\r?\n/, (m) => `${m}${injection}`);
    } else {
      next = `---\n${injection}---\n${next}`;
    }
  }

  // 去掉 block 开头前可能产生的空行噪声
  next = next.replace(/^---\r?\n\n+/, '---\n');
  return { text: next, changes };
}

const files = SCAN_DIRS.flatMap((d) => walk(join(ROOT, d)));
let touchedFiles = 0;
let touchedCount = 0;

for (const full of files) {
  const src = readFileSync(full, 'utf8');
  const { text, changes } = applyToText(src, full);
  if (changes.length === 0) continue;
  touchedFiles++;
  touchedCount += changes.length;
  console.log(`${DRY ? '[dry] ' : ''}${relative(ROOT, full)}  (${changes.length})`);
  for (const c of changes) console.log(`    ${c.kind}\t${c.key}\t${c.text}`);
  if (!DRY) writeFileSync(full, text);
}

console.log(`\n${DRY ? 'would touch' : 'touched'} ${touchedFiles} files, ${touchedCount} occurrences`);
