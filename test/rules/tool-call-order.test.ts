/**
 * Unit matrix for the `tool-call-order` rule.
 *
 * Import isolation: this file imports its own rule module, the test runner and
 * `node:assert` — nothing else. Engine ordering and the reactive projection are
 * covered in `test/engine*.test.ts` / `test/reactive.test.ts`.
 *
 * @module dsh-healer/test/rules/tool-call-order.test
 */

import { describe, it } from 'vite-plus/test';
import assert from 'node:assert/strict';

import { detect, id, repair, roles, rule } from '../../src/rules/tool-call-order.ts';
import type { DetectContext, MessageLike } from '../../src/types.ts';

type Bag = MessageLike & Record<string, unknown>;

const assistant = (content: readonly unknown[], extra: Record<string, unknown> = {}): Bag => ({
  role: 'assistant',
  content,
  ...extra,
});
const text = (value = 'line'): Record<string, unknown> => ({ type: 'text', text: value });
const reasoning = (value = 'thinking'): Record<string, unknown> => ({
  type: 'reasoning',
  text: value,
});
const call = (callId: string, name = 'bash'): Record<string, unknown> => ({
  type: 'tool-call',
  id: callId,
  name,
  arguments: '{}',
});

/** The (message, context) pair the engine hands a message rule. */
function view(message: unknown, index = 0): readonly [unknown, DetectContext] {
  return [
    message,
    {
      phase: 'message',
      index,
      listIndex: index,
      messages: [message],
      survivingToolCallIds: new Set<string>(),
    } as DetectContext,
  ] as const;
}

function judge(content: readonly unknown[]) {
  const message = assistant(content);
  return detect(...view(message));
}

/** The content the rule's repair would write. */
function repairedContent(content: readonly unknown[]): readonly unknown[] {
  const finding = judge(content);
  assert.ok(finding, 'expected a finding');
  const decision = repair(finding);
  assert.equal(decision.action, 'replace');
  return (decision as { value: { content: readonly unknown[] } }).value.content;
}

describe('tool-call-order · module surface', () => {
  it('exports the documented identity', () => {
    assert.equal(id, 'tool-call-order');
    assert.deepEqual(roles, ['assistant']);
  });

  it('exports a message rule, enabled by default, scoped to assistant', () => {
    assert.equal(rule.id, 'tool-call-order');
    assert.equal(rule.kind, 'message');
    assert.equal(rule.enabledByDefault, true);
    assert.deepEqual(rule.roles, ['assistant']);
    assert.equal(typeof rule.detect, 'function');
    assert.equal(typeof rule.repair, 'function');
    assert.match(rule.description, /contiguous/);
  });
});

describe('tool-call-order · standard turns are untouched', () => {
  it('reports nothing for a message with no tool calls', () => {
    assert.equal(judge([text(), reasoning()]), undefined);
    assert.equal(judge([]), undefined);
  });

  it('reports nothing for text then a call (the shape providers produce)', () => {
    assert.equal(judge([text(), call('c1')]), undefined);
    assert.equal(judge([reasoning(), text(), call('c1'), call('c2')]), undefined);
  });

  it('reports nothing for a call-only message', () => {
    assert.equal(judge([call('c1')]), undefined);
    assert.equal(judge([call('c1'), call('c2')]), undefined);
  });

  it('reports nothing for the tool_use tag in the standard shape', () => {
    assert.equal(
      judge([
        { type: 'tool_use', id: 'c1', name: 'bash', arguments: '{}' },
        { type: 'tool_use', id: 'c2', name: 'bash', arguments: '{}' },
      ]),
      undefined,
    );
  });
});

describe('tool-call-order · an interleaved turn is reported', () => {
  it('reports the real incident shape: call, text, call', () => {
    // The wire body that produced the reported 400 (see the module comment):
    // [thinking, tool_use(c0ab), text, tool_use(a2ec)] with both results in the
    // next message. The provider still refused it, because the text sat between
    // the two calls.
    const finding = judge([
      reasoning(),
      call('call_c0ab73a25a4a4ac696633759'),
      text('\n</think>\n\n'),
      call('call_a2ec05782c8549308755f35f'),
    ]);
    assert.ok(finding);
    assert.equal(finding.ruleId, 'tool-call-order');
    assert.equal(finding.blockIndex, 2, 'the first non-call block after a call');
    assert.match(finding.reason, /block 2/);
    const detail = finding.detail as { callCount: number; content: readonly { type: string }[] };
    assert.equal(detail.callCount, 2);
    assert.deepEqual(
      detail.content.map((block) => block.type),
      ['reasoning', 'text', 'tool-call', 'tool-call'],
      'the calls are moved into one final run; non-call order is preserved',
    );
  });

  it('reports a call followed by trailing text', () => {
    assert.ok(judge([call('c1'), text()]));
  });

  it('reports text between parallel calls of any count', () => {
    assert.ok(judge([call('c1'), text('a'), call('c2'), reasoning('b'), call('c3')]));
  });

  it('reports a reasoning block after a call', () => {
    assert.ok(judge([call('c1'), reasoning()]));
  });

  it('reports a call followed by an unknown block type', () => {
    assert.ok(judge([call('c1'), { type: 'image', attachment: {} }]));
  });

  it('carries the judged message and the whole context index', () => {
    const message = assistant([call('c1'), text()], { id: 'm-9' });
    const finding = detect(...view(message, 17));
    assert.ok(finding);
    assert.equal(finding.messageIndex, 17);
    const detail = finding.detail as { message: Bag };
    assert.equal(detail.message, message);
  });
});

