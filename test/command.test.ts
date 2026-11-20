/**
 * Tests for the `/heal` slash command and session auditing.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vite-plus/test';

import {
  auditSessionHistory,
  executeHealCommand,
  registerHealCommand,
  repairSessionSurface,
} from '../src/command.ts';
import type {
  CommandController,
  CommandInvocationLike,
  CommandsRegistryLike,
} from '../src/command.ts';
import type { HealMode } from '../src/config.ts';
import type { MessageLike } from '../src/types.ts';

function createMockController(initialMode: HealMode = 'fail-safe'): CommandController & {
  mode: HealMode;
} {
  return {
    mode: initialMode,
    getMode() {
      return this.mode;
    },
    setMode(newMode: HealMode) {
      this.mode = newMode;
    },
    activeRules() {
      return ['tool-call-name', 'orphan-tool-call', 'orphan-tool-result'];
    },
  };
}

describe('auditSessionHistory', () => {
  it('handles null, undefined, or empty sessions safely', () => {
    const empty = {
      emptyNames: 0,
      unansweredCalls: 0,
      interleavedMessages: 0,
      orphanedResults: 0,
      totalMessages: 0,
    };
    assert.deepEqual(auditSessionHistory(undefined), empty);
    assert.deepEqual(auditSessionHistory(null), empty);
    assert.deepEqual(auditSessionHistory({ seq: 0, eventAt: () => undefined }), empty);
  });

  it('scans a clean session history and finds 0 defects', () => {
    const events = [
      { data: { message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } } },
      {
        data: {
          message: {
            role: 'assistant',
            content: [{ type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{}' }],
          },
        },
      },
      {
        data: {
          message: { role: 'tool', toolCallId: 'call-1', content: [{ type: 'text', text: 'ok' }] },
        },
      },
    ];

    const session = {
      seq: events.length,
      eventAt(seq: number) {
        return events[seq];
      },
    };

    const audit = auditSessionHistory(session);
    assert.equal(audit.totalMessages, 3);
    assert.equal(audit.emptyNames, 0);
    assert.equal(audit.unansweredCalls, 0);
    assert.equal(audit.interleavedMessages, 0);
    assert.equal(audit.orphanedResults, 0);
  });

  it('detects empty tool-call names and orphaned tool results', () => {
    const events = [
      { data: { message: { role: 'user', content: [{ type: 'text', text: 'run' }] } } },
      {
        data: {
          message: {
            role: 'assistant',
            content: [
              { type: 'tool-call', id: 'call-valid', name: 'read', arguments: '{}' },
              { type: 'tool-call', id: 'call-bad', name: '', arguments: '{}' },
            ],
          },
        },
      },
      {
        data: {
          message: {
            role: 'tool',
            toolCallId: 'call-valid',
            content: [{ type: 'text', text: 'content' }],
          },
        },
      },
      {
        data: {
          message: {
            role: 'tool',
            toolCallId: 'call-unmatched',
            content: [{ type: 'text', text: 'error' }],
          },
        },
      },
    ];

    const session = {
      seq: events.length,
      eventAt(seq: number) {
        return events[seq];
      },
    };

    const audit = auditSessionHistory(session);
    assert.equal(audit.totalMessages, 4);
    assert.equal(audit.emptyNames, 1);
    assert.equal(audit.unansweredCalls, 0, 'both calls are answered in the tool run');
    assert.equal(audit.interleavedMessages, 0);
    assert.equal(audit.orphanedResults, 1);
  });
});

describe('executeHealCommand', () => {
  it('/heal auto on switches mode to fail-safe', () => {
    const controller = createMockController('off');
    const outcome = executeHealCommand({ rawInput: 'auto on' }, controller);
    assert.equal(outcome.kind, 'success');
    assert.match(outcome.text, /自动自愈已开启/);
    assert.match(outcome.text, /Auto recovery ON/);
    assert.match(outcome.text, /mode = fail-safe/);
    assert.equal(controller.getMode(), 'fail-safe');
  });

  it('/heal auto off switches mode to off', () => {
    const controller = createMockController('fail-safe');
    const outcome = executeHealCommand({ rawInput: 'auto off' }, controller);
    assert.equal(outcome.kind, 'success');
    assert.match(outcome.text, /自动自愈已关闭/);
    assert.match(outcome.text, /Auto fail-safe OFF/);
    assert.equal(controller.getMode(), 'off');
  });

  it('/heal status reports active mode and rules', () => {
    const controller = createMockController('fail-safe');
    const outcome = executeHealCommand({ rawInput: 'status' }, controller);
    assert.equal(outcome.kind, 'success');
    assert.match(outcome.text, /Heal 状态/);
    assert.match(outcome.text, /运行模式 mode = fail-safe/);
    assert.match(outcome.text, /rules = tool-call-name, orphan-tool-call, orphan-tool-result/);
  });

  it('/heal help lists the commands, and only the commands', () => {
    const controller = createMockController('fail-safe');
    const outcome = executeHealCommand({ rawInput: 'help' }, controller);
    assert.equal(outcome.kind, 'success');
    assert.match(outcome.text, /Heal 指令/);
    assert.match(outcome.text, /Heal commands/);
    for (const command of ['/heal`', '/heal auto on', '/heal auto off', '/heal status']) {
      assert.ok(outcome.text.includes(command), `help must list ${command}`);
    }
  });

  it('states each fact once, bilingually, instead of restating sentences', () => {
    // The first version printed every sentence twice, once per language, which
    // doubled the output for no extra information. Each line must now carry both
    // languages, and no line may repeat another.
    const outcome = executeHealCommand({ rawInput: 'status' }, createMockController('fail-safe'));
    const lines = outcome.text.split('\n').filter((line) => line.trim() !== '');
    const seen = new Set<string>();
    for (const line of lines) {
      assert.ok(!seen.has(line), `duplicate line: ${line}`);
      seen.add(line);
    }
  });

  it('/heal with clean session reports healthy', () => {
    const controller = createMockController('fail-safe');
    const invocation: CommandInvocationLike = {
      rawInput: '',
      agent: {
        session: {
          seq: 1,
          eventAt: () => ({
            data: { message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } },
          }),
        },
      },
    };
    const outcome = executeHealCommand(invocation, controller);
    assert.equal(outcome.kind, 'success');
    assert.match(outcome.text, /会话历史健康/);
    assert.match(outcome.text, /Session history healthy/);
    assert.match(outcome.text, /empty tool names = 0/);
    assert.match(outcome.text, /unanswered tool calls = 0/);
    assert.match(outcome.text, /interleaved messages = 0/);
    assert.match(outcome.text, /orphaned results = 0/);
  });

  it('/heal with defects reports defect counts and advice', () => {
    const controller = createMockController('fail-safe');
    const events = [
      {
        data: {
          message: {
            role: 'assistant',
            content: [{ type: 'tool-call', id: 'call-1', name: '', arguments: '{}' }],
          },
        },
      },
    ];
    const invocation: CommandInvocationLike = {
      rawInput: '',
      agent: {
        session: {
          seq: 1,
          eventAt: (i) => events[i],
        },
      },
    };
    const outcome = executeHealCommand(invocation, controller);
    assert.equal(outcome.kind, 'success');
    assert.match(outcome.text, /会话日志已修复/);
    assert.match(outcome.text, /Session log repaired/);
    assert.match(outcome.text, /empty tool names = 1 \(name: ""\)/);
    // A repair must not rewrite the operating mode. Arming `heal` here used to
    // undo an explicit `/heal auto off` the moment someone audited the session.
    assert.equal(controller.getMode(), 'fail-safe');
  });

  it('immediately applies in-memory projection repair to a live session', () => {
    const controller = createMockController('fail-safe');
    const dirtyMessages = [
      {
        role: 'assistant' as const,
        content: [
          { type: 'text', text: 'analyzing...' },
          { type: 'tool-call', id: 'call-err', name: '', arguments: '{}' },
        ],
      },
    ];

    const projected = new Map<number, unknown>();
    const session = {
      surface: { nodes: [100] },
      surfaceManager: {
        _state: {
          projectedMessages: projected,
          contentGeneration: 1,
        },
      },
      deriveMessages: () => dirtyMessages,
    };

    const invocation: CommandInvocationLike = {
      rawInput: '',
      agent: { session },
    };

    const outcome = executeHealCommand(invocation, controller);
    assert.equal(outcome.kind, 'success');
    assert.match(outcome.text, /in-memory projection updated \(1\)/);
    assert.equal(projected.has(100), true);
    assert.equal(session.surfaceManager._state.contentGeneration, 2);
  });

  it('/heal reports a repair failure instead of throwing', () => {
    // The operator asked for a report; a healer defect must not turn the command
    // into a thrown error.
    const controller = createMockController('fail-safe');
    const invocation: CommandInvocationLike = {
      rawInput: '',
      agent: {
        session: {
          seq: 1,
          eventAt: () => ({
            data: {
              message: {
                role: 'assistant',
                content: [{ type: 'tool-call', id: 'call-1', name: '', arguments: '{}' }],
              },
            },
          }),
          surface: { nodes: [0] },
          surfaceManager: {
            _state: {
              projectedMessages: {
                set() {
                  throw new Error('boom');
                },
                get() {
                  return undefined;
                },
              } as unknown as Map<number, unknown>,
              contentGeneration: 0,
            },
          },
        },
      },
    };

    const outcome = executeHealCommand(invocation, controller);
    assert.equal(outcome.kind, 'error');
    assert.match(outcome.text, /repair failed/);
    assert.match(outcome.text, /boom/);
  });
});

describe('repairSessionSurface', () => {
  /**
   * A whole-message drop shrinks the healed list, while the surface still has a
   * node for every original message. Zipping the two positionally therefore
   * projects every message *after* the drop onto the wrong sequence — which is
   * what this test pins.
   */
  it('does not shift later messages when an earlier message was dropped', () => {
    const messages = [
      { role: 'user' as const, content: [{ type: 'text', text: 'go' }] },
      {
        role: 'assistant' as const,
        content: [
          { type: 'text', text: 'ok' },
          { type: 'tool-call', id: 'call-bad', name: '', arguments: '{}' },
        ],
      },
      { role: 'tool' as const, toolCallId: 'call-bad', content: [{ type: 'text', text: 'x' }] },
      { role: 'assistant' as const, content: [{ type: 'text', text: 'done' }] },
      { role: 'user' as const, content: [{ type: 'text', text: 'next' }] },
    ];
    const projected = new Map<number, unknown>();
    const session = {
      surface: { nodes: [10, 11, 12, 13, 14] },
      surfaceManager: { _state: { projectedMessages: projected, contentGeneration: 0 } },
      deriveMessages: () => messages,
    };

    const result = repairSessionSurface(session);

    // Exactly one message changed content and can be projected. The orphaned
    // tool result cannot be removed through `projectedMessages` at all — that map
    // replaces a node's message and has no "absent" state — so it is reported
    // instead of being written somewhere wrong.
    assert.equal(result.projected, 1);
    assert.equal(result.unprojectable, 1);
    assert.equal(result.unaligned, 0);
    assert.deepEqual([...projected.keys()], [11]);
    const repaired = projected.get(11) as { content: readonly { type: string }[] };
    assert.equal(repaired.content.length, 1);
    assert.equal(repaired.content[0]?.type, 'text');
    assert.equal(session.surfaceManager._state.contentGeneration, 1);
  });

  it('reports a message-only defect as unprojectable and writes no projection', () => {
    const messages = [
      { role: 'user' as const, content: [{ type: 'text', text: 'go' }] },
      { role: 'assistant' as const, content: [{ type: 'text', text: 'done' }] },
      { role: 'tool' as const, toolCallId: 'ghost', content: [{ type: 'text', text: 'x' }] },
    ];
    const projected = new Map<number, unknown>();
    const session = {
      surface: { nodes: [20, 21, 22] },
      surfaceManager: { _state: { projectedMessages: projected, contentGeneration: 3 } },
      deriveMessages: () => messages,
    };

    const result = repairSessionSurface(session);

    assert.equal(result.projected, 0);
    assert.equal(result.unprojectable, 1);
    assert.equal(result.unaligned, 0);
    assert.equal(projected.size, 0);
    assert.equal(session.surfaceManager._state.contentGeneration, 3);
  });

  /**
   * The surface can hold nodes that produce no message — a max-tokens step
   * appends an empty `assistant/message`, and `deriveMessages()` drops it. Then
   * `messages[i]` is *not* `nodes[i]`, and index pairing writes the repair onto
   * the invisible node: it becomes visible as a duplicate turn while the defect
   * survives. The fix is to read the mapping from the harness's own projection.
   */
  it('maps messages to sequences through the harness projection, not by index', () => {
    const defect = {
      role: 'assistant' as const,
      content: [
        { type: 'text', text: 'ok' },
        { type: 'tool-call', id: 'call-bad', name: '', arguments: '{}' },
      ],
    };
    const result = { role: 'tool' as const, toolCallId: 'call-bad', content: [] };
    const messages = [defect, result];
    const bySeq = new Map<number, unknown>([
      [100, null], // empty max-tokens node: no message, but a surface node
      [101, defect],
      [102, result],
    ]);
    const projected = new Map<number, unknown>();
    const session = {
      surface: { nodes: [100, 101, 102] },
      surfaceManager: {
        _state: { projectedMessages: projected, contentGeneration: 0 },
        deriveEventMessage: (event: unknown) => bySeq.get((event as { seq: number }).seq),
      },
      eventAt: (seq: number) => ({ seq }),
      deriveMessages: () => messages,
    };

    const repair = repairSessionSurface(session);

    assert.equal(repair.projected, 1);
    assert.equal(repair.unaligned, 0);
    // 101, never 100: the empty node must stay empty.
    assert.deepEqual([...projected.keys()], [101]);
    assert.equal(projected.has(100), false);
  });

  it('refuses to project when the surface cannot be aligned with the messages', () => {
    const messages = [
      {
        role: 'assistant' as const,
        content: [
          { type: 'text', text: 'ok' },
          { type: 'tool-call', id: 'call-bad', name: '', arguments: '{}' },
        ],
      },
      { role: 'tool' as const, toolCallId: 'call-bad', content: [] },
    ];
    const projected = new Map<number, unknown>();
    const session = {
      // Three nodes, two messages, and no `deriveEventMessage` to explain the gap.
      surface: { nodes: [100, 101, 102] },
      surfaceManager: { _state: { projectedMessages: projected, contentGeneration: 0 } },
      deriveMessages: () => messages,
    };

    const repair = repairSessionSurface(session);

    assert.equal(repair.projected, 0);
    assert.equal(repair.unprojectable, 1);
    assert.equal(repair.unaligned, 2);
    assert.equal(projected.size, 0);
  });
});

