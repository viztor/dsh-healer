/**
 * Unit matrix for the `orphan-tool-call` rule.
 *
 * Import isolation: this file imports its own rule module, the test runner and
 * `node:assert` — nothing else. The engine's phase ordering, replacement
 * cascading and role-skip reporting live in `test/engine*.test.ts` and are
 * deliberately not duplicated here.
 *
 * @module dsh-healer/test/rules/orphan-tool-call.test
 */

import { describe, it } from 'vite-plus/test';
import assert from 'node:assert/strict';

import { detect, id, repair, roles, rule } from '../../src/rules/orphan-tool-call.ts';
import type { DetectContext, MessageLike } from '../../src/types.ts';

/** A message that also carries arbitrary fields; the rule is defensive, so may pass more. */
type Bag = MessageLike & Record<string, unknown>;

const assistant = (content: readonly unknown[], extra: Record<string, unknown> = {}): Bag => ({
  role: 'assistant',
  content,
  ...extra,
});
const tool = (callId: unknown, content: readonly unknown[] = []): Bag =>
  ({
    role: 'tool',
    ...(callId === undefined ? {} : { toolCallId: callId }),
    content,
  }) as Bag;
const user = (text = 'next'): Bag => ({ role: 'user', content: [{ type: 'text', text }] });
const call = (callId: unknown, name = 'bash'): Record<string, unknown> => ({
  type: 'tool-call',
  id: callId,
  name,
  arguments: '{}',
});

/**
 * The (message, context) pair the engine hands a message rule.
 *
 * `listIndex` defaults to `index`, which is the shipped rule set's case (no
 * earlier message rule has dropped anything); the tests that need the two to
 * differ pass it explicitly.
 */
function view(
  messages: readonly unknown[],
  index: number,
  over: { readonly index?: number; readonly listIndex?: number } = {},
): readonly [unknown, DetectContext] {
  return [
    messages[index],
    {
      phase: 'message',
      index: over.index ?? index,
      ...('listIndex' in over ? { listIndex: over.listIndex } : { listIndex: index }),
      messages,
      survivingToolCallIds: new Set<string>(),
    } as DetectContext,
  ] as const;
}

/** Judge the message at `index`. */
function judge(messages: readonly unknown[], index = 0) {
  return detect(...view(messages, index));
}

describe('orphan-tool-call · module surface', () => {
  it('exports the documented identity', () => {
    assert.equal(id, 'orphan-tool-call');
    assert.deepEqual(roles, ['assistant']);
  });

  it('exports a message rule, enabled by default, scoped to assistant', () => {
    assert.equal(rule.id, 'orphan-tool-call');
    assert.equal(rule.kind, 'message');
    assert.equal(rule.enabledByDefault, true);
    assert.deepEqual(rule.roles, ['assistant']);
    assert.equal(typeof rule.detect, 'function');
    assert.equal(typeof rule.repair, 'function');
    assert.match(rule.description, /tool call/);
  });

  it('declares a role scope that excludes the roles that never send calls', () => {
    for (const role of ['system', 'developer', 'user', 'tool'] as const) {
      assert.ok(!(rule.roles ?? []).includes(role), `roles must not include "${role}"`);
    }
  });
});

describe('orphan-tool-call · an answered call survives', () => {
  it('does not report a call whose result follows immediately', () => {
    assert.equal(judge([assistant([call('c1')]), tool('c1'), user()]), undefined);
  });

  it('does not report when the result is the second tool message of the run', () => {
    // Parallel calls commit one result per message, in model order.
    const messages = [assistant([call('c1')]), tool('other'), tool('c1'), user()];
    assert.equal(judge(messages), undefined);
  });

  it('does not report a run of parallel calls all answered', () => {
    const messages = [
      assistant([call('c1'), call('c2'), call('c3')]),
      tool('c1'),
      tool('c2'),
      tool('c3'),
      user(),
    ];
    assert.equal(judge(messages), undefined);
  });

  it('does not report when the matching result is first and others follow', () => {
    const messages = [assistant([call('c1')]), tool('c1'), tool('c2'), user()];
    assert.equal(judge(messages), undefined);
  });
});

