#!/usr/bin/env node
/**
 * Translate storefront DB content into a translation-table seed SQL file.
 *
 * Medusa-style: the entity table stays the English source of truth; this only
 * writes per-locale overrides into the generic `translation` table.
 *
 *   npm run translate:content -- --type category
 *   npm run translate:content -- --type product
 *   npm run translate:content -- --type all --apply
 *
 * Options:
 *   --type category|product|page|all   entity to translate (default: all)
 *   --base <url>                  OpenAI-compatible base (env KOVIO_AI_BASE)
 *   --key <key>                   API key (env KOVIO_AI_KEY)
 *   --model <name>                model alias (env KOVIO_AI_MODEL, default local-heavy)
 *   --db local|remote             which D1 to read from (default: remote)
 *   --batch <n>                   items per request (default: 4)
 *   --out <path>                  output SQL file (default: seed-<type>-translations.sql)
 *   --apply                       run the generated SQL against the same D1 target
 */
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const argv = process.argv.slice(2);
const valueOf = (flag, fallback) => {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const has = (flag) => argv.includes(flag);

const type = valueOf('--type', 'all');
const base = (process.env.KOVIO_AI_BASE ?? valueOf('--base', 'http://127.0.0.1:4000/v1')).replace(
  /\/$/,
  '',
);
const key = process.env.KOVIO_AI_KEY ?? valueOf('--key', 'sk-aihub-local-dev');
const model = process.env.KOVIO_AI_MODEL ?? valueOf('--model', 'local-heavy');
const dbTarget = valueOf('--db', 'remote');
const batchSize = Number(valueOf('--batch', '4'));
const apply = has('--apply');

// English is the source language, so we never store an en row: a missing
// translation falls back to the entity table at query time.
const LOCALES = ['ja', 'fr', 'de', 'it', 'es', 'pt-BR'];

const ENTITIES = {
  category: {
    sql: 'SELECT id, name FROM categories ORDER BY id',
    fields: ['name'],
    slug: 'category',
  },
  product: {
    sql: 'SELECT id, name, description FROM products ORDER BY id',
    fields: ['name', 'description'],
    slug: 'product',
  },
  page: {
    sql: 'SELECT id, title, body_markdown FROM pages WHERE published = 1 ORDER BY id',
    fields: ['title', 'body_markdown'],
    slug: 'page',
  },
};

if (!['category', 'product', 'page', 'all'].includes(type)) {
  console.error(`Unknown --type "${type}". Use category, product, page, or all.`);
  process.exit(1);
}

function d1Rows(sql) {
  const flag = dbTarget === 'local' ? '--local' : '--remote';
  const command = `npx wrangler d1 execute DB ${flag} --command "${sql}" --json`;
  const result = spawnSync(command, { cwd: root, shell: true, encoding: 'utf8' });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const start = output.indexOf('[');
  const end = output.lastIndexOf(']');
  if (start < 0 || end < start) {
    console.error(output.slice(0, 800));
    throw new Error('Could not parse wrangler --json output');
  }
  return JSON.parse(output.slice(start, end + 1))[0].results;
}

function buildPrompt(items, fields) {
  const shape = Object.fromEntries(
    LOCALES.map((locale) => [
      locale,
      Object.fromEntries(fields.map((field) => [field, '...'])),
    ]),
  );
  return [
    'You are a professional e-commerce translator.',
    `For EACH item translate ${fields.map((f) => `"${f}"`).join(' and ')} into: ${LOCALES.join(', ')}.`,
    'Never merge fields. Never omit a key. Keep translations natural and concise for a shop.',
    'Do not translate brand names.',
    'Return ONLY valid JSON, no markdown fences, no explanation. Exact shape:',
    JSON.stringify({ '123': shape }),
    '',
    'Items:',
    JSON.stringify(items),
  ].join('\n');
}

async function translateBatch(items, fields) {
  const response = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: buildPrompt(items, fields) }],
      temperature: 0.1,
      max_tokens: 4096,
    }),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} ${(await response.text()).slice(0, 300)}`);
  const payload = await response.json();
  const content = payload.choices?.[0]?.message?.content ?? '';
  const cleaned = content.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error(`No JSON in reply: ${content.slice(0, 300)}`);
  return JSON.parse(cleaned.slice(start, end + 1));
}

function sqlQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

async function translateEntity(kind) {
  const entity = ENTITIES[kind];
  const rows = d1Rows(entity.sql);
  console.log(`\n▶ ${kind}: ${rows.length} row(s), model=${model}`);

  const translated = {};
  for (let i = 0; i < rows.length; i += batchSize) {
    const batch = rows.slice(i, i + batchSize).map((row) => {
      const item = { id: row.id };
      for (const field of entity.fields) item[field] = row[field] ?? '';
      return item;
    });
    let result;
    for (let attempt = 1; ; attempt += 1) {
      try {
        result = await translateBatch(batch, entity.fields);
        break;
      } catch (error) {
        console.log(`  batch ${i} attempt ${attempt} failed: ${error.message}`);
        if (attempt >= 3) throw error;
      }
    }
    Object.assign(translated, result);
    console.log(`  ${Math.min(i + batch.length, rows.length)}/${rows.length} done`);
  }

  const problems = [];
  for (const row of rows) {
    const entry = translated[String(row.id)];
    if (!entry) {
      problems.push(`${kind} ${row.id}: missing translation entry`);
      continue;
    }
    for (const locale of LOCALES) {
      for (const field of entity.fields) {
        const value = entry[locale]?.[field];
        const source = row[field] ?? '';
        if (source && (!value || !String(value).trim())) {
          problems.push(`${kind} ${row.id} ${locale}.${field}: empty`);
        }
      }
    }
  }
  if (problems.length) {
    console.error(`\n✖ ${problems.length} incomplete translation(s):`);
    console.error(problems.slice(0, 20).join('\n'));
    process.exit(1);
  }

  const values = [];
  for (const row of rows) {
    for (const locale of LOCALES) {
      const entry = translated[String(row.id)][locale];
      const payload = Object.fromEntries(entity.fields.map((field) => [field, entry[field] ?? '']));
      values.push(
        `  ('${kind}', '${row.id}', '${locale}', ${sqlQuote(JSON.stringify(payload))}, 'published')`,
      );
    }
  }
  const sql = [
    `-- Generated by scripts/translate-content.mjs (${kind}, model=${model}).`,
    '-- Source of truth stays on the entity table; missing rows fall back to it.',
    '-- Safe to re-run: ON CONFLICT updates in place.',
    '',
    'INSERT INTO translation (reference, reference_id, locale_code, translations, status) VALUES',
    `${values.join(',\n')}`,
    'ON CONFLICT(reference, reference_id, locale_code)',
    'DO UPDATE SET translations = excluded.translations, status = excluded.status;',
    '',
  ].join('\n');

  const outPath = resolve(root, valueOf('--out', `seed-${kind}-translations.sql`));
  writeFileSync(outPath, sql);
  console.log(`  wrote ${values.length} row(s) -> ${outPath}`);

  if (apply) {
    const flag = dbTarget === 'local' ? '--local' : '--remote';
    const result = spawnSync(
      `npx wrangler d1 execute DB ${flag} --file "${outPath}"`,
      { cwd: root, shell: true, stdio: 'inherit' },
    );
    if (result.status !== 0) process.exit(result.status ?? 1);
  }
}

const kinds = type === 'all' ? ['category', 'product'] : [type];
for (const kind of kinds) await translateEntity(kind);
console.log('\n✔ translation seed generated');
