#!/usr/bin/env node
// Reproducible MCP gate for fresh clones — cross-platform (Windows included),
// replacing scripts/check-mcp.sh so `npm run verify` does not depend on bash.
// The real deploy config is per-instance and gitignored, so render the tracked
// template with inert, schema-valid ids for Wrangler's local-only dry run.

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const checkConfig = resolve(root, `mcp/.wrangler-check-${randomBytes(6).toString('hex')}.jsonc`);

function run(bin, args) {
  const result = spawnSync(process.execPath, [bin, ...args], { cwd: root, stdio: 'inherit' });
  if (result.status !== 0) throw new Error(`command failed (${result.status}): ${bin} ${args.join(' ')}`);
}

try {
  const rendered = readFileSync(resolve(root, 'mcp/wrangler.template.jsonc'), 'utf8')
    .replaceAll('__NAME__', 'minshop-check')
    .replaceAll('__DB_NAME__', 'minshop-check-db')
    .replaceAll('__DB_ID__', '00000000-0000-0000-0000-000000000000');
  writeFileSync(checkConfig, rendered);

  run(resolve(root, 'node_modules/typescript/bin/tsc'), ['-p', resolve(root, 'mcp/tsconfig.json'), '--noEmit']);
  run(resolve(root, 'node_modules/wrangler/bin/wrangler.js'), ['deploy', '--config', checkConfig, '--dry-run']);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  rmSync(checkConfig, { force: true });
}
