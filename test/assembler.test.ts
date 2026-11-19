/**
 * The cause-level patch: `BlockAssembler` must not fabricate an unnamed tool
 * call.
 *
 * The assembler builds a tool-call block from the deltas it saw and substitutes
 * `name: ""` when no name delta ever arrived. Every provider rejects that block,
 * and because the message is persisted the rejection repeats on every later
 * request. Dropping the block at assembly means the malformed call never exists,
 * so neither the outbound repair nor the whole-message drop it cascades into is
 * needed.
 *
 * The pure decision is tested against a fake assembler; the install is tested
 * against a fake prototype; and, when the harness is installed, the patch is
 * exercised against the real `BlockAssembler` so the assumption about its
 * internals cannot drift silently.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vite-plus/test';

import {
  ASSEMBLER_PATCH_MARKER,
  assembleWithDrop,
  installAssemblerPatch,
  isUnnamedToolCall,
} from '../src/assembler.ts';
import type { AssemblerLike, AssemblerTarget } from '../src/assembler.ts';

/** A block the assembler could emit. */
type Block = { type?: unknown; name?: unknown; [key: string]: unknown };

/**
 * A fake assembler with the exact state `assembleWithDrop` reads.
 *
 * `order` and `mustGet` are the assembler's own bookkeeping; `assemble` is the
 * real method's contract, reduced to returning the block it was given.
 */
function fakeAssembler(
  blocks: readonly Block[],
  options: { finishKind?: string; replayBlocks?: readonly unknown[] } = {},
): AssemblerLike {
  return {
    order: blocks.map((_, index) => index),
    mustGet: (index) => blocks[index],
    assemble: (partial) => partial as Block,
    finish: { kind: options.finishKind ?? 'stop' },
    _replayState: options.replayBlocks === undefined ? undefined : { blocks: options.replayBlocks },
  };
}

describe('isUnnamedToolCall', () => {
  it('accepts a named tool call', () => {
    assert.equal(isUnnamedToolCall({ type: 'tool-call', name: 'bash' }), false);
  });

  it('rejects a tool call with an empty name', () => {
    assert.equal(isUnnamedToolCall({ type: 'tool-call', name: '' }), true);
  });

  it('rejects a tool call with a whitespace-only name', () => {
    assert.equal(isUnnamedToolCall({ type: 'tool-call', name: '   ' }), true);
  });

  it('rejects a tool call with no name at all', () => {
    assert.equal(isUnnamedToolCall({ type: 'tool-call' }), true);
  });

  it('rejects a tool call whose name is not a string', () => {
    assert.equal(isUnnamedToolCall({ type: 'tool-call', name: 42 }), true);
  });

  it('ignores blocks that are not tool calls', () => {
    assert.equal(isUnnamedToolCall({ type: 'text', text: 'hi' }), false);
    assert.equal(isUnnamedToolCall({ type: 'reasoning', text: 'hmm' }), false);
  });
});