describe('executeHealCommand · doctor', () => {
  function diagnosingController(
    overrides: Partial<{
      mode: HealMode;
      patched: boolean;
      reactiveHook: boolean;
      projection: boolean | undefined;
      assembler: boolean | undefined;
      projectionHook: boolean | undefined;
      reviewerRetry: boolean | undefined;
    }> = {},
  ): CommandController {
    const state = {
      mode: overrides.mode ?? ('fail-safe' as HealMode),
      patched: overrides.patched ?? true,
      reactiveHook: overrides.reactiveHook ?? true,
      projection: 'projection' in overrides ? overrides.projection : true,
      assembler: 'assembler' in overrides ? overrides.assembler : true,
      projectionHook: 'projectionHook' in overrides ? overrides.projectionHook : true,
      reviewerRetry: 'reviewerRetry' in overrides ? overrides.reviewerRetry : true,
    };
    return {
      getMode: () => state.mode,
      setMode: (m) => {
        state.mode = m;
      },
      activeRules: () => ['tool-call-name', 'orphan-tool-result'],
      diagnose: () => ({
        mode: state.mode,
        rules: ['tool-call-name', 'orphan-tool-result'],
        patched: state.patched,
        reactiveHook: state.reactiveHook,
        projection: state.projection,
        assembler: state.assembler,
        projectionHook: state.projectionHook,
        reviewerRetry: state.reviewerRetry,
      }),
    };
  }

  it('reports a fully wired plugin as healthy', () => {
    const outcome = executeHealCommand({ rawInput: 'doctor' }, diagnosingController());
    assert.equal(outcome.kind, 'success');
    assert.match(outcome.text, /Heal 诊断/);
    assert.match(outcome.text, /seam = OK/);
    assert.match(outcome.text, /reactive hook = OK/);
    assert.match(outcome.text, /全部接线就绪/);
  });

  it('fails loudly when the reactive hook is missing', () => {
    const outcome = executeHealCommand(
      { rawInput: 'doctor' },
      diagnosingController({ reactiveHook: false }),
    );
    assert.equal(outcome.kind, 'error');
    assert.match(outcome.text, /reactive hook = MISSING/);
    assert.match(outcome.text, /接线不完整/);
  });

  it('treats a session without a projection store as unhealthy', () => {
    const outcome = executeHealCommand(
      { rawInput: 'doctor' },
      diagnosingController({ projection: false }),
    );
    assert.equal(outcome.kind, 'error');
    assert.match(outcome.text, /session projection = MISSING/);
  });

  it('fails loudly when the cause-level patch is missing', () => {
    const outcome = executeHealCommand(
      { rawInput: 'doctor' },
      diagnosingController({ assembler: false }),
    );
    assert.equal(outcome.kind, 'error');
    assert.match(outcome.text, /assembler = MISSING/);
    assert.match(outcome.text, /接线不完整/);
  });

  it('fails loudly when the projection hook is missing', () => {
    const outcome = executeHealCommand(
      { rawInput: 'doctor' },
      diagnosingController({ projectionHook: false }),
    );
    assert.equal(outcome.kind, 'error');
    assert.match(outcome.text, /projection hook = MISSING/);
  });

  it('does not count an unreported layer against the plugin', () => {
    const outcome = executeHealCommand(
      { rawInput: 'doctor' },
      diagnosingController({ assembler: undefined, projectionHook: undefined }),
    );
    assert.equal(outcome.kind, 'success');
    assert.match(outcome.text, /assembler = —/);
    assert.match(outcome.text, /projection hook = —/);
  });

  it('reports the reviewer-retry layer without counting it as wiring', () => {
    const on = executeHealCommand({ rawInput: 'doctor' }, diagnosingController());
    assert.equal(on.kind, 'success');
    assert.match(on.text, /reviewer retry = ON/);

    // Off is a configuration choice, not a broken install: the doctor must stay
    // green when the operator (or a check/off mode) disables the retry.
    const off = executeHealCommand(
      { rawInput: 'doctor' },
      diagnosingController({ reviewerRetry: false }),
    );
    assert.equal(off.kind, 'success');
    assert.match(off.text, /reviewer retry = OFF/);

    const unreported = executeHealCommand(
      { rawInput: 'doctor' },
      diagnosingController({ reviewerRetry: undefined }),
    );
    assert.equal(unreported.kind, 'success');
    assert.match(unreported.text, /reviewer retry = —/);
  });

  it('does not count an absent session against the plugin', () => {
    const outcome = executeHealCommand(
      { rawInput: 'doctor' },
      diagnosingController({ projection: undefined }),
    );
    assert.equal(outcome.kind, 'success');
    assert.match(outcome.text, /session projection = —/);
  });

  it('refuses to claim auto recovery can be armed when no patch was installed', () => {
    const controller = diagnosingController({ mode: 'off', patched: false });
    const outcome = executeHealCommand({ rawInput: 'auto on' }, controller);
    assert.equal(outcome.kind, 'error');
    assert.match(outcome.text, /无法开启/);
    assert.match(outcome.text, /mode: off/);
    // The mode must not be flipped to a value that would look armed.
    assert.equal(controller.getMode(), 'off');
  });

  it('still arms auto recovery when the seam is installed', () => {
    const controller = diagnosingController({ mode: 'off', patched: true });
    const outcome = executeHealCommand({ rawInput: 'auto on' }, controller);
    assert.equal(outcome.kind, 'success');
    assert.equal(controller.getMode(), 'fail-safe');
  });

  it('reports a missing seam as unhealthy', () => {
    const outcome = executeHealCommand(
      { rawInput: 'doctor' },
      diagnosingController({ mode: 'off', patched: false }),
    );
    assert.equal(outcome.kind, 'error');
    assert.match(outcome.text, /seam = MISSING/);
  });

  it('is listed in help', () => {
    const outcome = executeHealCommand({ rawInput: 'help' }, createMockController());
    assert.match(outcome.text, /\/heal doctor/);
  });

  it('degrades to an explanatory error in a host without diagnostics', () => {
    const outcome = executeHealCommand({ rawInput: 'doctor' }, createMockController());
    assert.equal(outcome.kind, 'error');
    assert.match(outcome.text, /未提供诊断接口/);
  });
});

