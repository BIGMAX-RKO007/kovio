#!/usr/bin/env node
/**
 * Seed demo product images: download from picsum.photos → put into KV STORAGE
 * namespace under "img/products/<slug>.jpg" → UPDATE products.image_key in D1.
 */
import { execSync } from 'node:child_process';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const KV_ID = 'f908d85359a742d4b61798aaddb1a63a';
const SIZE = 800;

const slugs = [
  'merino-wool-beanie','canvas-tote-bag','organic-cotton-tee','linen-button-up-shirt',
  'wool-crew-socks','cast-iron-skillet','pour-over-coffee-set','acacia-cutting-board',
  'stainless-french-press','matte-flatware-set','insulated-water-bottle','packable-down-jacket',
  'trail-daypack','enamel-camp-mug','merino-hiking-socks','wireless-earbuds',
  'bamboo-wireless-charger','mechanical-keyboard','bluetooth-speaker','usb-c-desk-hub',
  'linen-throw-blanket','ceramic-table-lamp','soy-candle','seagrass-basket',
  'stoneware-plant-pot','leather-notebook','brass-fountain-pen','sticky-notes-set',
  'walnut-desk-organizer','linen-hardcover-journal',
];

const tmpDir = mkdtempSync(join(tmpdir(), 'kovio-images-'));
let ok = 0, fail = 0;

for (const slug of slugs) {
  const key = `img/products/${slug}.jpg`;
  const dbValue = `products/${slug}.jpg`;
  const localPath = join(tmpDir, `${slug}.jpg`);
  const url = `https://picsum.photos/seed/${slug}/${SIZE}/${SIZE}`;

  try {
    const buf = await fetch(url).then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.arrayBuffer();
    });
    writeFileSync(localPath, Buffer.from(buf));

    // KV put — must use --remote or it writes to local miniflare
    execSync(
      `npx wrangler kv key put "${key}" --path "${localPath}" --namespace-id=${KV_ID} --remote`,
      { stdio: 'ignore', windowsHide: true },
    );

    // D1 update — escape single quotes in slug just in case
    const slugEsc = slug.replace(/'/g, "''");
    const dbEsc = dbValue.replace(/'/g, "''");
    const sql = `UPDATE products SET image_key='${dbEsc}' WHERE slug='${slugEsc}';`;
    execSync(
      `npx wrangler d1 execute kovio-db --remote --command="${sql}"`,
      { stdio: 'ignore', windowsHide: true },
    );

    console.log(`  ✓ ${slug}`);
    ok++;
  } catch (e) {
    console.error(`  ✗ ${slug}: ${e.message}`);
    fail++;
  }
}

rmSync(tmpDir, { recursive: true, force: true });
console.log(`\nDone: ${ok} ok, ${fail} failed.`);