describe('orphan-tool-call · a call the next message never answers', () => {
  it('reports a call followed directly by a user message', () => {
    const finding = judge([assistant([call('call-9')]), user()]);
    assert.ok(finding, 'a call with no result before the conversation moves on is an orphan');
    assert.equal(finding.ruleId, 'orphan-tool-call');
    assert.equal(finding.messageIndex, 0);
    assert.equal(finding.blockIndex, 0);
    assert.match(finding.reason, /call-9/);
    assert.match(finding.reason, /no tool result/);
  });

  it('reports a call whose result answers a different id', () => {
    assert.ok(judge([assistant([call('c1')]), tool('c2'), user()]));
  });

  it('reports one orphan among several answered calls', () => {
    const finding = judge([
      assistant([call('c1'), call('c2'), call('c3')]),
      tool('c1'),
      tool('c3'),
      user(),
    ]);
    assert.ok(finding);
    assert.deepEqual(finding.blockIndex, 1, 'the finding points at the orphan block');
    const detail = finding.detail as {
      blockIndexes: readonly number[];
      callIds: readonly string[];
    };
    assert.deepEqual(detail.blockIndexes, [1]);
    assert.deepEqual(detail.callIds, ['c2']);
  });

  it('reports every orphan when none is answered', () => {
    const finding = judge([assistant([call('c1'), call('c2')]), user()]);
    assert.ok(finding);
    const detail = finding.detail as {
      blockIndexes: readonly number[];
      callIds: readonly string[];
    };
    assert.deepEqual(detail.blockIndexes, [0, 1]);
    assert.deepEqual(detail.callIds, ['c1', 'c2']);
    assert.match(finding.reason, /2 tool calls/);
  });

  it('reports a call answered only after an intervening assistant turn', () => {
    // Position is the provider's contract: a result with a later turn between does
    // not answer the call, and a rule cannot move blocks between messages.
    const messages = [
      assistant([call('c1')]),
      assistant([{ type: 'text', text: 'still here' }]),
      tool('c1'),
      user(),
    ];
    assert.ok(judge(messages));
  });

  it('reports a call answered only after an intervening user turn', () => {
    assert.ok(judge([assistant([call('c1')]), user(), tool('c1')]));
  });

  it('reports when the tool run is followed by another assistant message', () => {
    assert.ok(judge([assistant([call('c1')]), tool('other'), assistant([])]));
  });

  it('carries the whole judged message in the detail for the repair', () => {
    const message = assistant([call('c1')], { id: 'm-1' });
    const finding = detect(...view([message, user()], 0));
    assert.ok(finding);
    const detail = finding.detail as { message: Bag };
    assert.equal(detail.message, message, 'the repair rebuilds from the judged message');
  });
});