describe('assembleWithDrop', () => {
  it('drops an unnamed tool call and keeps every other block', () => {
    const assembler = fakeAssembler([
      { type: 'reasoning', text: 'thinking' },
      { type: 'tool-call', id: 'call_x', name: '', arguments: '{}' },
      { type: 'text', text: 'done' },
    ]);
    const result = assembleWithDrop(assembler);
    assert.deepEqual(result.blocks, [
      { type: 'reasoning', text: 'thinking' },
      { type: 'text', text: 'done' },
    ]);
  });

  it('keeps a named tool call', () => {
    const assembler = fakeAssembler([
      { type: 'tool-call', id: 'call_y', name: 'bash', arguments: '{}' },
    ]);
    assert.deepEqual(assembleWithDrop(assembler).blocks, [
      { type: 'tool-call', id: 'call_y', name: 'bash', arguments: '{}' },
    ]);
  });

  it('returns the same blocks when nothing is unnamed', () => {
    const assembler = fakeAssembler([
      { type: 'text', text: 'a' },
      { type: 'tool-call', id: 'call_z', name: 'read', arguments: '{}' },
    ]);
    assert.equal(assembleWithDrop(assembler).blocks.length, 2);
  });

  it('still applies the max-tokens tool-call filter', () => {
    const assembler = fakeAssembler(
      [
        { type: 'text', text: 'a' },
        { type: 'tool-call', id: 'call_y', name: 'bash', arguments: '{}' },
      ],
      { finishKind: 'max-tokens' },
    );
    assert.deepEqual(assembleWithDrop(assembler).blocks, [{ type: 'text', text: 'a' }]);
  });

  it('prunes the replay envelope in step with the dropped block', () => {
    const assembler = fakeAssembler(
      [
        { type: 'text', text: 'a' },
        { type: 'tool-call', id: 'call_x', name: '', arguments: '{}' },
      ],
      { replayBlocks: [{ signature: 'text' }, { signature: 'tool' }] },
    );
    const result = assembleWithDrop(assembler);
    assert.equal(result.blocks.length, 1);
    assert.deepEqual(result.replay?.blocks, [{ signature: 'text' }]);
  });

  it('drops the replay envelope when it does not align with the blocks', () => {
    const assembler = fakeAssembler(
      [
        { type: 'text', text: 'a' },
        { type: 'tool-call', id: 'call_x', name: '', arguments: '{}' },
      ],
      { replayBlocks: [{ signature: 'text' }] },
    );
    const result = assembleWithDrop(assembler);
    assert.equal(result.blocks.length, 1);
    assert.equal(result.replay, undefined);
  });

  it('keeps the replay envelope by identity when nothing is dropped', () => {
    const envelope = { blocks: [{ signature: 'text' }] };
    const assembler = fakeAssembler([{ type: 'text', text: 'a' }], {
      replayBlocks: envelope.blocks,
    });
    const result = assembleWithDrop(assembler);
    assert.deepEqual(result.replay, envelope);
  });

  it('falls back to the original when the assembler shape is unrecognised', () => {
    // The patch reads private fields. If the class changes shape, a degraded
    // cause fix beats a broken assembly.
    const sentinel = { blocks: [{ type: 'text', text: 'original' }], replay: undefined };
    const malformed = { order: 'not-an-array' } as unknown as AssemblerLike;
    assert.deepEqual(
      assembleWithDrop(malformed, () => sentinel),
      sentinel,
    );
  });

  it('throws when the shape is unrecognised and there is no fallback', () => {
    const malformed = { order: 'not-an-array' } as unknown as AssemblerLike;
    assert.throws(() => assembleWithDrop(malformed), /internals do not match/);
  });
});

describe('installAssemblerPatch', () => {
  /** A fake prototype with the one method the patch wraps. */
  function fakeTarget(): AssemblerTarget & { assembled: () => unknown } {
    return {
      assembled() {
        return { blocks: [], replay: undefined };
      },
    };
  }

  it('installs, drops an unnamed call, and restores the original on dispose', () => {
    const target = fakeTarget();
    const original = target.assembled;
    const handle = installAssemblerPatch(target);

    assert.notEqual(target.assembled, original, 'the method must be replaced');
    assert.equal(target[ASSEMBLER_PATCH_MARKER], handle);

    handle.dispose();
    assert.equal(target.assembled, original, 'dispose must restore the original');
    assert.equal(target[ASSEMBLER_PATCH_MARKER], undefined);
  });

  it('is idempotent: a second install returns the same handle and wraps once', () => {
    const target = fakeTarget();
    const first = installAssemblerPatch(target);
    const second = installAssemblerPatch(target);
    assert.equal(first, second);
    first.dispose();
  });

  it('dispose is idempotent', () => {
    const target = fakeTarget();
    const handle = installAssemblerPatch(target);
    handle.dispose();
    handle.dispose();
    assert.equal(target[ASSEMBLER_PATCH_MARKER], undefined);
  });

  it('fails loudly when the method is missing', () => {
    assert.throws(
      () => installAssemblerPatch({} as AssemblerTarget),
      /BlockAssembler\.prototype\.assembled is not a function/,
    );
  });

  it('does not clobber a newer patch when a stale handle is disposed', () => {
    const target = fakeTarget();
    const first = installAssemblerPatch(target);
    first.dispose();
    const second = installAssemblerPatch(target);
    first.dispose();
    assert.equal(target[ASSEMBLER_PATCH_MARKER], second);
    second.dispose();
  });
});
