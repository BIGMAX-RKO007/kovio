#!/usr/bin/env node
/**
 * Multi-locale smoke test against a deployed storefront.
 *
 * Reads published translations straight from D1, then asserts each locale's
 * category and product detail page renders that exact translated title.
 *
 *   npm run smoke
 *   npm run smoke -- --base https://shop.fanxiao.link
 *   npm run smoke -- --db local --base http://127.0.0.1:4322
 */
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const argv = process.argv.slice(2);
const valueOf = (flag, fallback) => {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const base = valueOf('--base', process.env.KOVIO_SMOKE_BASE ?? 'https://shop.fanxiao.link').replace(
  /\/$/,
  '',
);
const dbTarget = valueOf('--db', 'remote');

function d1Rows(sql) {
  const flag = dbTarget === 'local' ? '--local' : '--remote';
  const result = spawnSync(`npx wrangler d1 execute DB ${flag} --command "${sql}" --json`, {
    cwd: root,
    shell: true,
    encoding: 'utf8',
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const start = output.indexOf('[');
  const end = output.lastIndexOf(']');
  if (start < 0 || end < start) {
    console.error(output.slice(0, 800));
    throw new Error('Could not parse wrangler --json output');
  }
  return JSON.parse(output.slice(start, end + 1))[0].results;
}

function decodeHtml(value) {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

async function h1Of(url) {
  const response = await fetch(url, { redirect: 'manual' });
  if (response.status !== 200) return { status: response.status, h1: null };
  const html = await response.text();
  const match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/);
  return { status: response.status, h1: match ? decodeHtml(match[1].replace(/<[^>]+>/g, '')) : null };
}

/** Pick the entity whose translations cover the most locales, plus its slug. */
function pickEntity(reference, slugSql) {
  const translations = d1Rows(
    `SELECT reference_id, locale_code, translations FROM translation WHERE reference='${reference}' AND status='published'`,
  );
  const byId = new Map();
  for (const row of translations) {
    if (!byId.has(row.reference_id)) byId.set(row.reference_id, {});
    try {
      byId.get(row.reference_id)[row.locale_code] = JSON.parse(row.translations);
    } catch {
      /* skip malformed rows */
    }
  }
  const slugs = new Map(d1Rows(slugSql).map((row) => [String(row.id), row.slug]));
  let best = null;
  for (const [id, locales] of byId) {
    if (!slugs.has(String(id))) continue;
    if (!best || Object.keys(locales).length > Object.keys(best.locales).length) {
      best = { slug: slugs.get(String(id)), locales };
    }
  }
  return best;
}

const checks = [];
const category = pickEntity('category', 'SELECT id, slug FROM categories');
const product = pickEntity('product', 'SELECT id, slug FROM products');
if (category) checks.push({ kind: 'category', path: `/categories/${category.slug}`, locales: category.locales });
if (product) checks.push({ kind: 'product', path: `/products/${product.slug}`, locales: product.locales });

if (!checks.length) {
  console.error('No published translations found; nothing to smoke-test.');
  process.exit(1);
}

let failures = 0;
for (const check of checks) {
  console.log(`\n${check.kind}: ${check.path}`);
  for (const [locale, fields] of Object.entries(check.locales)) {
    const expected = fields.name;
    if (!expected) continue;
    const { status, h1 } = await h1Of(`${base}/${locale}${check.path}`);
    const ok = status === 200 && h1 === expected;
    if (!ok) failures += 1;
    console.log(
      `  ${ok ? 'PASS' : 'FAIL'} ${locale.padEnd(6)} status=${status} h1="${h1 ?? ''}"${
        ok ? '' : ` expected="${expected}"`
      }`,
    );
  }
}

if (failures > 0) {
  console.error(`\n✖ ${failures} smoke check(s) failed`);
  process.exit(1);
}
console.log('\n✔ all locales localized');
