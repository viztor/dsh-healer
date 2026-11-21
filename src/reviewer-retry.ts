/**
 * Retry a transiently failed **auxiliary** model call — in practice the
 * auto-review reviewer.
 *
 * ## Why this exists
 *
 * The reviewer is the one auxiliary call whose failure is not cosmetic. It runs
 * inside `tools/pre-execute`, before the tool body, and its throw is converted
 * into `AutoReviewFailedError`, so the tool call the model had already decided
 * to make never runs. Measured on 2026-11-20 in one live session log
 * (the keshangxian workspace, `session-65579c8e…`):
 *
 *   - the **agent loop's** request hit the same transport failure 13 times
 *     across 11 steps, and every single step still produced a message — the
 *     harness retries the agent loop's request;
 *   - the **reviewer** hit it 6 times in 53 tool calls and every one became a
 *     failed tool call, because `experimental-auto-review` calls
 *     `ctx.llm.stream()` exactly once and turns any terminal error into a
 *     denial (`dsh-experimental-auto-review/lib/index.js:494`, `:546-556`).
 *
 * The reviewer's request also bypasses both retry layers the host already has:
 * `dsh-llm-retry` listens on `agent/request-error`, which only the agent loop
 * dispatches (`dsh-agent-loop/lib/index.js:929`), and the Command Code
 * provider's transport budget hangs off the same event. An auxiliary call emits
 * neither, so one dropped connection is final.
 *
 * ## What is retried
 *
 * Only the terminal `finish` chunk's failure **code**, and only the five codes
 * the harness itself treats as transient for the agent loop
 * (`dsh-llm/lib/types/retry-policy.js`). A protocol violation, a bad credential
 * or a context-window rejection is not retried: repeating it would only delay
 * the same answer.
 *
 * ## Why the stream is buffered
 *
 * A retry is only sound before the consumer has seen anything, so chunks are
 * held until the attempt finishes. That is safe for the reviewer, which feeds
 * them into a `BlockAssembler` and reads only the final decision; the buffer is
 * capped so a caller that streams a large answer commits to its first attempt
 * instead of growing without bound. Nothing here applies to the agent loop's
 * own request — that path keeps the byte-identical pass-through it has always
 * had.
 *
 * @module dsh-healer/reviewer-retry
 */

/** The `purpose` value `dsh-experimental-auto-review` tags its request with. */
export const AUTO_REVIEW_PURPOSE = 'auto-review';

/** One raw chunk of the harness stream protocol, narrowed to what this module reads. */
export interface StreamChunk {
  readonly type?: unknown;
  readonly reason?: unknown;
  readonly [key: string]: unknown;
}

/**
 * The terminal failure codes the harness retries for the agent loop.
 *
 * Kept identical to `dsh-llm`'s default retry policy on purpose: a code the
 * host considers permanent for its own request must not be treated as
 * transient here, or the two layers would disagree about the same failure.
 */
export const RETRYABLE_FAILURE_CODES: readonly string[] = Object.freeze([
  'EMPTY_RESPONSE',
  'RATE_LIMIT',
  'SERVER',
  'TIMEOUT',
  'TRANSPORT',
]);

/**
 * The structural subset of `AbortSignal` this module needs.
 *
 * Declared rather than referenced as the global type because the plugin is
 * typechecked with `lib: ["ES2023"]` and `types: []`: no DOM, no `@types/node`.
 * The object passed by the host is a real `AbortSignal`, which satisfies this
 * shape.
 */
export interface AbortSignalLike {
  readonly aborted: boolean;
  addEventListener(
    type: 'abort',
    listener: () => void,
    options?: { readonly once?: boolean },
  ): void;
  removeEventListener(type: 'abort', listener: () => void): void;
}

/** How hard to retry one auxiliary call. */
export interface ReviewerRetryLimits {
  /** Retries **after** the first attempt; 2 means at most three attempts. */
  readonly maxRetries: number;
  /** First backoff; doubles per retry. */
  readonly baseDelayMs: number;
  /** Backoff cap. */
  readonly maxDelayMs: number;
  /** Stop buffering (and therefore retrying) past this many bytes. */
  readonly maxBufferedBytes: number;
  /**
   * Wall-clock budget for the whole retry loop.
   *
   * A `TIMEOUT` failure may already have spent minutes in one attempt (the
   * pi-ai adapter's idle timeout is 300 s); retrying it twice would turn one
   * tool call into a quarter-hour wait. The budget is checked before each retry,
   * so a slow first attempt consumes it and the failure is replayed instead.
   */
  readonly maxElapsedMs: number;
}

