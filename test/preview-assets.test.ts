/**
 * Feature previews must match the built-in DSH convention.
 *
 * A plugin's detail document may open with one 640×300 illustration per UI
 * language. The page renders it through an `<img>` element, so the SVG has to be
 * self-contained: geometry only, no font, no stylesheet, no script, no handler,
 * no remote reference. A forgotten Chinese file or an identical translation is
 * just as much a defect as a 641-pixel canvas.
 *
 * This is a port of the DeepSeek Harness validator
 * (`scripts/plugin-preview-assets.spec.ts`, which also owns the published rules),
 * narrowed to this repository's `docs/*.svg` and re-expressed without jsdom: the
 * package has no dependencies by design, so the document is read with a
 * tag/attribute scanner instead of a DOM. The scanner is deliberately small —
 * every element starts with a name, attributes are quoted, and comments are
 * stripped — which is exactly the subset a valid SVG preview uses.
 */

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vite-plus/test';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DOCS = join(ROOT, 'docs');

/** Combined size of one language pair; the Host serves each file on its own. */
const MAX_PAIR_BYTES = 1024 * 1024;

/**
 * Elements a preview may not contain.
 *
 * `text` and the animation elements would render differently under font
 * substitution and inside `<img>`; `script`, `style` and handlers would make the
 * file executable content rather than an image.
 */
const FORBIDDEN = new Set([
  'script',
  'style',
  'foreignObject',
  'text',
  'animate',
  'animateTransform',
  'animateMotion',
  'set',
]);

/** Elements that draw on their own, without children. */
const DRAWABLE = new Set(['path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon']);

/** The one non-geometry reference the specification allows: an embedded brand asset. */
const EMBEDDED_IMAGE = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z\d+/]+=*$/u;

/** One start tag: its element name and its attributes in source order. */
interface Element {
  name: string;
  attributes: { name: string; value: string }[];
}

