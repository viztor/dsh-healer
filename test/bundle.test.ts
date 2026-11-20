/**
 * The **shipped artifact**, not the source tree.
 *
 * Every other test imports `src/`. The package entry is `lib/index.js`, a bundle
 * produced by `vp pack`, and nothing in the suite exercised it: a build that
 * dropped a module, inlined the wrong branch, or missed the reviewer-retry layer
 * would leave the suite green while the host loaded a broken plugin. The build
 * script only checks that the files exist.
 *
 * This file closes that gap for the behaviour that matters most in the field:
 * load the bundle the host actually loads and drive it through `applyWith` with
 * a fake prototype — no harness, no network, no host.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vite-plus/test';

import type { MarkerPort, PatchTarget, StreamOptions } from '../src/patch.ts';

/** One terminal error chunk with the given failure code. */
function finishErr(code: string) {
  return { type: 'finish', reason: { kind: 'error', failure: { code } } };
}

/** One clean terminal chunk. */
function finishOk() {
  return { type: 'finish', reason: { kind: 'completed' } };
}

/** The bundle's surface this file uses, typed against the source it was built from. */
interface ShippedBundle {
  readonly name: string;
  readonly inject: readonly string[];
  readonly apply: unknown;
  readonly Config: unknown;
  applyWith(
    rawConfig: unknown,
    deps: { readonly runtimePrototype: PatchTarget; readonly markers: MarkerPort },
  ): Promise<{ dispose(): void }>;
}

/**
 * Import by URL rather than a static specifier.
 *
 * The bundle has no declaration file (it is generated JavaScript), and a static
 * import of it fails `tsc` with TS7016. A computed specifier keeps the type
 * system out of the build output's way while still loading the real file.
 */
const bundle = (await import(new URL('../lib/index.js', import.meta.url).href)) as ShippedBundle;

type ReviewerTarget = PatchTarget & {
  streamWithRegistration(options: StreamOptions): unknown;
};

/** A prototype whose reviewer stream fails `failures` times, then succeeds. */
function reviewerPrototype(failures = 1): {
  readonly target: ReviewerTarget;
  readonly calls: () => number;
} {
  let calls = 0;
  const target: ReviewerTarget = {
    streamWithRegistration() {
      calls += 1;
      const chunks =
        calls <= failures
          ? [finishErr('TRANSPORT')]
          : [{ type: 'text-delta', text: 'allow' }, finishOk()];
      return (async function* () {
        for (const chunk of chunks) yield chunk;
      })();
    },
  };
  return { target, calls: () => calls };
}

/** Drain a stream the seam returned. */
async function drain(stream: unknown): Promise<unknown[]> {
  const types: unknown[] = [];
  for await (const chunk of stream as AsyncIterable<{ type?: unknown }>) types.push(chunk.type);
  return types;
}

const markers: MarkerPort = {
  isMarked: () => false,
  mark: <T>(value: T): T => value,
};

describe('the shipped lib/index.js bundle', () => {
  it('exports the loader contract and the config schema', () => {
    assert.equal(bundle.name, 'dsh-healer');
    assert.deepEqual([...bundle.inject], ['llm']);
    assert.equal(typeof bundle.apply, 'function');
    assert.equal(typeof bundle.applyWith, 'function');
    assert.notEqual(bundle.Config, undefined);
  });

  it('retries the auto-review reviewer when loaded as the host loads it', async () => {
    const { target, calls } = reviewerPrototype();
    const handle = await bundle.applyWith(
      { mode: 'fail-safe' },
      { runtimePrototype: target, markers },
    );
    try {
      const stream = target.streamWithRegistration({
        provider: 'p',
        model: 'm',
        messages: [],
        purpose: 'auto-review',
      });
      assert.deepEqual(await drain(stream), ['text-delta', 'finish']);
      assert.equal(calls(), 2, 'the bundle must carry the reviewer-retry layer');
    } finally {
      handle.dispose();
    }
  });

  it('honours the config switch and the non-reviewer scope in the bundle', async () => {
    const off = reviewerPrototype();
    const offHandle = await bundle.applyWith(
      { mode: 'fail-safe', reviewerRetry: false },
      { runtimePrototype: off.target, markers },
    );
    try {
      await drain(off.target.streamWithRegistration({ messages: [], purpose: 'auto-review' }));
      assert.equal(off.calls(), 1, 'reviewerRetry: false must reach the bundle');
    } finally {
      offHandle.dispose();
    }

    const title = reviewerPrototype();
    const titleHandle = await bundle.applyWith(
      { mode: 'fail-safe' },
      { runtimePrototype: title.target, markers },
    );
    try {
      await drain(title.target.streamWithRegistration({ messages: [], purpose: 'session-title' }));
      assert.equal(title.calls(), 1, 'a non-reviewer purpose must not be retried');
    } finally {
      titleHandle.dispose();
    }
  });

  it('does not retry the reviewer in check mode', async () => {
    const { target, calls } = reviewerPrototype();
    const handle = await bundle.applyWith({ mode: 'check' }, { runtimePrototype: target, markers });
    try {
      await drain(target.streamWithRegistration({ messages: [], purpose: 'auto-review' }));
      assert.equal(calls(), 1, 'check is audit-only in the shipped bundle too');
    } finally {
      handle.dispose();
    }
  });
});