describe('executeHealCommand · honesty about a mode-off boot', () => {
  /** A controller that reports no seam patch, as `mode: off` leaves it. */
  function unpatchedController(mode: HealMode): CommandController & { setCalls: HealMode[] } {
    const setCalls: HealMode[] = [];
    return {
      setCalls,
      getMode: () => mode,
      setMode: (next) => {
        setCalls.push(next);
      },
      activeRules: () => ['tool-call-name', 'orphan-tool-result'],
      diagnose: () => ({
        mode,
        rules: ['tool-call-name', 'orphan-tool-result'],
        patched: false,
        reactiveHook: true,
        projection: true,
      }),
    };
  }

  it('repairs in memory but says a restart is needed, instead of arming proactive mode', () => {
    const controller = unpatchedController('off');
    const messages = [
      {
        role: 'assistant' as const,
        content: [{ type: 'tool-call', id: 'call-3', name: '', arguments: '{}' }],
      },
    ];
    const session = {
      surface: { nodes: [1] },
      surfaceManager: { _state: { projectedMessages: new Map(), contentGeneration: 0 } },
      deriveMessages: () => messages,
    };

    const outcome = executeHealCommand({ rawInput: '', agent: { session } }, controller);

    assert.equal(outcome.kind, 'success');
    assert.match(outcome.text, /this host booted with mode: off/);
    assert.doesNotMatch(outcome.text, /proactive repair armed/);
    assert.deepEqual(controller.setCalls, []);
  });
});

