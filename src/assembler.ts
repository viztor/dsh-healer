/**
 * The cause-level fix: stop `BlockAssembler` fabricating an unnamed tool call.
 *
 * `BlockAssembler.assemble` builds a tool-call block from the deltas it saw:
 *
 * ```js
 * case "tool-call": return {
 *   type: "tool-call",
 *   id: partial.toolCallId ?? brandString(`call-${index}`),
 *   name: partial.toolCallName ?? "",   // <-- fabricates an empty name
 *   arguments: partial.toolCallArguments
 * };
 * ```
 *
 * When a provider streams a tool-call block but never a `name` delta, the
 * assembler invents `name: ""`. Every provider rejects that block, and because
 * the message is persisted, the rejection repeats on every later request — the
 * incident this plugin exists to repair.
 *
 * The healer's `tool-call-name` rule already drops such a block from the
 * outbound request, but that is a repair of a symptom: the poison is already in
 * the session, and dropping the call strands its tool result, which then needs a
 * second, whole-message repair. Dropping the block **at assembly** means the
 * malformed call never exists, so neither repair is needed.
 *
 * ## Why `assembled()` and not `assemble()`
 *
 * `assemble()` returns one block and has no way to express "no block". The
 * keep/drop decision lives in `assembled()`, which already filters blocks for
 * max-token truncation and prunes the replay envelope in step. This patch
 * extends that same decision with one more reason to drop a block, so emitted
 * blocks and replay metadata stay aligned — the invariant the original method
 * exists to protect.
 *
 * ## Scope
 *
 * The patch is installed on `BlockAssembler.prototype`, so it applies to every
 * assembly in the host. That is deliberate and narrow: it changes only how a
 * block that was never named is treated, and it never touches a request, a
 * message list, or a caller's options. The auto-review reviewer assembles its
 * own output through the same class, but it emits text and reasoning blocks, so
 * the filter never fires for it.
 *
 * @module dsh-healer/assembler
 */

/** The block shape the assembler emits. */
interface AssembledBlock {
  readonly type?: unknown;
  readonly name?: unknown;
  readonly [key: string]: unknown;
}

/** The replay envelope the assembler carries alongside its blocks. */
interface ReplayEnvelope {
  readonly blocks?: readonly unknown[];
  readonly [key: string]: unknown;
}

/** The assembled result. */
interface AssembledResult {
  readonly blocks: readonly AssembledBlock[];
  readonly replay: ReplayEnvelope | undefined;
}

/**
 * The structural view of a `BlockAssembler` instance this patch needs.
 *
 * Declared rather than imported so the patch is testable against a fake
 * assembler, with no dependency on the harness being installed.
 */
export interface AssemblerLike {
  readonly order: readonly number[];
  assemble(partial: unknown, index: number): AssembledBlock;
  mustGet(index: number): unknown;
  readonly finish: { readonly kind: string };
  readonly _replayState: ReplayEnvelope | undefined;
}

/** Key under which the installed patch records itself on the prototype. */
export const ASSEMBLER_PATCH_MARKER = Symbol.for('dsh-healer.assembler-patched');

/**
 * Whether a block is a tool call the model never named.
 *
 * A `name` that is missing, empty, or whitespace-only is unusable: no provider
 * accepts it, and no repair short of removal is safe — substituting a name would
 * send a real invocation the model never requested.
 */
export function isUnnamedToolCall(block: AssembledBlock): boolean {
  if (block.type !== 'tool-call') return false;
  const name = block.name;
  return typeof name !== 'string' || name.trim().length === 0;
}

/**
 * The keep/drop decision, extended with the unnamed-tool-call reason.
 *
 * Mirrors the original `assembled()` exactly, with one extra filter. Kept as a
 * pure function of the assembler's own state so it can be tested without the
 * harness.
 */
export function assembleWithDrop(
  assembler: AssemblerLike,
  fallback?: () => AssembledResult,
): AssembledResult {
  // The patch reimplements a private method, so it reads fields the class does
  // not promise to keep. If the shape has changed, fall back to the original
  // rather than throwing inside a stream — a degraded cause fix is far better
  // than a broken assembly.
  if (
    !Array.isArray(assembler.order) ||
    typeof assembler.assemble !== 'function' ||
    typeof assembler.mustGet !== 'function'
  ) {
    if (fallback !== undefined) return fallback.call(assembler);
    throw new Error(
      'dsh-healer: BlockAssembler internals do not match the shape this patch expects; ' +
        'refusing to assemble with a patch that cannot read them',
    );
  }

  const all = assembler.order.map((index) => assembler.assemble(assembler.mustGet(index), index));
  const usable = all.map((block) => !isUnnamedToolCall(block));
  const kept =
    assembler.finish.kind === 'max-tokens'
      ? all.map((block) => block.type !== 'tool-call')
      : undefined;
  const keep =
    kept === undefined
      ? usable
      : all.map((_, index) => kept[index] === true && usable[index] === true);
  const blocks = all.filter((_, index) => keep[index] === true);
  const envelope = assembler._replayState;
  if (envelope?.blocks === undefined) return { blocks, replay: envelope };
  if (envelope.blocks.length !== all.length) return { blocks, replay: undefined };
  return {
    blocks,
    replay: keep.every(Boolean)
      ? envelope
      : {
          ...envelope,
          blocks: envelope.blocks.filter((_, index) => keep[index] === true),
        },
  };
}

/** The prototype surface the patch installs on. */
export interface AssemblerTarget {
  [key: PropertyKey]: unknown;
  assembled?: () => AssembledResult;
}

/** What `installAssemblerPatch` returns so the caller can restore the method. */
export interface AssemblerPatchHandle {
  dispose(): void;
}

/**
 * Install the assembler patch once.
 *
 * Idempotent: a second install returns the existing handle rather than wrapping
 * the wrapper, so a repeated `apply` cannot stack filters.
 */
export function installAssemblerPatch(target: AssemblerTarget): AssemblerPatchHandle {
  const existing = target[ASSEMBLER_PATCH_MARKER] as AssemblerPatchHandle | undefined;
  if (existing !== undefined) return existing;

  const original = target.assembled;
  if (typeof original !== 'function') {
    throw new Error(
      'dsh-healer: BlockAssembler.prototype.assembled is not a function; the DSH version may ' +
        'have changed. Refusing to install a patch that would silently no-op.',
    );
  }

  const patched = function assembled(this: AssemblerLike): AssembledResult {
    return assembleWithDrop(this, original);
  };
  Object.defineProperty(patched, 'name', { value: 'assembled', configurable: true });
  target.assembled = patched;

  let disposed = false;
  const handle: AssemblerPatchHandle = {
    dispose() {
      if (disposed) return;
      disposed = true;
      if (target.assembled === patched) target.assembled = original;
      delete target[ASSEMBLER_PATCH_MARKER];
    },
  };
  Object.defineProperty(target, ASSEMBLER_PATCH_MARKER, {
    value: handle,
    configurable: true,
    enumerable: false,
    writable: true,
  });
  return handle;
}