/**
 * Defaults.
 *
 * Two retries, 250 ms → 500 ms: the observed failures returned in 4–6 s, so a
 * short pause is enough to let a reset connection be replaced, and three
 * attempts bound the added latency to roughly a second of waiting. The buffer
 * cap is far above the reviewer's one-JSON-object answer and far below anything
 * a session could stream.
 */
export const DEFAULT_REVIEWER_RETRY_LIMITS: ReviewerRetryLimits = Object.freeze({
  maxRetries: 2,
  baseDelayMs: 250,
  maxDelayMs: 2_000,
  maxBufferedBytes: 1_048_576,
  maxElapsedMs: 60_000,
});

/** One retry decision, for the host's log. */
export interface RetryAttempt {
  readonly attempt: number;
  readonly code: string;
  readonly delayMs: number;
}

/**
 * When, and how hard, to retry an auxiliary call.
 *
 * `enabled()` is a function rather than a boolean because the operating mode
 * can change at runtime (`/heal auto on|off`): the layer must follow the same
 * live switch every other automatic path follows.
 */
export interface ReviewerRetryPolicy {
  /** The `purpose` values this applies to. */
  readonly purposes: readonly string[];
  readonly limits: ReviewerRetryLimits;
  /** Whether automatic recovery is armed right now. */
  enabled(): boolean;
  /** Called before each retry so the host can report it. */
  onRetry?(attempt: RetryAttempt): void;
}

/** Injectable timer and retry hook, so the tests never wait. */
export interface ReviewerRetryDeps {
  readonly delay?: (ms: number, signal: AbortSignalLike | undefined) => Promise<boolean>;
  /** Called before each retry, for the host's log. */
  readonly onRetry?: (attempt: RetryAttempt) => void;
  /** Clock injection, so the wall-clock budget is testable without waiting. */
  readonly now?: () => number;
}

/** Narrow a value to the abort-signal shape, or `undefined`. */
export function asAbortSignalLike(value: unknown): AbortSignalLike | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const candidate = value as Partial<AbortSignalLike>;
  if (typeof candidate.aborted !== 'boolean') return undefined;
  if (typeof candidate.addEventListener !== 'function') return undefined;
  if (typeof candidate.removeEventListener !== 'function') return undefined;
  return candidate as AbortSignalLike;
}

/** Whether a value is an async iterable — the only shape this module can wrap. */
export function isAsyncIterable(value: unknown): value is AsyncIterable<StreamChunk> {
  if (typeof value !== 'object' || value === null) return false;
  return (
    typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === 'function'
  );
}

/** The failure record of a terminal error chunk, or `undefined` when it is not one. */
function terminalFailure(chunk: StreamChunk): Record<string, unknown> | undefined {
  if (chunk.type !== 'finish') return undefined;
  const reason = chunk.reason;
  if (typeof reason !== 'object' || reason === null) return undefined;
  const record = reason as { kind?: unknown; failure?: unknown };
  if (record.kind !== 'error') return undefined;
  const failure = record.failure;
  if (typeof failure !== 'object' || failure === null) return undefined;
  return failure as Record<string, unknown>;
}

/** The retryable failure code of one chunk, or `undefined` when it is not one. */
export function retryableFailureCode(chunk: StreamChunk): string | undefined {
  const code = terminalFailure(chunk)?.code;
  if (typeof code !== 'string') return undefined;
  return RETRYABLE_FAILURE_CODES.includes(code) ? code : undefined;
}

/**
 * The provider's own back-off request, when it made one.
 *
 * `LlmFailure.providerRetryAfterMs` is populated from a `Retry-After` header. The
 * host's retry policy honours it for the agent loop; a reviewer retry that
 * ignored it would come back 250 ms into a limit the provider said lasts
 * seconds. `undefined` means "use the local backoff".
 */
