#!/usr/bin/env node
/**
 * 把 themes / controls 里的 i18n 从「读 Astro.locals」改成「接 t prop」。
 *
 * 边界检查器规定：store-owned 模板只能从 props 渲染，不能读 requests context，
 * 也不能 import src/i18n。因此由页面把绑定好语言的 t 传下来。
 *
 * 用法：node scripts/i18n-theme-props.mjs
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIRS = ['src/themes', 'src/features/storefront/controls'];
const CHILDREN = [
  'CatalogSort',
  'CatalogPagination',
  'ProductCard',
  'ProductGallery',
  'ProductPurchaseForm',
  'StoreSearch',
  'StoreCartControl',
  'StoreAccountControl',
  'StoreNav',
];

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith('.astro')) out.push(full);
  }
  return out;
}

let changed = 0;
for (const dir of DIRS) {
  for (const file of walk(join(ROOT, dir))) {
    let src = readFileSync(file, 'utf8');
    if (!src.includes('createTranslator')) continue;
    const before = src;

    // 1) 去掉 i18n import，改为从 props 取 t
    src = src.replace(/^import \{ createTranslator \} from '[^']+';\r?\n/m, '');
    src = src.replace(
      /const t = createTranslator\(Astro\.locals\.locale\);/,
      'const t = Astro.props.t;',
    );

    // 2) Props 加 t: Translator
    if (src.includes('interface Props')) {
      src = src.replace(/interface Props \{\r?\n/, 'interface Props {\n  t: Translator;\n');
    }

    // 3) 保证 Translator 类型已 import（仅 type import，符合边界规则）
    if (/import type \{[^}]*\} from '[^']*models';/.test(src)) {
      src = src.replace(
        /import type \{([^}]*)\} from '([^']*models)';/,
        (m, names, spec) => `import type {${names}, Translator } from '${spec}';`,
      );
    } else {
      let rel = relative(dirname(file), join(ROOT, 'src/features/storefront/models'))
        .split('\\')
        .join('/');
      if (!rel.startsWith('.')) rel = `./${rel}`;
      src = src.replace(
        /^---\r?\n/,
        `---\nimport type { Translator } from '${rel}';\n`,
      );
    }

    // 4) 主题内部子组件补 t={t}
    if (dir === 'src/themes') {
      for (const name of CHILDREN) {
        src = src.replace(new RegExp(`<${name}(?=[\\s/>])`, 'g'), `<${name} t={t}`);
      }
    }

    if (src !== before) {
      writeFileSync(file, src);
      changed++;
      console.log(`updated ${relative(ROOT, file)}`);
    }
  }
}

// 5) 归一化：const t 必须在所有 import 之后，且 type import 不能有 "X , Y"
for (const dir of DIRS) {
  for (const file of walk(join(ROOT, dir))) {
    let src = readFileSync(file, 'utf8');
    if (!src.includes('const t = Astro.props.t;')) continue;
    const before = src;

    src = src.replace(/\s+,\s*Translator/g, ', Translator');
    src = src.replace(/^const t = Astro\.props\.t;\r?\n/m, '');

    const importRe = /^import .*?;\r?$/gm;
    let last = null;
    for (const m of src.matchAll(importRe)) last = m;
    const at = last ? last.index + last[0].length : src.indexOf('---') + 3;
    src = `${src.slice(0, at)}\nconst t = Astro.props.t;${src.slice(at)}`;

    if (src !== before) {
      writeFileSync(file, src);
      console.log(`normalized ${relative(ROOT, file)}`);
    }
  }
}
console.log(`\nupdated ${changed} files`);
