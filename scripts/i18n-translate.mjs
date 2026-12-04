#!/usr/bin/env node
/**
 * 用本地 Ollama 批量翻译 i18n-messages.json 的英文词条。
 *
 * 设计要点：
 *   - 批量：一次请求翻译 8~10 条，避免 Ollama 单请求串行导致过慢
 *   - 缓存：.i18n-translate-cache.json 按 locale|key 记录「英文原文 → 译文」，
 *     重跑只翻新增/变更的词条
 *   - 校验：占位符 {name} 必须原样保留；缺 key / 空值 / 占位符丢失会重试
 *   - 产物：直接合并回 i18n-messages.json，再调用 i18n-gen-locales.mjs
 *
 * 用法：
 *   node scripts/i18n-translate.mjs --locale ja --limit 8 --model lfm2.5:latest
 *   node scripts/i18n-translate.mjs --locale ja,en --model lfm2.5:latest
 *   node scripts/i18n-translate.mjs --model gpt-oss:20b --force
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const MESSAGES_FILE = join(ROOT, 'i18n-messages.json');
const CACHE_FILE = join(ROOT, '.i18n-translate-cache.json');
const CONFIG_FILE = join(ROOT, 'src/i18n/config.ts');
const OLLAMA = 'http://localhost:11434/api/generate';

const args = process.argv.slice(2);
const flag = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};
const has = (name) => args.includes(`--${name}`);

const MODEL = flag('model', 'lfm2.5:latest');
const BATCH = Number(flag('batch', '10')) || 10;
const LIMIT = Number(flag('limit', '0')) || 0;
const FORCE = has('force');
const LOCALE_ARG = flag('locale', '');

const LANG_NAMES = {
  ja: 'Japanese',
  en: 'English',
  fr: 'French',
  de: 'German',
  it: 'Italian',
  es: 'Spanish',
  'pt-BR': 'Brazilian Portuguese',
};

const configSrc = readFileSync(CONFIG_FILE, 'utf8');
const localesMatch = configSrc.match(/LOCALES\s*=\s*\[([^\]]+)\]/);
const ALL_LOCALES = [...localesMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
const TARGETS = (LOCALE_ARG ? LOCALE_ARG.split(',') : ALL_LOCALES).filter((l) => l !== 'en');

const messages = JSON.parse(readFileSync(MESSAGES_FILE, 'utf8'));
const en = messages.en;
const cache = existsSync(CACHE_FILE) ? JSON.parse(readFileSync(CACHE_FILE, 'utf8')) : {};

const placeholders = (s) => new Set([...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]));

function parseJsonResponse(raw) {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(cleaned.slice(start, end + 1));
    throw new Error('model returned non-JSON');
  }
}

async function translateBatch(locale, items) {
  const prompt = `Translate each numbered English e-commerce UI string into ${LANG_NAMES[locale] ?? locale}. Keep placeholders such as {count}, {query}, {products}, {countries} exactly as written — never translate the words inside curly braces. Return a JSON object mapping each number to its translation, no extra text.
${items.map(([, src], i) => `${i + 1}. ${src}`).join('\n')}`;

  const res = await fetch(OLLAMA, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: MODEL,
      prompt,
      stream: false,
      format: 'json',
      options: { temperature: 0, num_predict: 2048 },
    }),
  });
  if (!res.ok) throw new Error(`ollama ${res.status}`);
  const data = await res.json();
  const parsed = parseJsonResponse(data.response);

  const byIndex = new Map();
  if (Array.isArray(parsed)) {
    parsed.forEach((value, i) => byIndex.set(i + 1, value));
  } else {
    for (const [key, value] of Object.entries(parsed ?? {})) {
      const n = String(key).match(/^\s*(\d+)/);
      if (n) byIndex.set(Number(n[1]), value);
    }
  }
  return items.map((_, i) => byIndex.get(i + 1));
}

async function translateOne(locale, key) {
  const values = await translateBatch(locale, [[key, en[key]]]);
  return values[0];
}

// 少数是通用缩写/品牌词，允许与英文一致；其余与英文相同视为「没翻」。
const IDENTICAL_OK = new Set(['store.payment.cvc']);

function valid(locale, key, value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  const trimmed = value.trim();
  // 单字词（Menu / Total / Email / Lightning…）在各语言里可能本就相同；
  // 整句与英文完全一致则视为「没翻」。
  if (trimmed === en[key] && /\s/.test(trimmed) && !IDENTICAL_OK.has(key)) return false;
  const src = placeholders(en[key]);
  const dst = placeholders(value);
  if (src.size !== dst.size) return false;
  for (const p of src) if (!dst.has(p)) return false;
  return true;
}

let grandTotal = 0;
let grandFailed = 0;

for (const locale of TARGETS) {
  const existing = messages[locale] ?? {};
  const todo = [];

  for (const [key, src] of Object.entries(en)) {
    const cached = cache[`${locale}|${key}`];
    if (!FORCE && cached && cached.src === src) {
      existing[key] = cached.dst;
      continue;
    }
    if (!FORCE && existing[key] && !cached) continue; // 人工维护的译文
    todo.push([key, src]);
  }

  const limited = LIMIT > 0 ? todo.slice(0, LIMIT) : todo;
  console.log(`\n[${locale}] ${LANG_NAMES[locale] ?? locale}: ${limited.length}/${todo.length} to translate`);

  let done = 0;
  let failed = 0;
  const retry = [];

  for (let i = 0; i < limited.length; i += BATCH) {
    const batch = limited.slice(i, i + BATCH);
    const started = Date.now();
    let values;
    try {
      values = await translateBatch(locale, batch);
    } catch (err) {
      console.log(`  batch ${i / BATCH + 1} failed: ${err.message} — retrying one by one`);
      values = [];
      for (const [key] of batch) {
        try {
          values.push(await translateOne(locale, key));
        } catch (inner) {
          console.log(`    ${key}: ${inner.message}`);
          values.push(undefined);
        }
      }
    }

    for (let idx = 0; idx < batch.length; idx++) {
      const [key, src] = batch[idx];
      const value = values[idx];
      if (!valid(locale, key, value)) {
        retry.push([key, src]);
        console.log(`  ✗ ${key} -> ${JSON.stringify(value)}`);
        continue;
      }
      const dst = value.trim();
      existing[key] = dst;
      cache[`${locale}|${key}`] = { src, dst };
      done++;
    }

    const secs = ((Date.now() - started) / 1000).toFixed(1);
    console.log(`  batch ${Math.floor(i / BATCH) + 1}: ${batch.length} strings in ${secs}s`);
    writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2));
  }

  // 批处理里失败的词条单独重试，最多 2 轮（小模型偶尔会串 key）。
  for (let attempt = 0; attempt < 2 && retry.length > 0; attempt++) {
    const still = [];
    for (const [key, src] of retry.splice(0)) {
      try {
        const value = await translateOne(locale, key);
        if (valid(locale, key, value)) {
          const dst = value.trim();
          existing[key] = dst;
          cache[`${locale}|${key}`] = { src, dst };
          done++;
          continue;
        }
      } catch {
        // fall through
      }
      still.push([key, src]);
    }
    retry.push(...still);
  }
  failed = retry.length;
  for (const [key] of retry) console.log(`  giving up: ${key}`);

  // 按英文 key 顺序写回，便于 diff
  const ordered = {};
  for (const key of Object.keys(en)) if (existing[key]) ordered[key] = existing[key];
  messages[locale] = ordered;

  console.log(`[${locale}] done: ${done}, failed: ${failed}`);
  grandTotal += done;
  grandFailed += failed;
}

writeFileSync(MESSAGES_FILE, JSON.stringify(messages, null, 2) + '\n');
execFileSync(process.execPath, [join(ROOT, 'scripts/i18n-gen-locales.mjs')], { stdio: 'inherit' });

console.log(`\ntranslated ${grandTotal} strings, ${grandFailed} failed. model=${MODEL}`);
