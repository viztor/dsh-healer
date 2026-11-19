/**
 * The marker-bridge identity guard.
 *
 * `markAgentLoopRequest` records the request object in a process-local
 * `WeakSet`, and `isAgentLoopRequest` reads membership from that same set. The
 * marker is therefore correct only while the bridge and the patched runtime are
 * the **same physical module**. A second copy of `@deepseek-ai/dsh-llm` — which a
 * `link:` install makes reachable, because the checkout carries its own dev copy
 * — would mark repaired requests in a set nothing reads, silently.
 *
 * The seam-identity guard cannot see this: with a live service the prototype is
 * derived from the service while the marker functions are imported. These tests
 * drive the resolution through `NODE_PATH`, which is exactly how the plugin
 * finds the host's copy at runtime.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, it } from 'vite-plus/test';

import { apply } from '../src/index.ts';
import { PATCH_MARKER } from '../src/patch.ts';

/** Root of a throwaway package root that holds a fake `@deepseek-ai/dsh-llm`. */
let fakeRoot = '';
/** Path of the fake module's entry, so the positive case can share its identity. */
let fakeEntry = '';
let savedNodePath: string | undefined;
let savedModuleOverride: string | undefined;

beforeAll(() => {
  fakeRoot = mkdtempSync(join(tmpdir(), 'dsh-healer-marker-'));
  const pkgDir = join(fakeRoot, 'node_modules', '@deepseek-ai', 'dsh-llm');
  mkdirSync(pkgDir, { recursive: true });
  fakeEntry = join(pkgDir, 'index.js');
  writeFileSync(
    join(pkgDir, 'package.json'),
    JSON.stringify({
      name: '@deepseek-ai/dsh-llm',
      version: '0.0.0-fake',
      type: 'module',
      exports: { '.': './index.js' },
    }),
  );
  writeFileSync(
    fakeEntry,
    [
      'export class LlmRuntime {',
      '  streamWithRegistration() { return { stream: true }; }',
      '}',
      'export function isAgentLoopRequest() { return false; }',
      'export function markAgentLoopRequest(request) { return request; }',
      'export default LlmRuntime;',
      '',
    ].join('\n'),
  );

  savedNodePath = process.env.NODE_PATH;
  savedModuleOverride = process.env.DSH_HEAL_LLM_MODULE;
  process.env.NODE_PATH = fakeRoot;
  delete process.env.DSH_HEAL_LLM_MODULE;
});

afterAll(() => {
  if (savedNodePath === undefined) delete process.env.NODE_PATH;
  else process.env.NODE_PATH = savedNodePath;
  if (savedModuleOverride === undefined) delete process.env.DSH_HEAL_LLM_MODULE;
  else process.env.DSH_HEAL_LLM_MODULE = savedModuleOverride;
  rmSync(fakeRoot, { recursive: true, force: true });
});

/** A live service of some *other* runtime class, with no commands/event bus. */
class ForeignRuntime {
  streamWithRegistration(): unknown {
    return { stream: true };
  }
}

/** Read the install marker from any prototype, without a cast at each use. */
function markerOf(prototype: object): unknown {
  return (prototype as unknown as Record<symbol, unknown>)[PATCH_MARKER];
}

function hostFor(service: unknown, warn: string[] = []) {
  return {
    get: (name: string) => (name === 'llm' ? service : undefined),
    logger: { info: () => {}, warn: (line: string) => warn.push(line) },
  };
}

describe('marker identity guard', () => {
  it('does not load the bridge at all when mode is off', async () => {
    // `mode: off` installs nothing, so it must not depend on marker resolution.
    // Pointing the override at a path that cannot be imported makes a load fail
    // loudly instead of merely going unnoticed; `apply` must still resolve.
    const saved = process.env.DSH_HEAL_LLM_MODULE;
    process.env.DSH_HEAL_LLM_MODULE = join(fakeRoot, 'does-not-exist.mjs');
    try {
      const foreign = new ForeignRuntime();
      const disposer = await apply(hostFor(foreign), { mode: 'off' });
      disposer();
      assert.equal(markerOf(ForeignRuntime.prototype), undefined);
    } finally {
      if (saved === undefined) delete process.env.DSH_HEAL_LLM_MODULE;
      else process.env.DSH_HEAL_LLM_MODULE = saved;
    }
  });
  it('installs but warns when the marker bridge resolves a different harness copy', async () => {
    // A mismatch degrades `heal` mode (a rewritten request loses its marker) but
    // does not affect reactive recovery, which is the default mode's whole path.
    // Refusing to load would trade a degraded marker for no recovery at all, so
    // the mismatch is reported and the install proceeds.
    const foreign = new ForeignRuntime();
    const warn: string[] = [];

    const disposer = await apply(hostFor(foreign, warn), {});

    assert.equal(
      warn.some((line) => line.includes('marker bridge resolved a different')),
      true,
      `expected a marker-mismatch warning, got: ${JSON.stringify(warn)}`,
    );
    assert.notEqual(markerOf(ForeignRuntime.prototype), undefined);
    disposer();
    assert.equal(markerOf(ForeignRuntime.prototype), undefined);
  });

  it('installs when the bridge and the live runtime are the same module', async () => {
    const fake = (await import(pathToFileURL(fakeEntry).href)) as {
      LlmRuntime: new () => object;
    };
    const service = new fake.LlmRuntime() as object;

    const disposer = await apply(hostFor(service), {});
    assert.notEqual(markerOf(fake.LlmRuntime.prototype), undefined);

    disposer();
    assert.equal(markerOf(fake.LlmRuntime.prototype), undefined);
  });

  it('accepts a host runtime that subclasses the harness class', async () => {
    // A host may serve a subclass, and patching the subclass's own method while
    // marking through the base module is correct: one module, one identity set.
    // An equality check would refuse this host, which is why the guard walks the
    // prototype chain instead.
    const fake = (await import(pathToFileURL(fakeEntry).href)) as {
      LlmRuntime: { new (): object; prototype: object };
    };
    class SubRuntime extends fake.LlmRuntime {}

    const disposer = await apply(hostFor(new SubRuntime()), {});
    assert.notEqual(markerOf(SubRuntime.prototype), undefined);

    disposer();
    assert.equal(markerOf(SubRuntime.prototype), undefined);
  });
});
