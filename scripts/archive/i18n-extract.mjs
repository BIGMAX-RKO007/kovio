#!/usr/bin/env node
/**
 * i18n 文案清点脚本（只读，不修改源码）。
 *
 * 扫描 storefront 相关源码，提取疑似用户可见文案，调用本地 Ollama 判定
 * "是否用户可见" 并生成命名空间 key，输出 i18n-copy-inventory.json。
 *
 * 用法：
 *   node scripts/i18n-extract.mjs --limit 20            # 先小批验证
 *   node scripts/i18n-extract.mjs --concurrency 2       # 全量，2 路并发
 *   node scripts/i18n-extract.mjs --model gpt-oss:20b   # 换模型
 */
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, relative, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OLLAMA = 'http://localhost:11434/api/generate';
const CACHE_FILE = join(ROOT, '.i18n-cache.json');
const OUT_FILE = join(ROOT, 'i18n-copy-inventory.json');

// ── 参数 ─────────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const flag = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};
const MODEL = flag('model', 'lfm3-omni:latest');
const LIMIT = Number(flag('limit', '0')) || 0;
const CONCURRENCY = Number(flag('concurrency', '2')) || 2;

// ── 扫描范围：storefront 相关，排除 admin / api / images ──────────────────────
const SCAN_DIRS = ['src/pages', 'src/components', 'src/layouts', 'src/themes'];
const EXCLUDE_PATH = /[\\/](admin|api|images|partials)[\\/]/;
const EXTS = new Set(['.astro', '.ts']);
const SKIP_FILE = /\.(test|spec)\.ts$|\.d\.ts$/;

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (EXTS.has(extname(entry.name)) && !SKIP_FILE.test(entry.name)) out.push(full);
  }
  return out;
}

// ── 候选文案提取 ─────────────────────────────────────────────────────────────
function extractFromAstro(src) {
  const hits = [];
  const cleaned = src
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/---[\s\S]*?---/, ''); // frontmatter
  let m;
  const textRe = />([^<>{}]{3,160})</g;
  while ((m = textRe.exec(cleaned))) {
    const t = m[1].replace(/\s+/g, ' ').trim();
    if (t) hits.push(t);
  }
  const strRe = /(['"])((?:\\.|(?!\1)[^\\\n]){3,160})\1/g;
  while ((m = strRe.exec(cleaned))) hits.push(m[2]);
  return hits;
}

function extractFromTs(src) {
  const hits = [];
  const strRe = /(['"])((?:\\.|(?!\1)[^\\\n]){3,160})\1/g;
  let m;
  while ((m = strRe.exec(src))) hits.push(m[2]);
  return hits;
}

/** 明显不是用户文案的，直接丢弃，减少模型调用。 */
function looksLikeCode(s) {
  if (s.length < 3 || s.length > 160) return true;
  if (/^(https?:|\/|\.\/|\.\.\/|#|data:|mailto:|tel:)/.test(s)) return true;
  if (/^[\w.+-]+@[\w.-]+$/.test(s)) return true;
  if (/^[\d\s.,:%$+\-()]+$/.test(s)) return true;
  if (/^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)$/.test(s)) return true;
  if (/^(application|text|image|font|video)\//.test(s)) return true;
  if (/^[a-z][a-zA-Z0-9]*$/.test(s)) return true; // 驼峰单 token
  if (/^[a-z0-9_-]+$/.test(s)) return true; // 单个小写 token
  // 无大写字母 => 大概率是 class 串 / 路径 / 标识符
  if (!/[A-Z]/.test(s)) return true;
  // 只由字母数字空格和少量标点组成，但含大写 => 可能是文案，交给模型
  return false;
}

// ── Ollama 调用 ──────────────────────────────────────────────────────────────
const cache = existsSync(CACHE_FILE) ? JSON.parse(readFileSync(CACHE_FILE, 'utf8')) : {};

async function classify(text) {
  if (cache[text]) return cache[text];
  const prompt = `You are an i18n assistant for an e-commerce storefront. Decide whether the given string is user-visible copy for shoppers.
Return JSON only, shape: {"visible": boolean, "key": "store.section.item"}
Rules: visible=false for CSS classes, variable names, URLs, ids, code constants. key must be lowercase dot-separated, start with "store.", and describe the UI location/meaning.
String: ${JSON.stringify(text)}`;
  try {
    const res = await fetch(OLLAMA, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        prompt,
        stream: false,
        format: 'json',
        options: { temperature: 0 },
      }),
    });
    const data = await res.json();
    let parsed;
    try {
      parsed = JSON.parse(data.response);
    } catch {
      parsed = { visible: false, key: '' };
    }
    const result = { visible: !!parsed.visible, key: String(parsed.key || '') };
    cache[text] = result;
    return result;
  } catch (err) {
    return { visible: false, key: '', error: String(err.message || err) };
  }
}

// ── 并发池 ───────────────────────────────────────────────────────────────────
async function pool(items, worker, concurrency) {
  const results = new Array(items.length);
  let idx = 0;
  async function run() {
    while (idx < items.length) {
      const i = idx++;
      results[i] = await worker(items[i], i);
      process.stdout.write(`\r  processed ${i + 1}/${items.length}`);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, run));
  process.stdout.write('\n');
  return results;
}

// ── 主流程 ───────────────────────────────────────────────────────────────────
function main() {
  const files = [];
  for (const d of SCAN_DIRS) walk(join(ROOT, d), files);
  const relevant = files.filter((f) => !EXCLUDE_PATH.test(relative(ROOT, f)));

  const seen = new Map(); // text -> first file
  let rawCount = 0;
  for (const file of relevant) {
    const src = readFileSync(file, 'utf8');
    const ext = extname(file);
    const hits = ext === '.astro' ? extractFromAstro(src) : extractFromTs(src);
    for (const h of hits) {
      rawCount++;
      if (looksLikeCode(h)) continue;
      if (!seen.has(h)) seen.set(h, relative(ROOT, file));
    }
  }

  let candidates = [...seen.keys()];
  console.log(`扫描 ${relevant.length} 个文件，原始命中 ${rawCount}，去重后候选 ${candidates.length}`);
  if (LIMIT > 0) candidates = candidates.slice(0, LIMIT);
  console.log(`模型: ${MODEL}，并发: ${CONCURRENCY}，本次处理 ${candidates.length} 条\n`);

  pool(candidates, (text) => classify(text), CONCURRENCY)
    .then(async (results) => {
      const visible = [];
      const skipped = [];
      candidates.forEach((text, i) => {
        const r = results[i];
        const item = { text, file: seen.get(text), key: r.key };
        if (r.visible) visible.push(item);
        else skipped.push(item);
      });

      const payload = {
        generatedAt: new Date().toISOString(),
        model: MODEL,
        scannedFiles: relevant.length,
        rawHits: rawCount,
        uniqueCandidates: seen.size,
        processed: candidates.length,
        visibleCount: visible.length,
        skippedCount: skipped.length,
        visible,
        skipped,
      };
      writeFileSync(OUT_FILE, JSON.stringify(payload, null, 2), 'utf8');
      writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2), 'utf8');
      console.log(`\n完成：可见文案 ${visible.length} 条，非文案 ${skipped.length} 条`);
      console.log(`输出: ${OUT_FILE}`);
      console.log(`缓存: ${CACHE_FILE}`);
    })
    .catch((err) => {
      console.error('失败:', err);
      process.exit(1);
    });
}

main();