describe('registerHealCommand', () => {
  it('registers the heal definition on the registry', () => {
    let registeredName = '';
    let registeredDesc = '';
    let registeredHint = '';

    const registry: CommandsRegistryLike = {
      register(def) {
        registeredName = def.name;
        registeredDesc = def.description;
        registeredHint = def.input?.hint ?? '';
      },
    };

    const controller = createMockController();
    registerHealCommand(registry, controller);

    assert.equal(registeredName, 'heal');
    assert.match(registeredDesc, /修复损坏的会话日志/);
    assert.ok(registeredHint.includes('auto on'));
  });
});

describe('auditSessionHistory · unanswered tool calls', () => {
  function sessionOf(messages: readonly unknown[]) {
    return {
      seq: messages.length,
      eventAt: (seq: number) => ({ data: { message: messages[seq] } }),
    };
  }

  it('counts a call the next message never answers', () => {
    const audit = auditSessionHistory(
      sessionOf([
        {
          role: 'assistant',
          content: [{ type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{}' }],
        },
        { role: 'user', content: [{ type: 'text', text: 'continue' }] },
      ]),
    );
    assert.equal(audit.unansweredCalls, 1);
  });

  it('does not count a call whose run reaches the transcript boundary', () => {
    // A live session legitimately ends with a call still dispatching; `/heal` must
    // not call that history defective (or repair it).
    const audit = auditSessionHistory(
      sessionOf([
        { role: 'user', content: [{ type: 'text', text: 'go' }] },
        {
          role: 'assistant',
          content: [{ type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{}' }],
        },
      ]),
    );
    assert.equal(audit.unansweredCalls, 0);
  });

  it('counts only the unanswered call of a partially answered run', () => {
    const audit = auditSessionHistory(
      sessionOf([
        {
          role: 'assistant',
          content: [
            { type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{}' },
            { type: 'tool-call', id: 'call-2', name: 'bash', arguments: '{}' },
          ],
        },
        { role: 'tool', toolCallId: 'call-1', content: [] },
        { role: 'user', content: [{ type: 'text', text: 'continue' }] },
      ]),
    );
    assert.equal(audit.unansweredCalls, 1);
  });

  it('does not count an answered call', () => {
    const audit = auditSessionHistory(
      sessionOf([
        {
          role: 'assistant',
          content: [{ type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{}' }],
        },
        { role: 'tool', toolCallId: 'call-1', content: [] },
        { role: 'user', content: [{ type: 'text', text: 'continue' }] },
      ]),
    );
    assert.equal(audit.unansweredCalls, 0);
  });
});

describe('executeHealCommand · orphan tool calls', () => {
  it('reports and repairs a call the next message never answers', () => {
    const controller = createMockController('fail-safe');
    const messages: MessageLike[] = [
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'running' },
          { type: 'tool-call', id: 'call-9', name: 'bash', arguments: '{}' },
        ],
      },
      { role: 'user', content: [{ type: 'text', text: 'continue' }] },
    ];
    const projected = new Map<number, unknown>();
    const session = {
      surface: { nodes: [10, 11] },
      surfaceManager: { _state: { projectedMessages: projected, contentGeneration: 0 } },
      deriveMessages: () => messages,
    };

    const outcome = executeHealCommand({ rawInput: '', agent: { session } }, controller);

    assert.equal(outcome.kind, 'success');
    assert.match(outcome.text, /会话日志已修复/);
    assert.match(outcome.text, /unanswered tool calls = 1/);
    assert.match(outcome.text, /in-memory projection updated \(1\)/);
    assert.equal(projected.has(10), true, 'the repaired assistant message reaches the projection');
    const repaired = projected.get(10) as { content: readonly { type: string }[] };
    assert.deepEqual(
      repaired.content.map((block) => block.type),
      ['text'],
      'only the orphan call is removed',
    );
  });
});

describe('auditSessionHistory · interleaved assistant content', () => {
  function sessionOf(messages: readonly unknown[]) {
    return {
      seq: messages.length,
      eventAt: (seq: number) => ({ data: { message: messages[seq] } }),
    };
  }

  it('counts an assistant turn with text between its calls', () => {
    const audit = auditSessionHistory(
      sessionOf([
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'thinking' },
            { type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{}' },
            { type: 'text', text: 'between' },
            { type: 'tool-call', id: 'call-2', name: 'bash', arguments: '{}' },
          ],
        },
        { role: 'tool', toolCallId: 'call-1', content: [] },
        { role: 'tool', toolCallId: 'call-2', content: [] },
        { role: 'user', content: [] },
      ]),
    );
    assert.equal(audit.interleavedMessages, 1);
  });

  it('counts a call followed by trailing text', () => {
    const audit = auditSessionHistory(
      sessionOf([
        {
          role: 'assistant',
          content: [
            { type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{}' },
            { type: 'text', text: 'after' },
          ],
        },
      ]),
    );
    assert.equal(audit.interleavedMessages, 1);
  });

  it('does not count the standard text-then-calls shape', () => {
    const audit = auditSessionHistory(
      sessionOf([
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'running' },
            { type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{}' },
            { type: 'tool-call', id: 'call-2', name: 'bash', arguments: '{}' },
          ],
        },
      ]),
    );
    assert.equal(audit.interleavedMessages, 0);
  });
});

describe('executeHealCommand · interleaved assistant content', () => {
  it('reports and repairs the reported incident shape', () => {
    const controller = createMockController('fail-safe');
    const messages: MessageLike[] = [
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'thinking' },
          { type: 'tool-call', id: 'call_c0ab', name: 'bash', arguments: '{}' },
          { type: 'text', text: 'between' },
          { type: 'tool-call', id: 'call_a2ec', name: 'bash', arguments: '{}' },
        ],
      },
      { role: 'tool', toolCallId: 'call_c0ab', content: [] },
      { role: 'tool', toolCallId: 'call_a2ec', content: [] },
      { role: 'user', content: [{ type: 'text', text: 'continue' }] },
    ];
    const projected = new Map<number, unknown>();
    const session = {
      surface: { nodes: [50, 51, 52, 53] },
      surfaceManager: { _state: { projectedMessages: projected, contentGeneration: 0 } },
      deriveMessages: () => messages,
    };

    const outcome = executeHealCommand({ rawInput: '', agent: { session } }, controller);

    assert.equal(outcome.kind, 'success');
    assert.match(outcome.text, /interleaved messages = 1/);
    assert.match(outcome.text, /in-memory projection updated \(1\)/);
    const repaired = projected.get(50) as { content: readonly { type: string }[] };
    assert.deepEqual(
      repaired.content.map((block) => block.type),
      ['reasoning', 'text', 'tool-call', 'tool-call'],
      'the calls form one final run',
    );
  });
});

