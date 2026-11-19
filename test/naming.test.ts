/**
 * One name, everywhere.
 *
 * The plugin was renamed from `dsh-heal` to `dsh-healer`, and the registry
 * settled the package half of that argument: `dsh-heal` belongs to a different
 * DSH plugin author, so the published name cannot move back and `dsh-healer` is
 * the only spelling this project can ship. What a rename leaves behind is drift
 * — a patch id, a repository URL, a locale title and a log line each spelling
 * the product slightly differently — and that drift is what a reader meets
 * first.
 *
 * Two rules are pinned here, and they are deliberately different:
 *
 *   1. **Package identifiers are `dsh-healer`.** The npm name, the Cordis plugin
 *      name, the patch row's id and name, and the GitHub repository. These are
 *      load-bearing: a mismatch means the profile loads a row named one thing
 *      into a slot registered under another.
 *   2. **The display name is `Heal`.** It is what the plugin list, the settings
 *      card, the detail page and the `/heal` command say. It is *not* the
 *      package name, and making them agree would be the wrong fix: the built-in
 *      plugins are titled as capabilities ("Session search", "Voice input"), not
 *      as npm packages.
 *
 * The retired token itself is scanned for, because a stale `dsh-heal` in a badge
 * URL or an issue link is invisible in review and wrong for every reader.
 */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vite-plus/test';

import { name as pluginName } from '../src/index.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Directories that are not repository content. */
const SKIP = new Set(['.git', 'node_modules', 'coverage', '.preview-review']);

/** Files worth scanning. */
const TEXT = /\.(ts|mts|mjs|js|json|md|yml|yaml|svg)$/;

/**
 * This guard necessarily spells the retired name in its own doc comment, so it
 * must not scan itself — the same reason `no-machine-paths` excludes its source.
 */
const SELF = 'naming.test.ts';

/**
 * The decision log is the one place the retired name may still appear.
 *
 * Recording *why* a name was rejected means quoting it, and a document that
 * cannot name the thing it is describing is worse than useless. Everywhere else —
 * shipped code, configuration, locale files, the README, workflow files — a
 * stale spelling is a live defect, so the exclusion stays this narrow.
 */
const HISTORICAL = new Set(['DECISIONS.md']);

/** Every file under the root that carries text the reader can see. */
function walk(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (SKIP.has(entry)) continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) found.push(...walk(path));
    else if (TEXT.test(entry) && entry !== SELF && !HISTORICAL.has(entry)) found.push(path);
  }
  return found;
}

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
  name: string;
  homepage?: string;
  repository?: { url?: string };
  bugs?: { url?: string };
};
const patch = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8');

/** The display name, which is deliberately not the package name. */
const DISPLAY_NAME = 'Heal';

/** The package identity every identifier must agree on. */
const PACKAGE_NAME = 'dsh-healer';

describe('naming · the package identity is one string', () => {
  it('publishes under the settled package name', () => {
    assert.equal(pkg.name, PACKAGE_NAME);
  });

  it('registers the Cordis plugin under the same name', () => {
    assert.equal(pluginName, PACKAGE_NAME);
  });

  it('inserts a patch row whose id and name are the package name', () => {
    // The composer resolves the row by `id` and the package by `name`; a
    // disagreement installs a plugin into a slot nothing reads.
    const ids = [...patch.matchAll(/^\s*-?\s*id:\s*'?([^'\s]+)'?/gm)].map((match) => match[1]);
    const names = [...patch.matchAll(/^\s*name:\s*'?([^'\s]+)'?/gm)].map((match) => match[1]);
    assert.deepEqual(ids, [PACKAGE_NAME], 'exactly one row, id equal to the package name');
    assert.deepEqual(names, [PACKAGE_NAME], 'that row loads the package by name');
  });

  it('points every repository link at the same GitHub repository', () => {
    for (const url of [pkg.homepage, pkg.repository?.url, pkg.bugs?.url]) {
      assert.equal(typeof url, 'string', 'every repository field is set');
      assert.match(url as string, /viztor\/dsh-healer(?:\.git)?(?:[#/]|$)/);
    }
  });
});

describe('naming · the display name is not the package name', () => {
  it('titles the plugin Heal in both locales', () => {
    for (const file of ['en.json', 'zh.json']) {
      const locale = JSON.parse(readFileSync(join(ROOT, 'locale', file), 'utf8')) as {
        meta?: { title?: string; description?: string };
      };
      assert.equal(locale.meta?.title, DISPLAY_NAME, `${file} title`);
      // Descriptions are user-visible prose, so they end with punctuation.
      assert.match(locale.meta?.description ?? '', /[.!。]$/u, `${file} description`);
    }
  });

  it('names the slash command after the display name', () => {
    const command = readFileSync(join(ROOT, 'src', 'command.ts'), 'utf8');
    assert.match(command, /name: 'heal'/);
  });
});

describe('naming · no stale identifier survives the rename', () => {
  it('never spells the retired package name', () => {
    // `dsh-heal` without the trailing `er`. A badge, an issue link or an npm URL
    // that spells it is wrong for every reader and invisible in review.
    const retired = /(?<![\w-])dsh-heal(?!er)/;
    const offenders: string[] = [];
    for (const path of walk(ROOT)) {
      const text = readFileSync(path, 'utf8');
      if (retired.test(text)) offenders.push(path.slice(ROOT.length + 1));
    }
    assert.deepEqual(offenders, []);
  });
});
