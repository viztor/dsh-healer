/**
 * The auxiliary-call retry layer, tested without a harness.
 *
 * `reviewerRetryStream` is a pure function of `(open, signal, limits, deps)`, so
 * every case here is a scripted stream and a fake timer: no LlmRuntime, no
 * adapter, no network, no wall clock. The seam-level behaviour — that the
 * policy reaches the right calls and only those — lives in `patch.test.ts`.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vite-plus/test';

import {
  asAbortSignalLike,
  DEFAULT_REVIEWER_RETRY_LIMITS,
  isAsyncIterable,
  RETRYABLE_FAILURE_CODES,
  retryableFailureCode,
  retryAfterMsOf,
  retryDelayMs,
  reviewerRetryStream,
  wait,
} from '../src/reviewer-retry.ts';
import type { AbortSignalLike, ReviewerRetryLimits, StreamChunk } from '../src/reviewer-retry.ts';

/** A text delta, the shape the assembler consumes before the terminal chunk. */
function delta(text: string): StreamChunk {
  return { type: 'text-delta', text };
}

/** A clean terminal chunk. */
function finishOk(): StreamChunk {
  return { type: 'finish', reason: { kind: 'completed' } };
}

/** A terminal error chunk with the given failure code and optional failure fields. */
function finishErr(code: string, extra: Record<string, unknown> = {}): StreamChunk {
  return { type: 'finish', reason: { kind: 'error', failure: { code, message: code, ...extra } } };
}

/** A stream that yields the scripted chunks and records whether it was closed. */
function scripted(chunks: readonly StreamChunk[]): {
  readonly iterable: AsyncIterable<StreamChunk>;
  readonly closed: () => boolean;
} {
  let closed = false;
  return {
    iterable: {
      [Symbol.asyncIterator]() {
        let index = 0;
        return {
          async next(): Promise<IteratorResult<StreamChunk>> {
            if (index >= chunks.length) return { done: true, value: undefined };
            const value = chunks[index]!;
            index += 1;
            return { done: false, value };
          },
          async return(): Promise<IteratorResult<StreamChunk>> {
            closed = true;
            return { done: true, value: undefined };
          },
        };
      },
    },
    closed: () => closed,
  };
}

/** An `open()` that hands out one scripted stream per attempt. */
function attempts(...script: readonly (readonly StreamChunk[] | Error)[]): {
  readonly open: () => AsyncIterable<StreamChunk>;
  readonly opens: () => number;
} {
  let opened = 0;
  return {
    open() {
      const attempt = script[opened] ?? [];
      opened += 1;
      if (attempt instanceof Error) {
        return {
          [Symbol.asyncIterator]() {
            return {
              async next(): Promise<IteratorResult<StreamChunk>> {
                throw attempt;
              },
            };
          },
        };
      }
      return scripted(attempt).iterable;
    },
    opens: () => opened,
  };
}

/** A fake abort signal, so no DOM or Node global type is needed. */
function fakeSignal(): AbortSignalLike & { abort(): void } {
  const listeners = new Set<() => void>();
  let aborted = false;
  return {
    get aborted() {
      return aborted;
    },
    addEventListener(_type, listener) {
      listeners.add(listener);
    },
    removeEventListener(_type, listener) {
      listeners.delete(listener);
    },
    abort() {
      aborted = true;
      for (const listener of listeners) listener();
    },
  };
}

/** Drain an async iterable. */
async function collect(iterable: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return chunks;
}

/** Limits that never wait and retry `maxRetries` times. */
function limits(overrides: Partial<ReviewerRetryLimits> = {}): ReviewerRetryLimits {
  return { ...DEFAULT_REVIEWER_RETRY_LIMITS, baseDelayMs: 1, ...overrides };
}

describe('retryableFailureCode', () => {
  it('accepts exactly the codes the host retries for the agent loop', () => {
    assert.deepEqual([...RETRYABLE_FAILURE_CODES].sort(), [
      'EMPTY_RESPONSE',
      'RATE_LIMIT',
      'SERVER',
      'TIMEOUT',
      'TRANSPORT',
    ]);
    for (const code of RETRYABLE_FAILURE_CODES) {
      assert.equal(retryableFailureCode(finishErr(code)), code);
    }
  });

  it('rejects a permanent failure, a clean finish, and a non-terminal chunk', () => {
    assert.equal(retryableFailureCode(finishErr('INVALID_ARGUMENT')), undefined);
    assert.equal(retryableFailureCode(finishErr('CONTEXT_WINDOW_EXCEEDED')), undefined);
    assert.equal(retryableFailureCode(finishOk()), undefined);
    assert.equal(retryableFailureCode(delta('hi')), undefined);
    assert.equal(retryableFailureCode({}), undefined);
    assert.equal(retryableFailureCode({ type: 'finish' }), undefined);
    assert.equal(retryableFailureCode({ type: 'finish', reason: { kind: 'error' } }), undefined);
    assert.equal(
      retryableFailureCode({ type: 'finish', reason: { kind: 'error', failure: {} } }),
      undefined,
    );
    assert.equal(
      retryableFailureCode({ type: 'finish', reason: { kind: 'error', failure: { code: 7 } } }),
      undefined,
    );
  });
});