describe('orphan-tool-call · block tags and ids', () => {
  it('accepts the forward-compatible `tool_use` tag', () => {
    const finding = judge([
      assistant([{ type: 'tool_use', id: 'c1', name: 'bash', arguments: '{}' }]),
      user(),
    ]);
    assert.ok(finding);
    assert.equal(finding.blockIndex, 0);
  });

  it('ignores text, reasoning and image blocks', () => {
    const messages = [
      assistant([
        { type: 'reasoning', text: 'thinking' },
        { type: 'text', text: 'answer' },
        { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' },
      ]),
      tool('other'),
      user(),
    ];
    const finding = judge(messages);
    assert.ok(finding);
    assert.equal(finding.blockIndex, 2, 'the block index is the original content index');
  });

  it('reports nothing for a call with no id — another reader owns that defect', () => {
    for (const badId of [undefined, '', 7, null, {}, ['c1']]) {
      assert.equal(judge([assistant([call(badId)]), user()]), undefined);
    }
  });

  it('treats ids literally: no prefix or numeric parsing', () => {
    assert.ok(judge([assistant([call('call-3')]), tool('call-30'), user()]));
    assert.equal(judge([assistant([call('call-30')]), tool('call-30'), user()]), undefined);
  });

  it('compares ids case-sensitively', () => {
    assert.ok(judge([assistant([call('Call-3')]), tool('call-3'), user()]));
  });

  it('treats a whitespace-only id literally', () => {
    assert.equal(judge([assistant([call('   ')]), tool('   '), user()]), undefined);
    assert.ok(judge([assistant([call('   ')]), tool('c1'), user()]));
  });

  it('ignores a malformed tool message rather than throwing', () => {
    assert.ok(judge([assistant([call('c1')]), tool(7), user()]));
    assert.ok(judge([assistant([call('c1')]), 7, user()]));
  });
});

describe('orphan-tool-call · a call still in flight is not a defect', () => {
  // The rule may never repair the transcript boundary: a live tool dispatch
  // legitimately ends with an unanswered call, and `/heal` can be run at any
  // moment. The guard is "a non-tool message follows the run".

  it('reports nothing when the call is the last message', () => {
    assert.equal(judge([assistant([call('c1')])]), undefined);
  });

  it('reports nothing when the tool run reaches the end of the history', () => {
    const messages = [assistant([call('c1'), call('c2')]), tool('c1')];
    assert.equal(judge(messages), undefined, 'c2 may be dispatched but not yet committed');
  });

  it('reports nothing when the assistant message is the whole history', () => {
    assert.equal(judge([assistant([call('c1'), call('c2')])]), undefined);
  });

  it('does report once the conversation has moved past the run', () => {
    assert.ok(judge([assistant([call('c1')]), user()]));
    assert.ok(judge([assistant([call('c1')]), tool('c2'), user()]));
    assert.equal(
      judge([assistant([call('c1')]), tool('c1'), assistant([{ type: 'text', text: 'x' }])]),
      undefined,
      'an answered call is fine even when the run is followed by another assistant message',
    );
  });

  it('reports nothing for an earlier call whose run reaches the end of history', () => {
    // A tail run is the one ambiguous case; the whole run is skipped, not just
    // the last call.
    const messages = [user(), assistant([call('c1'), call('c2')]), tool('c1')];
    assert.equal(judge(messages, 1), undefined);
  });
});

describe('orphan-tool-call · list positions', () => {
  it('uses `listIndex` when the context supplies one', () => {
    const messages = [user(), assistant([call('c1')]), user()];
    // `index` is the original position; the engine also supplies the position in
    // the surviving list it hands the rule.
    const finding = detect(messages[1], {
      phase: 'message',
      index: 1,
      listIndex: 1,
      messages,
      survivingToolCallIds: new Set<string>(),
    });
    assert.ok(finding);
  });

  it('falls back to `index` when no `listIndex` is supplied', () => {
    const messages = [assistant([call('c1')]), user()];
    const ctx = {
      phase: 'message',
      index: 0,
      messages,
      survivingToolCallIds: new Set<string>(),
    } as DetectContext;
    assert.ok(detect(messages[0], ctx));
  });

  it('uses the list position, not the original index, after an earlier drop', () => {
    // The engine dropped a message before this one, so the original index (4) is
    // not a position in the list it hands the rule; `listIndex` (1) is.
    const messages = [user(), assistant([call('c1')]), user()];
    const finding = detect(messages[1], {
      phase: 'message',
      index: 4,
      listIndex: 1,
      messages,
      survivingToolCallIds: new Set<string>(),
    });
    assert.ok(finding);
    assert.equal(finding.messageIndex, 4, 'the finding still reports the original index');
  });

  it('reports nothing when the position is outside the list', () => {
    const messages = [assistant([call('c1')]), user()];
    for (const position of [-1, 2, 99]) {
      assert.equal(
        detect(messages[0], {
          phase: 'message',
          index: position,
          listIndex: position,
          messages,
          survivingToolCallIds: new Set<string>(),
        }),
        undefined,
      );
    }
  });

  it('reports nothing when the context carries no list', () => {
    const message = assistant([call('c1')]);
    assert.equal(detect(message, { phase: 'message', index: 0 } as never), undefined);
    assert.equal(detect(message), undefined);
  });
});

describe('orphan-tool-call · never throws on a hostile shape', () => {
  it('returns undefined for a non-message input', () => {
    for (const value of [undefined, null, 7, 'x', [], true]) {
      assert.doesNotThrow(() => detect(value as never));
      assert.equal(detect(value as never), undefined);
    }
  });

  it('returns undefined for a message without a content array', () => {
    assert.equal(judge([{ role: 'assistant' }, user()]), undefined);
    assert.equal(judge([{ role: 'assistant', content: null }, user()]), undefined);
    assert.equal(judge([{ role: 'assistant', content: 'x' }, user()]), undefined);
  });

  it('returns undefined when no block is tool-call shaped', () => {
    assert.equal(judge([assistant([{ type: 'text', text: 'x' }]), user()]), undefined);
    assert.equal(judge([assistant([]), user()]), undefined);
  });

  it('leaves role scoping to the engine: `detect` itself is role-blind', () => {
    // The engine never shows this rule a message outside `roles`, so reading
    // `.role` here would be dead code. The skip is asserted in the engine tests.
    const messages = [{ role: 'user', content: [call('c1')] }, user()];
    assert.ok(judge(messages), "scoping is the engine's job, not the rule's");
  });
});

describe('orphan-tool-call · repair', () => {
  it('keeps the rest of the message and removes only the orphan blocks', () => {
    const message = assistant([
      { type: 'reasoning', text: 'thinking' },
      call('c1'),
      { type: 'text', text: 'visible' },
      call('c2'),
    ]);
    const messages = [message, user()];
    const finding = judge(messages);
    assert.ok(finding);
    const decision = repair(finding);
    assert.equal(decision.action, 'replace');
    const value = (decision as { value: Bag }).value;
    assert.notEqual(value, message, 'the input message must not be mutated');
    assert.equal(value['role'], 'assistant');
    assert.deepEqual(
      (value['content'] as Bag[]).map((block) => block['type']),
      ['reasoning', 'text'],
      'the surviving blocks keep their order',
    );
  });

  it('leaves content: [] when every block was an orphan call', () => {
    // Every adapter the harness ships skips an assistant message that serialises
    // to nothing, so an empty turn is safely neutral — and a content replace is
    // the only repair the reactive projection can express.
    const finding = judge([assistant([call('c1'), call('c2')]), user()]);
    assert.ok(finding);
    const decision = repair(finding);
    assert.equal(decision.action, 'replace');
    assert.deepEqual((decision as { value: { content: unknown[] } }).value.content, []);
  });

  it('preserves every other field on the message', () => {
    const message = assistant([call('c1'), { type: 'text', text: 'keep' }], {
      id: 'm-7',
      source: { kind: 'model', provider: 'p', model: 'm' },
    });
    const finding = judge([message, user()]);
    assert.ok(finding);
    const value = (repair(finding) as { value: Bag }).value;
    assert.equal(value['id'], 'm-7');
    assert.deepEqual(value['source'], { kind: 'model', provider: 'p', model: 'm' });
  });

  it('does not mutate the judged message', () => {
    const message = assistant([call('c1'), { type: 'text', text: 'keep' }]);
    const snapshot = JSON.stringify(message);
    const finding = judge([message, user()]);
    assert.ok(finding);
    repair(finding);
    assert.equal(JSON.stringify(message), snapshot);
  });

  it('reports nothing on a second pass over the repaired list', () => {
    const messages = [assistant([call('c1'), { type: 'text', text: 'keep' }]), user()];
    const finding = judge(messages);
    assert.ok(finding);
    const repaired = (repair(finding) as { value: Bag }).value;
    const next = [repaired, messages[1]];
    assert.deepEqual(judgeWithIndex(next, 0), undefined);
  });

  it('keeps rather than drops when the detail cannot rebuild the message', () => {
    // A rule must never turn a missing payload into data loss. `keep` reports the
    // finding without applying anything, which the engine tolerates.
    for (const detail of [
      undefined,
      null,
      {},
      { message: null },
      { message: { content: null }, blockIndexes: [0] },
      { message: { content: [] }, blockIndexes: [] },
      { message: { content: [{ type: 'text' }] }, blockIndexes: [0] },
    ]) {
      assert.deepEqual(
        repair({ ruleId: id, reason: 'r', messageIndex: 0, detail } as never),
        { action: 'keep' },
        `detail ${JSON.stringify(detail)} must not be applied`,
      );
    }
  });

  it('applies through the exported rule entry point', () => {
    const finding = judge([assistant([call('c1')]), user()]);
    assert.ok(finding);
    assert.equal(rule.repair(finding, { phase: 'message', messages: [] }).action, 'replace');
  });
});

/** Judge with an explicit index (the second pass always starts at the message). */
function judgeWithIndex(messages: readonly unknown[], index: number) {
  return detect(...view(messages, index));
}