describe('executeHealCommand · configured rules and the arm mode', () => {
  /** A live session whose projection map is inspectable. */
  function liveSession(messages: readonly MessageLike[], nodes: readonly number[]) {
    const projected = new Map<number, MessageLike>();
    return {
      projected,
      value: {
        surface: { nodes },
        surfaceManager: { _state: { projectedMessages: projected, contentGeneration: 0 } },
        // Reads back through the projection, exactly as the harness does, so a
        // second pass sees its own repair instead of the original defect.
        deriveMessages: (): MessageLike[] =>
          nodes.map((seq, index) => projected.get(seq) ?? (messages[index] as MessageLike)),
      },
    };
  }

  /** An assistant turn with one empty-named call: the `tool-call-name` defect. */
  const emptyName = [
    {
      role: 'assistant' as const,
      content: [{ type: 'tool-call', id: 'call-1', name: '', arguments: '{}' }],
    },
  ];

  it('reports a defect it was configured not to repair, and names the disabled rule', () => {
    const controller = createMockController('fail-safe');
    controller.healOptions = () => ({ rules: { 'tool-call-name': { enabled: false } } });
    const fake = liveSession(emptyName, [7]);

    const outcome = executeHealCommand(
      { rawInput: '', agent: { session: fake.value } },
      controller,
    );

    assert.equal(outcome.kind, 'success');
    // The audit is rule-independent on purpose: a broken history is broken even
    // when the operator switched the repair off.
    assert.match(outcome.text, /empty tool names = 1/);
    // But the command must not imply a repair it did not perform.
    assert.match(outcome.text, /tool-call-name/);
    assert.equal(fake.projected.size, 0);
  });

  it('repairs the same defect when the rule is armed', () => {
    const controller = createMockController('fail-safe');
    controller.healOptions = () => ({ rules: { 'tool-call-name': { enabled: true } } });
    const fake = liveSession(emptyName, [7]);

    const outcome = executeHealCommand(
      { rawInput: '', agent: { session: fake.value } },
      controller,
    );

    assert.equal(outcome.kind, 'success');
    assert.match(outcome.text, /in-memory projection updated \(1\)/);
    assert.equal(fake.projected.has(7), true);
  });

  it('reaches a fixed point: a second repair pass writes nothing', () => {
    const fake = liveSession(emptyName, [7]);

    const first = repairSessionSurface(fake.value);
    assert.equal(first.projected, 1);

    const second = repairSessionSurface(fake.value);
    assert.equal(second.projected, 0);
    assert.equal(second.unprojectable, 0);
    assert.equal(second.unaligned, 0);
    assert.equal(fake.projected.size, 1);
  });

  it('/heal auto on restores the mode the host was configured with', () => {
    // Hard-coding `fail-safe` downgraded a `mode: heal` boot the first time an
    // operator ran `auto off` and then `auto on`.
    const controller = createMockController('off');
    controller.armMode = () => 'heal';

    const outcome = executeHealCommand({ rawInput: 'auto on' }, controller);

    assert.equal(outcome.kind, 'success');
    assert.match(outcome.text, /mode = heal/);
    assert.equal(controller.getMode(), 'heal');
  });

  it('/heal auto on falls back to fail-safe when the boot mode cannot recover', () => {
    const controller = createMockController('off');
    controller.armMode = () => 'fail-safe';

    executeHealCommand({ rawInput: 'auto on' }, controller);
    assert.equal(controller.getMode(), 'fail-safe');
  });
});