describe('tool-call-order · repair reorders, never drops', () => {
  it('moves calls to the end and keeps every block', () => {
    const content = [reasoning('r'), call('c1'), text('between'), call('c2'), text('after')];
    const healed = repairedContent(content);
    assert.deepEqual(
      healed.map((block) => (block as { type: string }).type),
      ['reasoning', 'text', 'text', 'tool-call', 'tool-call'],
    );
    assert.equal(healed.length, content.length, 'no block may be lost');
  });

  it('keeps the relative order of non-call blocks and of calls', () => {
    const healed = repairedContent([text('first'), call('c1'), text('second'), call('c2')]);
    assert.deepEqual(
      healed.map((block) => (block as { text?: string; id?: string }).text ?? null),
      ['first', 'second', null, null],
    );
    assert.deepEqual(healed.map((block) => (block as { id?: string }).id).filter(Boolean), [
      'c1',
      'c2',
    ]);
  });

  it('preserves every other message field', () => {
    const message = assistant([call('c1'), text()], {
      id: 'm-3',
      source: { kind: 'model', provider: 'p', model: 'm' },
    });
    const finding = detect(...view(message));
    assert.ok(finding);
    const value = (repair(finding) as { value: Bag }).value;
    assert.equal(value['id'], 'm-3');
    assert.deepEqual(value['source'], { kind: 'model', provider: 'p', model: 'm' });
  });

  it('does not mutate the judged message', () => {
    const message = assistant([call('c1'), text()]);
    const snapshot = JSON.stringify(message);
    const finding = detect(...view(message));
    assert.ok(finding);
    repair(finding);
    assert.equal(JSON.stringify(message), snapshot);
  });

  it('is idempotent: the reordered turn has no finding', () => {
    const finding = judge([reasoning(), call('c1'), text('x'), call('c2')]);
    assert.ok(finding);
    const healed = (repair(finding) as { value: Bag }).value;
    assert.equal(detect(...view(healed)), undefined);
  });

  it('keeps rather than guesses when the payload cannot be verified', () => {
    for (const detail of [
      undefined,
      null,
      {},
      { message: null },
      { message: { content: [] }, content: [text()] },
      { message: { content: [call('c1'), text()] }, content: [text()] },
      { message: { content: [call('c1'), text()] }, content: [] },
    ]) {
      assert.deepEqual(
        repair({ ruleId: id, reason: 'r', messageIndex: 0, detail } as never),
        { action: 'keep' },
        `detail ${JSON.stringify(detail)} must not be applied`,
      );
    }
  });

  it('applies through the exported rule entry point', () => {
    const finding = judge([call('c1'), text()]);
    assert.ok(finding);
    assert.equal(rule.repair(finding, { phase: 'message', messages: [] }).action, 'replace');
  });
});

describe('tool-call-order · never throws on a hostile shape', () => {
  it('returns undefined for a non-message input', () => {
    for (const value of [undefined, null, 7, 'x', [], true]) {
      assert.doesNotThrow(() => detect(value as never));
      assert.equal(detect(value as never), undefined);
    }
  });

  it('returns undefined for a message without a content array', () => {
    assert.equal(judge([{ role: 'assistant' } as never]), undefined);
    assert.equal(detect({ role: 'assistant', content: null } as never), undefined);
    assert.equal(detect({ role: 'assistant', content: 'x' } as never), undefined);
  });

  it('survives primitive blocks in the content array', () => {
    assert.doesNotThrow(() => judge([null, 7, 'text', call('c1'), text()]));
    assert.ok(judge([null, call('c1'), text()]));
  });

  it('leaves role scoping to the engine', () => {
    // The engine never shows this rule a non-assistant message, so `detect` does
    // not read `.role`; the skip is asserted in the engine tests.
    assert.ok(judge([call('c1'), text()]));
  });
});