describe('retryAfterMsOf', () => {
  it('reads a positive provider back-off request', () => {
    assert.equal(retryAfterMsOf(finishErr('RATE_LIMIT', { providerRetryAfterMs: 1_200 })), 1_200);
  });

  it('ignores a missing, non-numeric, or non-positive value', () => {
    assert.equal(retryAfterMsOf(finishErr('RATE_LIMIT')), undefined);
    assert.equal(
      retryAfterMsOf(finishErr('RATE_LIMIT', { providerRetryAfterMs: '1200' })),
      undefined,
    );
    assert.equal(retryAfterMsOf(finishErr('RATE_LIMIT', { providerRetryAfterMs: 0 })), undefined);
    assert.equal(retryAfterMsOf(finishErr('RATE_LIMIT', { providerRetryAfterMs: -1 })), undefined);
    assert.equal(
      retryAfterMsOf(finishErr('RATE_LIMIT', { providerRetryAfterMs: Number.NaN })),
      undefined,
    );
    assert.equal(retryAfterMsOf(finishOk()), undefined);
    assert.equal(retryAfterMsOf(delta('hi')), undefined);
  });
});

describe('retryDelayMs', () => {
  it('doubles from the base and stops at the cap', () => {
    const base = {
      maxRetries: 2,
      baseDelayMs: 250,
      maxDelayMs: 2_000,
      maxBufferedBytes: 1,
      maxElapsedMs: 60_000,
    };
    assert.equal(retryDelayMs(1, base), 250);
    assert.equal(retryDelayMs(2, base), 500);
    assert.equal(retryDelayMs(3, base), 1_000);
    assert.equal(retryDelayMs(4, base), 2_000);
    assert.equal(retryDelayMs(9, base), 2_000);
  });

  it('treats a nonsense attempt number as the first one', () => {
    assert.equal(retryDelayMs(0, DEFAULT_REVIEWER_RETRY_LIMITS), 250);
    assert.equal(retryDelayMs(-3, DEFAULT_REVIEWER_RETRY_LIMITS), 250);
    assert.equal(retryDelayMs(Number.NaN, DEFAULT_REVIEWER_RETRY_LIMITS), 250);
  });
});

describe('wait', () => {
  it('resolves true when the timer wins', async () => {
    assert.equal(await wait(1), true);
  });

  it('resolves false immediately for an already-aborted signal', async () => {
    const signal = fakeSignal();
    signal.abort();
    assert.equal(await wait(1_000, signal), false);
  });

  it('resolves false when the signal aborts during the wait', async () => {
    const signal = fakeSignal();
    const pending = wait(1_000, signal);
    signal.abort();
    assert.equal(await pending, false);
  });
});

describe('asAbortSignalLike / isAsyncIterable', () => {
  it('accepts the abort-signal shape and rejects everything else', () => {
    assert.notEqual(asAbortSignalLike(fakeSignal()), undefined);
    assert.equal(asAbortSignalLike(undefined), undefined);
    assert.equal(asAbortSignalLike(null), undefined);
    assert.equal(asAbortSignalLike('signal'), undefined);
    assert.equal(asAbortSignalLike({ aborted: false }), undefined);
  });

  it('recognises async iterables only', () => {
    assert.equal(isAsyncIterable(scripted([]).iterable), true);
    assert.equal(isAsyncIterable('stream'), false);
    assert.equal(isAsyncIterable(null), false);
    assert.equal(isAsyncIterable({}), false);
    assert.equal(isAsyncIterable({ [Symbol.asyncIterator]: 1 }), false);
  });
});

