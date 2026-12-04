#!/usr/bin/env node
/**
 * One-command release: verify -> commit -> push -> deploy.
 *
 *   npm run ship                  # astro check + tests, commit all, push, deploy
 *   npm run ship -- --no-verify   # skip check + tests
 *   npm run ship -- -m "message"  # custom commit message
 *   npm run ship -- --deploy-only # skip git entirely, just deploy
 *   npm run ship -- --dry-run     # print what would happen
 *
 * Deploy itself is delegated to scripts/deploy.mjs (build + remote migrations +
 * wrangler deploy), so this only owns the git half plus the ordering.
 */
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const argv = process.argv.slice(2);
const has = (flag) => argv.includes(flag);
const valueOf = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : null;
};

const skipVerify = has('--no-verify');
const deployOnly = has('--deploy-only');
const dryRun = has('--dry-run');
const customMessage = valueOf('-m') ?? valueOf('--message');

function exec(command, { capture = false } = {}) {
  const result = spawnSync(command, {
    cwd: root,
    shell: true,
    stdio: capture ? 'pipe' : 'inherit',
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function must(command, opts) {
  const result = exec(command, opts);
  if (result.status !== 0) {
    console.error(`\n✖ failed: ${command}`);
    process.exit(result.status);
  }
  return result;
}

function step(label, fn) {
  console.log(`\n▶ ${label}`);
  return fn();
}

function autoMessage() {
  const files = must('git status --porcelain', { capture: true })
    .stdout.trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => line.slice(3).trim());
  const scopes = [...new Set(files.map((f) => f.split('/').slice(0, 2).join('/')))];
  const shown = scopes.slice(0, 4).join(', ');
  return `chore: update ${files.length} file(s)${shown ? ` (${shown})` : ''}`;
}

console.log(`Ship start${dryRun ? ' [dry-run]' : ''}`);

if (!deployOnly) {
  const status = must('git status --porcelain', { capture: true }).stdout.trim();
  const branch = must('git rev-parse --abbrev-ref HEAD', { capture: true }).stdout.trim();

  if (status) {
    if (!skipVerify && !dryRun) {
      step('verify: astro check', () => must('npx astro check'));
      step('verify: unit tests', () => must('npx vitest run'));
    } else {
      console.log(`\n▶ verify ${dryRun ? 'would run (dry-run)' : 'skipped (--no-verify)'}`);
    }
    if (dryRun) {
      console.log('\n▶ would run: git add -A');
    } else {
      step('git add -A', () => must('git add -A'));
    }
    const message = customMessage ?? autoMessage();
    if (dryRun) {
      console.log(`would commit: ${message}`);
    } else {
      step(`git commit`, () => must(`git commit -m ${JSON.stringify(message)}`));
    }
  } else {
    console.log('\n▶ working tree clean — nothing to commit');
  }

  const upstream = exec('git rev-parse --abbrev-ref --symbolic-full-name @{u}', { capture: true });
  const pushCommand = upstream.status === 0 ? 'git push' : `git push -u origin ${branch}`;
  if (dryRun) {
    console.log(`\nwould push: ${pushCommand}`);
  } else {
    step('git push', () => must(pushCommand));
  }
}

if (dryRun) {
  console.log('\nwould run: npm run deploy');
} else {
  step('deploy', () => must('npm run deploy'));
  console.log('\n✔ ship complete');
}