export function retryAfterMsOf(chunk: StreamChunk): number | undefined {
  const value = terminalFailure(chunk)?.providerRetryAfterMs;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** The pause before retry number `attempt` (1-based), capped. */
export function retryDelayMs(attempt: number, limits: ReviewerRetryLimits): number {
  const safeAttempt = Number.isFinite(attempt) && attempt >= 1 ? Math.floor(attempt) : 1;
  const delay = limits.baseDelayMs * 2 ** (safeAttempt - 1);
  return Math.min(limits.maxDelayMs, delay);
}

/**
 * Wait `ms`, resolving `false` when the signal aborts first.
 *
 * A retry that ignores an abort would keep a cancelled turn alive for another
 * round-trip, which is the opposite of what the caller asked for.
 */
export function wait(ms: number, signal?: AbortSignalLike): Promise<boolean> {
  if (signal?.aborted === true) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: unknown;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = (): void => finish(false);
    timer = setTimeout(() => finish(true), ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** A cheap size estimate, so the buffer cap does not stringify every token. */
function chunkBytes(chunk: StreamChunk): number {
  const text = (chunk as { text?: unknown }).text;
  if (typeof text === 'string') return text.length;
  try {
    return JSON.stringify(chunk)?.length ?? 0;
  } catch {
    return 0;
  }
}

/**
 * Re-open the stream on every attempt, then replay the winning attempt.
 *
 * The first attempt uses the stream the seam already opened; later attempts
 * call `open()` again, which is what re-runs adapter selection and dispatch.
 * Chunks are buffered until the attempt finishes so a failed attempt never
 * reaches the consumer; once the buffer passes its cap the attempt is
 * committed, flushed, and left alone.
 *
 * @param open - opens one fresh attempt.
 * @param signal - the caller's abort signal, if it supplied one.
 * @param limits - retry budget and buffer cap.
 * @param deps - timer injection for tests.
 * @returns the chunks of the first attempt that finished, or of the last one.
 */
export async function* reviewerRetryStream(
  open: () => AsyncIterable<StreamChunk>,
  signal: AbortSignalLike | undefined,
  limits: ReviewerRetryLimits,
  deps: ReviewerRetryDeps = {},
): AsyncGenerator<StreamChunk, void, undefined> {
  const delay = deps.delay ?? wait;
  const now = deps.now ?? Date.now;
  const startedAt = now();
  for (let attempt = 0; ; attempt += 1) {
    const buffered: StreamChunk[] = [];
    let bufferedBytes = 0;
    let committed = false;
    let terminal = false;
    let failureChunk: StreamChunk | undefined;
    let failureCode: string | undefined;
    const iterator = open()[Symbol.asyncIterator]();
    try {
      // Drain past the terminal chunk instead of stopping at it. The reviewer's
      // own reader treats data after `finish` as a protocol violation
      // ("reviewer emitted data after its terminal finish"); stopping early
      // would hide that violation and silently accept a malformed stream.
      for (;;) {
        const next = await iterator.next();
        if (next.done === true) break;
        const chunk = next.value;
        if (committed) {
          yield chunk;
        } else {
          buffered.push(chunk);
          bufferedBytes += chunkBytes(chunk);
          if (bufferedBytes > limits.maxBufferedBytes) {
            // Too much to replay: commit to this attempt. A retry after this
            // point would duplicate work the consumer may already rely on.
            committed = true;
            yield* buffered;
            buffered.length = 0;
          }
        }
        if (terminal) {
          // A chunk after `finish`: never retry a malformed stream, and replay
          // it so the caller's own protocol check can fire.
          if (!committed) failureCode = undefined;
          continue;
        }
        if (chunk.type === 'finish') {
          terminal = true;
          if (!committed) {
            failureChunk = chunk;
            failureCode = retryableFailureCode(chunk);
          }
        }
      }
    } finally {
      // `finish` is terminal; close the source so adapter cleanup runs even
      // when the loop breaks early.
      await iterator.return?.();
    }

    if (failureCode === undefined) {
      if (!committed) yield* buffered;
      return;
    }
    if (signal?.aborted === true) {
      yield* buffered;
      return;
    }
    if (now() - startedAt >= limits.maxElapsedMs) {
      // A slow attempt (a 300 s idle timeout, say) has already spent the
      // budget; another round-trip would multiply the user's wait, not shorten it.
      yield* buffered;
      return;
    }
    if (attempt >= limits.maxRetries) {
      yield* buffered;
      return;
    }
    const requested = failureChunk === undefined ? undefined : retryAfterMsOf(failureChunk);
    // A provider asking for longer than this layer's cap is not a blip; the host
    // declines the retry in the same situation rather than come back too early.
    if (requested !== undefined && requested > limits.maxDelayMs) {
      yield* buffered;
      return;
    }
    const waitMs = requested ?? retryDelayMs(attempt + 1, limits);
    if (now() - startedAt + waitMs > limits.maxElapsedMs) {
      yield* buffered;
      return;
    }
    deps.onRetry?.({ attempt: attempt + 1, code: failureCode, delayMs: waitMs });
    if (!(await delay(waitMs, signal))) {
      yield* buffered;
      return;
    }
  }
}