/** A start tag, including `/` in attribute text and excluding a `>` inside a quoted value. */
const TAG = /<([A-Za-z][\w:.-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)\/?>/gu;

/** One quoted attribute. Unquoted values are not valid XML and are not accepted. */
const ATTRIBUTE = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu;

/** Read every start tag of a document, comments removed. */
function parseElements(svg: string): Element[] {
  const source = svg.replace(/<!--[\s\S]*?-->/gu, '');
  return [...source.matchAll(TAG)].map((match) => ({
    name: match[1] ?? '',
    attributes: [...(match[2] ?? '').matchAll(ATTRIBUTE)].map((attribute) => ({
      name: attribute[1] ?? '',
      value: attribute[2] ?? attribute[3] ?? '',
    })),
  }));
}

/** The value of one attribute of an element, or `undefined`. */
function attribute(element: Element, name: string): string | undefined {
  return element.attributes.find((entry) => entry.name === name)?.value;
}

/** Every id an element carries. */
function idsOf(elements: Element[]): Set<string> {
  return new Set(
    elements.flatMap((element) =>
      element.attributes.filter((entry) => entry.name === 'id').map((entry) => entry.value),
    ),
  );
}

/** A reference a preview must resolve locally: `url(#id)` and any `href` form. */
function referencesOf(name: string, value: string): string[] {
  const references = [...value.matchAll(/url\(([^)]+)\)/gu)].map((match) =>
    (match[1] ?? '').replace(/['"]/gu, '').trim(),
  );
  if (name === 'href' || name.endsWith(':href')) references.push(value);
  return references;
}

/** Group `docs/*.svg` into `<stem>.svg` + `<stem>.zh.svg` pairs by file name. */
function discoverPairs(): Map<string, { en?: string; zh?: string }> {
  const pairs = new Map<string, { en?: string; zh?: string }>();
  if (!existsSync(DOCS)) return pairs;
  for (const name of readdirSync(DOCS).sort()) {
    if (!name.endsWith('.svg')) continue;
    const stem = name.slice(0, -'.svg'.length);
    const chinese = stem.endsWith('.zh');
    const base = chinese ? stem.slice(0, -'.zh'.length) : stem;
    const pair = pairs.get(base) ?? {};
    if (chinese) pair.zh = name;
    else pair.en = name;
    pairs.set(base, pair);
  }
  return pairs;
}

/** Assert one file is a self-contained 640×300 preview. */
function assertPreview(path: string, svg: string): void {
  const elements = parseElements(svg);

  // A document whose tags do not all parse would silently pass every other
  // assertion against a truncated element list. A DOM parser would report this as
  // `parsererror`; the count comparison is the scanner's equivalent.
  const startTags = (svg.replace(/<!--[\s\S]*?-->/gu, '').match(/<[A-Za-z]/gu) ?? []).length;
  assert.equal(elements.length, startTags, `${path}: every start tag must parse`);

  const root = elements[0];
  assert.ok(root, `${path}: no root element`);
  assert.equal(root.name, 'svg', `${path}: root element`);
  assert.equal(attribute(root, 'xmlns'), 'http://www.w3.org/2000/svg', `${path}: SVG namespace`);
  assert.equal(attribute(root, 'width'), '640', `${path}: fixed canvas width`);
  assert.equal(attribute(root, 'height'), '300', `${path}: fixed canvas height`);
  assert.equal(attribute(root, 'viewBox'), '0 0 640 300', `${path}: fixed viewBox`);

  assert.ok(
    elements.some((element) => DRAWABLE.has(element.name)),
    `${path}: needs at least one drawable shape`,
  );
  const forbidden = [
    ...new Set(elements.filter((element) => FORBIDDEN.has(element.name)).map(({ name }) => name)),
  ];
  assert.deepEqual(forbidden, [], `${path}: forbidden element(s)`);

  const ids = idsOf(elements);
  const unresolved: string[] = [];
  for (const element of elements) {
    for (const entry of element.attributes) {
      assert.doesNotMatch(
        entry.name,
        /^on/iu,
        `${path}: ${element.name} carries an event handler (${entry.name})`,
      );
      for (const reference of referencesOf(entry.name, entry.value)) {
        if (
          element.name === 'image' &&
          entry.name.endsWith('href') &&
          EMBEDDED_IMAGE.test(reference)
        )
          continue;
        if (!reference.startsWith('#') || !ids.has(reference.slice(1))) {
          unresolved.push(`${element.name} ${entry.name}="${reference}"`);
        }
      }
    }
  }
  assert.deepEqual(unresolved, [], `${path}: unresolved reference(s)`);
}

const pairs = discoverPairs();

describe('feature previews', () => {
  it('finds at least one preview pair, so the checks cannot pass vacuously', () => {
    assert.ok(
      pairs.size > 0,
      'no docs/*.svg preview found; the pair check would pass on an empty corpus',
    );
  });

  it('declares every preview as both an English and a Chinese file', () => {
    const incomplete: string[] = [];
    for (const [stem, pair] of pairs) {
      if (pair.en !== `${stem}.svg` || pair.zh !== `${stem}.zh.svg`) {
        incomplete.push(`docs/${stem}: ${JSON.stringify(pair)}`);
      }
    }
    assert.deepEqual(incomplete, [], 'a preview needs docs/<stem>.svg and docs/<stem>.zh.svg');
  });

  for (const [stem, pair] of pairs) {
    it(`keeps docs/${stem} a self-contained 640×300 SVG pair`, () => {
      const sources: string[] = [];
      let bytes = 0;
      for (const name of [pair.en, pair.zh]) {
        assert.ok(name, `docs/${stem}: preview pair is incomplete`);
        const path = `docs/${name}`;
        const svg = readFileSync(join(DOCS, name), 'utf8');
        sources.push(svg);
        bytes += statSync(join(DOCS, name)).size;
        assertPreview(path, svg);
      }
      assert.ok(
        bytes <= MAX_PAIR_BYTES,
        `docs/${stem}: the pair is ${bytes} bytes, over ${MAX_PAIR_BYTES}`,
      );
      // The Chinese variant carries translated lettering; identical files mean the
      // translation was forgotten.
      assert.notEqual(
        sources[0],
        sources[1],
        `docs/${stem}: the English and Chinese files are identical`,
      );
    });
  }
});
