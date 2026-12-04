#!/usr/bin/env node
/**
 * 译文体检：把「机器翻译后必须人工确认」的问题一次性列出来。
 *
 * 检查项：
 *   1. 缺 key
 *   2. 占位符 {name} 与英文不一致
 *   3. 整句仍与英文完全相同（没翻）
 *   4. 非目标语言字符（如日语里的拉丁/天城文残留、欧洲语言里的 CJK）
 *   5. 译文为空
 *
 * 用法：
 *   node scripts/i18n-check.mjs
 *   node scripts/i18n-check.mjs --locale ja
 */
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const only = args.indexOf('--locale') >= 0 ? args[args.indexOf('--locale') + 1] : '';
const LOCALE_ARG = only ? only.split(',') : null;

const messages = JSON.parse(readFileSync(join(ROOT, 'i18n-messages.json'), 'utf8'));
const overridesFile = join(ROOT, 'i18n-overrides.json');
const overrides = existsSync(overridesFile) ? JSON.parse(readFileSync(overridesFile, 'utf8')) : {};
const en = messages.en;

// 这些语言用拉丁字母；其它文字出现即为异常。
const LATIN_LOCALES = new Set(['en', 'fr', 'de', 'it', 'es', 'pt-BR']);
const CJK = /[\u3040-\u30ff\u3400-\u9fff]/;
const EXPECTED_SCRIPT_BAD = {
  ja: /[\u0900-\u097f\u0600-\u06ff\u0400-\u04ff\u0e00-\u0e7f]/,
};

const locales = Object.keys(messages).filter(
  (l) => l !== 'en' && !l.startsWith('_') && (!LOCALE_ARG || LOCALE_ARG.includes(l)),
);
const placeholders = (s) => [...new Set([...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort().join(',');

let issues = 0;
for (const locale of locales) {
  const dict = { ...(messages[locale] ?? {}), ...(overrides[locale] ?? {}) };
  const missing = [];
  const badPlaceholder = [];
  const untranslated = [];
  const badScript = [];

  for (const [key, src] of Object.entries(en)) {
    const value = dict[key];
    if (!value) {
      missing.push(key);
      continue;
    }
    if (placeholders(src) !== placeholders(value)) badPlaceholder.push(`${key}: ${value}`);
    if (value === src && /\s/.test(src)) untranslated.push(key);
    if (LATIN_LOCALES.has(locale) && CJK.test(value)) badScript.push(`${key}: ${value}`);
    if (EXPECTED_SCRIPT_BAD[locale]?.test(value)) badScript.push(`${key}: ${value}`);
  }

  const lines = [];
  if (missing.length) lines.push(`  缺 key (${missing.length}):\n    ${missing.join('\n    ')}`);
  if (badPlaceholder.length)
    lines.push(`  占位符不一致 (${badPlaceholder.length}):\n    ${badPlaceholder.join('\n    ')}`);
  if (untranslated.length) lines.push(`  仍是英文整句 (${untranslated.length}):\n    ${untranslated.join('\n    ')}`);
  if (badScript.length) lines.push(`  异常字符 (${badScript.length}):\n    ${badScript.join('\n    ')}`);

  issues += missing.length + badPlaceholder.length + untranslated.length + badScript.length;
  console.log(`\n[${locale}] ${Object.keys(dict).length}/${Object.keys(en).length} keys`);
  console.log(lines.length ? lines.join('\n') : '  ✓ no issues');
}

console.log(`\ntotal issues: ${issues}`);