describe('reviewerRetryStream', () => {
  it('replays the first attempt when it succeeds, and closes it', async () => {
    const first = scripted([delta('a'), finishOk()]);
    const script = attempts([delta('a'), finishOk()]);
    let opens = 0;
    const chunks = await collect(
      reviewerRetryStream(
        () => {
          opens += 1;
          return opens === 1 ? first.iterable : script.open();
        },
        undefined,
        limits(),
        { delay: async () => true },
      ),
    );
    assert.deepEqual(chunks, [delta('a'), finishOk()]);
    assert.equal(opens, 1, 'a successful first attempt must not be reopened');
    assert.equal(first.closed(), true, 'the terminal chunk must close the source');
  });

  it('discards a transient failure and replays the retried attempt', async () => {
    const script = attempts(
      [delta('discard me'), finishErr('TRANSPORT')],
      [delta('answer'), finishOk()],
    );
    const retries: unknown[] = [];
    const chunks = await collect(
      reviewerRetryStream(script.open, undefined, limits(), {
        delay: async () => true,
        onRetry: (attempt) => retries.push(attempt),
      }),
    );
    assert.deepEqual(chunks, [delta('answer'), finishOk()]);
    assert.equal(script.opens(), 2);
    assert.deepEqual(retries, [{ attempt: 1, code: 'TRANSPORT', delayMs: 1 }]);
  });

  it('does not retry a permanent failure', async () => {
    const script = attempts([finishErr('INVALID_ARGUMENT')]);
    const chunks = await collect(
      reviewerRetryStream(script.open, undefined, limits(), { delay: async () => true }),
    );
    assert.deepEqual(chunks, [finishErr('INVALID_ARGUMENT')]);
    assert.equal(script.opens(), 1);
  });

  it('surfaces the last failure after the budget is spent', async () => {
    const script = attempts(
      [finishErr('TRANSPORT')],
      [finishErr('TIMEOUT')],
      [finishErr('SERVER')],
    );
    const chunks = await collect(
      reviewerRetryStream(script.open, undefined, limits({ maxRetries: 2 }), {
        delay: async () => true,
      }),
    );
    assert.deepEqual(chunks, [finishErr('SERVER')]);
    assert.equal(script.opens(), 3, 'the first attempt plus two retries');
  });

  it('does not retry when the caller already aborted', async () => {
    const signal = fakeSignal();
    signal.abort();
    const script = attempts([finishErr('TRANSPORT')], [delta('never')]);
    const chunks = await collect(
      reviewerRetryStream(script.open, signal, limits(), {
        delay: async () => {
          throw new Error('the backoff must not run for an aborted call');
        },
      }),
    );
    assert.deepEqual(chunks, [finishErr('TRANSPORT')]);
    assert.equal(script.opens(), 1);
  });

  it('stops when the wall-clock budget is spent', async () => {
    // A 300 s idle timeout must not be retried twice: the first attempt has
    // already spent more than the budget.
    const script = attempts([finishErr('TIMEOUT')], [delta('never')]);
    const clock = [0, 60_001];
    let reads = 0;
    const chunks = await collect(
      reviewerRetryStream(script.open, undefined, limits(), {
        delay: async () => {
          throw new Error('the backoff must not run after the budget is spent');
        },
        now: () => clock[Math.min(reads++, clock.length - 1)]!,
      }),
    );
    assert.deepEqual(chunks, [finishErr('TIMEOUT')]);
    assert.equal(script.opens(), 1);
  });

  it('honours a provider retry-after instead of the local backoff', async () => {
    const script = attempts(
      [finishErr('RATE_LIMIT', { providerRetryAfterMs: 1_200 })],
      [finishOk()],
    );
    const delays: number[] = [];
    const chunks = await collect(
      reviewerRetryStream(script.open, undefined, limits(), {
        delay: async (ms) => {
          delays.push(ms);
          return true;
        },
      }),
    );
    assert.deepEqual(chunks, [finishOk()]);
    assert.deepEqual(delays, [1_200], 'the provider asked for 1.2 s, not the 1 ms base');
    assert.equal(script.opens(), 2);
  });

  it('declines a retry when the provider asks for longer than the cap', async () => {
    const script = attempts(
      [finishErr('RATE_LIMIT', { providerRetryAfterMs: 10_000 })],
      [finishOk()],
    );
    const chunks = await collect(
      reviewerRetryStream(script.open, undefined, limits({ maxDelayMs: 2_000 }), {
        delay: async () => {
          throw new Error('a retry-after above the cap must not be retried');
        },
      }),
    );
    assert.deepEqual(chunks, [finishErr('RATE_LIMIT', { providerRetryAfterMs: 10_000 })]);
    assert.equal(script.opens(), 1);
  });

  it('stops when the backoff would cross the wall-clock budget', async () => {
    // 59.9 s spent and a 200 ms backoff: the retry itself would overrun the
    // budget, so the failure is replayed without waiting.
    const script = attempts([finishErr('TRANSPORT')], [delta('never')]);
    const clock = [0, 59_900];
    let reads = 0;
    const chunks = await collect(
      reviewerRetryStream(script.open, undefined, limits({ baseDelayMs: 200 }), {
        delay: async () => {
          throw new Error('the backoff must not run when it would overrun the budget');
        },
        now: () => clock[Math.min(reads++, clock.length - 1)]!,
      }),
    );
    assert.deepEqual(chunks, [finishErr('TRANSPORT')]);
    assert.equal(script.opens(), 1);
  });

  it('treats a non-serialisable chunk as zero bytes', async () => {
    // The size estimate falls back to a cheap length; a chunk that cannot be
    // stringified must not throw inside the buffer accounting.
    const cyclic: Record<string, unknown> = { type: 'delta' };
    cyclic['self'] = cyclic;
    const script = attempts([cyclic as StreamChunk, finishOk()]);
    const chunks = await collect(
      reviewerRetryStream(script.open, undefined, limits({ maxBufferedBytes: 1 }), {
        delay: async () => true,
      }),
    );
    assert.equal(chunks.length, 2);
    assert.equal(chunks[0], cyclic);
  });

  it('stops when the backoff is interrupted by an abort', async () => {
    const script = attempts([finishErr('TRANSPORT')], [delta('never')]);
    const chunks = await collect(
      reviewerRetryStream(script.open, undefined, limits(), { delay: async () => false }),
    );
    assert.deepEqual(chunks, [finishErr('TRANSPORT')]);
    assert.equal(script.opens(), 1);
  });

  it('commits to an attempt once the buffer cap is crossed', async () => {
    const big = delta('x'.repeat(64));
    const script = attempts([big, finishErr('TRANSPORT')], [delta('never')]);
    const chunks = await collect(
      reviewerRetryStream(script.open, undefined, limits({ maxBufferedBytes: 8 }), {
        delay: async () => true,
      }),
    );
    assert.deepEqual(chunks, [big, finishErr('TRANSPORT')]);
    assert.equal(script.opens(), 1, 'an oversized stream must not be replayed');
  });

  it('replays a chunk that arrives after the terminal finish', async () => {
    // The reviewer's reader rejects data after `finish`; the wrapper must not
    // hide that violation by stopping at the terminal chunk.
    const script = attempts([finishOk(), delta('late')]);
    const chunks = await collect(
      reviewerRetryStream(script.open, undefined, limits(), { delay: async () => true }),
    );
    assert.deepEqual(chunks, [finishOk(), delta('late')]);
    assert.equal(script.opens(), 1);
  });

  it('does not retry a stream that emits after a failed finish', async () => {
    const script = attempts([finishErr('TRANSPORT'), delta('late')], [finishOk()]);
    const chunks = await collect(
      reviewerRetryStream(script.open, undefined, limits(), { delay: async () => true }),
    );
    assert.deepEqual(chunks, [finishErr('TRANSPORT'), delta('late')]);
    assert.equal(script.opens(), 1, 'a malformed stream must be surfaced, not retried');
  });

  it('propagates an iteration throw instead of retrying it', async () => {
    const script = attempts(new Error('middleware exploded'));
    await assert.rejects(
      () =>
        collect(reviewerRetryStream(script.open, undefined, limits(), { delay: async () => true })),
      /middleware exploded/,
    );
    assert.equal(script.opens(), 1);
  });

  it('passes a stream with no terminal chunk straight through', async () => {
    const script = attempts([delta('only')]);
    const chunks = await collect(
      reviewerRetryStream(script.open, undefined, limits(), { delay: async () => true }),
    );
    assert.deepEqual(chunks, [delta('only')]);
    assert.equal(script.opens(), 1);
  });

  it('closes the failed attempt before opening the next one', async () => {
    const closed: boolean[] = [];
    let opened = 0;
    const open = (): AsyncIterable<StreamChunk> => {
      opened += 1;
      const chunks = opened === 1 ? [finishErr('TRANSPORT')] : [finishOk()];
      const source = scripted(chunks);
      return {
        [Symbol.asyncIterator]() {
          const inner = source.iterable[Symbol.asyncIterator]();
          return {
            next: () => inner.next(),
            async return() {
              closed.push(true);
              return inner.return ? await inner.return() : { done: true, value: undefined };
            },
          };
        },
      };
    };
    await collect(reviewerRetryStream(open, undefined, limits(), { delay: async () => true }));
    assert.deepEqual(closed, [true, true], 'each attempt must be closed exactly once');
  });
});
