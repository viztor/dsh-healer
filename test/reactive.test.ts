/**
 * Cordis entry-point wiring: `apply`.
 *
 * `applyWith` is covered branch-by-branch in `plugin.test.ts`, and
 * `integration.test.ts` drives `apply` against the real harness for the seam
 * install, the mode-off path and a bad config. What was untested is the parts
 * that make those cases *recover*: `/heal` registration, the
 * `agent/request-error` hook that **is** the default (`fail-safe`) mode's entire
 * recovery path, and the retry decision built on the projection result.
 *
 * The host is a fake cordis context driven by the real `apply`, so the contract
 * under test is the one the harness calls: a waterfall listener receives
 * `(payload, next)` and returns `{ kind: 'retry' }` to make the loop retry.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vite-plus/test';

import { apply } from '../src/index.ts';
import { ASSEMBLER_PATCH_MARKER } from '../src/assembler.ts';
import type { AssemblerTarget } from '../src/assembler.ts';
import { PATCH_MARKER } from '../src/patch.ts';
import type { MarkerPort } from '../src/patch.ts';
import type { MessageLike, MessageRole } from '../src/types.ts';

function fakeMarkers(): MarkerPort {
  const marked = new WeakSet<object>();
  return {
    isMarked: (request) => typeof request === 'object' && request !== null && marked.has(request),
    mark: (request) => {
      if (typeof request === 'object' && request !== null) marked.add(request);
      return request;
    },
  };
}

/**
 * A fake `BlockAssembler` prototype.
 *
 * Injected so a unit test never patches the real class in the shared process;
 * the real class is exercised in `integration.test.ts`.
 */
function fakeAssemblerPrototype(): AssemblerTarget {
  return {
    assembled() {
      return { blocks: [], replay: undefined };
    },
  };
}

/** The shape of the `agent/pre-step` waterfall listener. */
type PreStepListener = (
  payload: {
    readonly agent?: { readonly session?: unknown };
    readonly signal?: { readonly aborted?: boolean };
  },
  next: () => Promise<unknown>,
) => Promise<unknown>;

/** The shape of the waterfall listener `dsh-agent-loop` dispatches. */
type ErrorListener = (
  payload: {
    readonly agent?: { readonly session?: unknown };
    readonly failure?: unknown;
    readonly signal?: { readonly aborted?: boolean };
  },
  next: () => Promise<unknown>,
) => Promise<unknown>;

interface CommandDefinition {
  readonly name: string;
  readonly handler: (invocation: {
    readonly rawInput: string;
    readonly agent?: { readonly session?: unknown };
  }) => { readonly kind: string; readonly text: string };
}

interface Host {
  readonly ctx: unknown;
  readonly runtime: { streamWithRegistration(options: unknown): unknown };
  readonly prototype: object;
  readonly listeners: ErrorListener[];
  readonly preStepListeners: PreStepListener[];
  readonly registeredCommands: string[];
  readonly volatileListeners: Array<() => void>;
  readonly commandDefinition?: CommandDefinition;
  readonly info: string[];
  readonly warn: string[];
}

/**
 * A fresh fake cordis context and runtime class per test.
 *
 * The class is created per host rather than shared: the patch marks the
 * prototype with a `Symbol.for` key, so a shared class would let one test's
 * install leak into the next one's assertion.
 */
function createHost(): Host {
  class FakeRuntime {
    streamWithRegistration(options: unknown): unknown {
      return { stream: true, options };
    }
  }

  const listeners: ErrorListener[] = [];
  const preStepListeners: PreStepListener[] = [];
  const volatileListeners: Array<() => void> = [];
  const registeredCommands: string[] = [];
  const info: string[] = [];
  const warn: string[] = [];
  const runtime = new FakeRuntime();
  let commandDefinition: CommandDefinition | undefined;
  const commands = {
    register(definition: CommandDefinition) {
      registeredCommands.push(definition.name);
      commandDefinition = definition;
      return () => {};
    },
  };

  const ctx = {
    get(name: string) {
      return name === 'llm' ? runtime : undefined;
    },
    logger: {
      info: (message: string) => info.push(message),
      warn: (message: string) => warn.push(message),
    },
    on(event: string, callback: unknown) {
      if (event === 'agent/request-error') listeners.push(callback as ErrorListener);
      if (event === 'agent/pre-step') preStepListeners.push(callback as PreStepListener);
      if (event === 'loader/volatile-update') volatileListeners.push(callback as () => void);
      return () => {};
    },
    inject(_deps: string[], callback: (context: unknown) => void) {
      callback({ commands });
    },
  };

  return {
    ctx,
    runtime,
    prototype: FakeRuntime.prototype,
    listeners,
    preStepListeners,
    volatileListeners,
    registeredCommands,
    // A getter, not a value: `apply` registers the command after this factory
    // returns, so a copied reference would always be undefined.
    get commandDefinition() {
      return commandDefinition;
    },
    info,
    warn,
  };
}

/** A fake live session with a projection map and the given messages. */
function session(messages: readonly MessageLike[], nodes: readonly number[]) {
  const projected = new Map<number, unknown>();
  return {
    projected,
    value: {
      surface: { nodes },
      surfaceManager: { _state: { projectedMessages: projected, contentGeneration: 0 } },
      deriveMessages: () => messages,
    },
  };
}

function message(role: MessageRole, content: readonly unknown[], toolCallId?: string): MessageLike {
  return toolCallId === undefined ? { role, content } : { role, content, toolCallId };
}

/** The payload `dsh-agent-loop` dispatches for a rejected request. */
function payload(sessionValue: unknown, failure: unknown = { status: 400 }, aborted = false) {
  return {
    agent: { session: sessionValue },
    failure,
    signal: { aborted },
  };
}

const next = async (): Promise<unknown> => 'next';

describe('apply · wiring', () => {
  it('installs the seam patch, the assembler patch, /heal, and the hooks', async () => {
    const host = createHost();
    const assembler = fakeAssemblerPrototype();
    const disposer = await apply(
      host.ctx,
      { mode: 'fail-safe' },
      { markers: fakeMarkers(), assemblerPrototype: assembler },
    );

    assert.equal((host.prototype as Record<symbol, unknown>)[PATCH_MARKER] !== undefined, true);
    assert.equal(
      (assembler as Record<symbol, unknown>)[ASSEMBLER_PATCH_MARKER] !== undefined,
      true,
      'the cause-level patch must be installed',
    );
    assert.deepEqual(host.registeredCommands, ['heal']);
    assert.equal(host.listeners.length, 1);
    assert.equal(host.preStepListeners.length, 1);

    disposer();
    assert.equal((host.prototype as Record<symbol, unknown>)[PATCH_MARKER], undefined);
    assert.equal(
      (assembler as Record<symbol, unknown>)[ASSEMBLER_PATCH_MARKER],
      undefined,
      'dispose must remove the assembler patch',
    );
  });

  it('warns loudly instead of failing silently when the host has no event bus', async () => {
    // A host with no `on` cannot dispatch `agent/request-error`, so fail-safe
    // mode would install a pass-through patch and repair nothing. That is the
    // "looks healthy, does nothing" state the plugin must not hide.
    class FakeRuntime {
      streamWithRegistration(options: unknown): unknown {
        return options;
      }
    }
    const runtime = new FakeRuntime();
    const warn: string[] = [];
    const ctx = {
      get: (name: string) => (name === 'llm' ? runtime : undefined),
      logger: { info: () => {}, warn: (m: string) => warn.push(m) },
      inject: () => {},
    };

    const disposer = await apply(
      ctx,
      {},
      { markers: fakeMarkers(), assemblerPrototype: fakeAssemblerPrototype() },
    );
    assert.equal(
      warn.some((line) => line.includes('no event bus')),
      true,
      `expected a warning about the missing event bus, got: ${JSON.stringify(warn)}`,
    );
    disposer();
  });
});

describe('apply · diagnostics', () => {
  it('reports the real wiring through /heal doctor', async () => {
    const host = createHost();
    const disposer = await apply(
      host.ctx,
      {},
      { markers: fakeMarkers(), assemblerPrototype: fakeAssemblerPrototype() },
    );
    const fake = session([message('user', [{ type: 'text', text: 'hi' }])], [1]);

    const outcome = host.commandDefinition!.handler({
      rawInput: 'doctor',
      agent: { session: fake.value },
    });

    assert.equal(outcome.kind, 'success');
    assert.match(outcome.text, /seam = OK/);
    assert.match(outcome.text, /assembler = OK/);
    assert.match(outcome.text, /reactive hook = OK/);
    assert.match(outcome.text, /projection hook = OK/);
    assert.match(outcome.text, /session projection = OK/);
    assert.match(outcome.text, /all wiring live/);
    disposer();
  });

  it('reports the seam as MISSING when the host booted with mode: off', async () => {
    const host = createHost();
    const disposer = await apply(
      host.ctx,
      { mode: 'off' },
      { markers: fakeMarkers(), assemblerPrototype: fakeAssemblerPrototype() },
    );

    const outcome = host.commandDefinition!.handler({ rawInput: 'doctor' });

    assert.equal(outcome.kind, 'error');
    assert.match(outcome.text, /seam = MISSING/);
    disposer();
  });
});

describe('apply · reactive recovery', () => {
  it('projects a content repair and tells the loop to retry', async () => {
    const host = createHost();
    const disposer = await apply(
      host.ctx,
      {},
      { markers: fakeMarkers(), assemblerPrototype: fakeAssemblerPrototype() },
    );
    const fake = session(
      [
        message('assistant', [
          { type: 'text', text: 'working' },
          { type: 'tool-call', id: 'call-3', name: '', arguments: '{}' },
        ]),
      ],
      [7],
    );

    const result = await host.listeners[0]!(payload(fake.value), next);

    assert.deepEqual(result, { kind: 'retry' });
    assert.deepEqual([...fake.projected.keys()], [7]);
    disposer();
  });

  it('projects an orphan-tool-call repair and tells the loop to retry', async () => {
    // A genuinely unanswered call (the sibling class — the reported incident was
    // an interleaved turn, not this). A content replacement is projectable, so the
    // retry is not a re-send of the identical bad request.
    const host = createHost();
    const disposer = await apply(
      host.ctx,
      {},
      { markers: fakeMarkers(), assemblerPrototype: fakeAssemblerPrototype() },
    );
    const fake = session(
      [
        message('assistant', [
          { type: 'text', text: 'running' },
          { type: 'tool-call', id: 'call-9', name: 'bash', arguments: '{}' },
        ]),
        message('user', [{ type: 'text', text: 'continue' }]),
      ],
      [20, 21],
    );

    const result = await host.listeners[0]!(payload(fake.value), next);

    assert.deepEqual(result, { kind: 'retry' });
    assert.deepEqual([...fake.projected.keys()], [20]);
    const repaired = fake.projected.get(20) as { content: readonly { type: string }[] };
    assert.deepEqual(
      repaired.content.map((block) => block.type),
      ['text'],
    );
    disposer();
  });

  it('classifies the reported tool_use/tool_result rejection as recoverable', async () => {
    // The exact error text the reported incident produced (here with a genuinely
    // unanswered call). If this classification regressed, the healer would never
    // see the failure to repair.
    const host = createHost();
    const disposer = await apply(
      host.ctx,
      {},
      { markers: fakeMarkers(), assemblerPrototype: fakeAssemblerPrototype() },
    );
    const failure = {
      status: 400,
      code: 'INVALID_REQUEST',
      message:
        'messages.615.2: `tool_use` ids were found without `tool_result` blocks immediately after: ' +
        'call_c0ab73a25a4a4ac696633759. Each `tool_use` block must have a corresponding ' +
        '`tool_result` block in the next message. (request_id: 2bcd91b1) INVALID_REQUEST',
    };
    const fake = session(
      [
        message('assistant', [
          { type: 'text', text: 'running' },
          { type: 'tool-call', id: 'call_c0ab73a25a4a4ac696633759', name: 'bash', arguments: '{}' },
        ]),
        message('user', [{ type: 'text', text: 'continue' }]),
      ],
      [40, 41],
    );

    assert.deepEqual(await host.listeners[0]!(payload(fake.value, failure), next), {
      kind: 'retry',
    });
    assert.deepEqual([...fake.projected.keys()], [40]);
    disposer();
  });

  it('projects the interleaved-tool_use order repair and retries', async () => {
    // The reported incident's actual shape: the calls are paired in the next
    // message, but text sits between them, so the provider refuses the turn.
    const host = createHost();
    const disposer = await apply(
      host.ctx,
      {},
      { markers: fakeMarkers(), assemblerPrototype: fakeAssemblerPrototype() },
    );
    const fake = session(
      [
        message('assistant', [
          { type: 'reasoning', text: 'redo' },
          { type: 'tool-call', id: 'call_c0ab', name: 'bash', arguments: '{}' },
          { type: 'text', text: 'between' },
          { type: 'tool-call', id: 'call_a2ec', name: 'bash', arguments: '{}' },
        ]),
        message('tool', [], 'call_c0ab'),
        message('tool', [], 'call_a2ec'),
        message('user', [{ type: 'text', text: 'continue' }]),
      ],
      [50, 51, 52, 53],
    );

    assert.deepEqual(await host.listeners[0]!(payload(fake.value), next), { kind: 'retry' });
    assert.deepEqual([...fake.projected.keys()], [50]);
    const repaired = fake.projected.get(50) as { content: readonly { type: string }[] };
    assert.deepEqual(
      repaired.content.map((block) => block.type),
      ['reasoning', 'text', 'tool-call', 'tool-call'],
    );
    disposer();
  });

  it('never repairs a call that is still in flight at the transcript boundary', async () => {
    // A live dispatch ends with an unanswered call; repairing it would delete work
    // the user is waiting on. Repainting nothing, the hook declines to retry.
    const host = createHost();
    const disposer = await apply(
      host.ctx,
      {},
      { markers: fakeMarkers(), assemblerPrototype: fakeAssemblerPrototype() },
    );
    const fake = session(
      [
        message('user', [{ type: 'text', text: 'go' }]),
        message('assistant', [{ type: 'tool-call', id: 'call-9', name: 'bash', arguments: '{}' }]),
      ],
      [30, 31],
    );

    assert.equal(await host.listeners[0]!(payload(fake.value), next), 'next');
    assert.equal(fake.projected.size, 0);
    disposer();
  });

  it('does not retry when the only repair is a whole-message drop the projection cannot express', async () => {
    const host = createHost();
    const disposer = await apply(
      host.ctx,
      {},
      { markers: fakeMarkers(), assemblerPrototype: fakeAssemblerPrototype() },
    );
    const fake = session(
      [
        message('assistant', [{ type: 'tool-call', id: 'call-1', name: 'read', arguments: '{}' }]),
        message('tool', [{ type: 'text', text: 'stale' }], 'ghost'),
      ],
      [10, 11],
    );

    const result = await host.listeners[0]!(payload(fake.value), next);

    // Retrying would re-send a byte-identical request, so declining is the honest
    // outcome — and the partial repair is reported rather than hidden.
    assert.equal(result, 'next');
    assert.equal(fake.projected.size, 0);
    assert.equal(
      host.warn.some((line) => line.includes('cannot be projected')),
      true,
      `expected an unprojectable warning, got: ${JSON.stringify(host.warn)}`,
    );
    disposer();
  });

  it('does not retry when the surface cannot be aligned with the history', async () => {
    const host = createHost();
    const disposer = await apply(
      host.ctx,
      {},
      { markers: fakeMarkers(), assemblerPrototype: fakeAssemblerPrototype() },
    );
    // Three nodes, two messages, and no `deriveEventMessage`: the alignment is
    // unknowable, so writing anything would risk corrupting the surface.
    const fake = {
      projected: new Map<number, unknown>(),
      value: {
        surface: { nodes: [10, 11, 12] },
        surfaceManager: {
          _state: { projectedMessages: new Map<number, unknown>(), contentGeneration: 0 },
        },
        deriveMessages: () => [
          message('assistant', [
            { type: 'text', text: 'ok' },
            { type: 'tool-call', id: 'call-bad', name: '', arguments: '{}' },
          ]),
          message('tool', [], 'call-bad'),
        ],
      },
    };

    const result = await host.listeners[0]!(payload(fake.value), next);

    assert.equal(result, 'next');
    assert.equal(fake.value.surfaceManager._state.projectedMessages.size, 0);
    assert.equal(
      host.warn.some((line) => line.includes('could not be aligned')),
      true,
      `expected an alignment warning, got: ${JSON.stringify(host.warn)}`,
    );
    disposer();
  });

  it('does not retry a clean history', async () => {
    const host = createHost();
    const disposer = await apply(
      host.ctx,
      {},
      { markers: fakeMarkers(), assemblerPrototype: fakeAssemblerPrototype() },
    );
    const fake = session([message('user', [{ type: 'text', text: 'hello' }])], [1]);

    assert.equal(await host.listeners[0]!(payload(fake.value), next), 'next');
    disposer();
  });

  it('ignores a failure that is not a recoverable invalid request', async () => {
    const host = createHost();
    const disposer = await apply(
      host.ctx,
      {},
      { markers: fakeMarkers(), assemblerPrototype: fakeAssemblerPrototype() },
    );
    const fake = session(
      [message('assistant', [{ type: 'tool-call', id: 'c', name: '', arguments: '{}' }])],
      [3],
    );

    const result = await host.listeners[0]!(
      payload(fake.value, { status: 429, message: 'rate limited' }),
      next,
    );
    assert.equal(result, 'next');
    assert.equal(fake.projected.size, 0);
    disposer();
  });

  it('ignores an aborted request even when the history is defective', async () => {
    const host = createHost();
    const disposer = await apply(
      host.ctx,
      {},
      { markers: fakeMarkers(), assemblerPrototype: fakeAssemblerPrototype() },
    );
    const fake = session(
      [message('assistant', [{ type: 'tool-call', id: 'c', name: '', arguments: '{}' }])],
      [3],
    );

    assert.equal(
      await host.listeners[0]!(payload(fake.value, { status: 400 }, true), next),
      'next',
    );
    assert.equal(fake.projected.size, 0);
    disposer();
  });

  it('never retries when the mode is off', async () => {
    const host = createHost();
    const disposer = await apply(
      host.ctx,
      { mode: 'off' },
      { markers: fakeMarkers(), assemblerPrototype: fakeAssemblerPrototype() },
    );
    const fake = session(
      [message('assistant', [{ type: 'tool-call', id: 'c', name: '', arguments: '{}' }])],
      [3],
    );

    // `mode: off` installs no patch, but the hook is still registered so the mode
    // can be switched on later through /heal. It must stay inert until then.
    assert.equal((host.prototype as Record<symbol, unknown>)[PATCH_MARKER], undefined);
    assert.equal(await host.listeners[0]!(payload(fake.value), next), 'next');
    assert.equal(fake.projected.size, 0);
    disposer();
  });
});

describe('apply · the reactive path honours the resolved configuration', () => {
  /**
   * The reported incident's shape: a text block between two tool calls.
   */
  function interleaved(prefix: string): readonly MessageLike[] {
    return [
      message('assistant', [
        { type: 'reasoning', text: 'redo' },
        { type: 'tool-call', id: `${prefix}_1`, name: 'bash', arguments: '{}' },
        { type: 'text', text: 'between' },
        { type: 'tool-call', id: `${prefix}_2`, name: 'bash', arguments: '{}' },
      ]),
      message('tool', [], `${prefix}_1`),
      message('tool', [], `${prefix}_2`),
      message('user', [{ type: 'text', text: 'continue' }]),
    ];
  }

  it('audit-only mode neither rewrites the projection nor asks for a retry', async () => {
    // `check` is the one mode an operator picks to look without touching
    // anything. Repairing there made the audit-only mode the mode that silently
    // mutated a live session.
    const host = createHost();
    const disposer = await apply(
      host.ctx,
      { mode: 'check' },
      { markers: fakeMarkers(), assemblerPrototype: fakeAssemblerPrototype() },
    );
    const fake = session(interleaved('call_c'), [60, 61, 62, 63]);

    assert.equal(await host.listeners[0]!(payload(fake.value), next), 'next');
    assert.equal(fake.projected.size, 0);
    disposer();
  });

  it('a rule switched off in config does not fire on a rejected request', async () => {
    // The seam honoured `config.rules` but the reactive hook rebuilt its healer
    // from the defaults with no options, so a disabled rule still fired here.
    const host = createHost();
    const disposer = await apply(
      host.ctx,
      { rules: { 'tool-call-order': { enabled: false } } },
      { markers: fakeMarkers(), assemblerPrototype: fakeAssemblerPrototype() },
    );
    const fake = session(interleaved('call_d'), [70, 71, 72, 73]);

    assert.equal(await host.listeners[0]!(payload(fake.value), next), 'next');
    assert.equal(fake.projected.size, 0);
    disposer();
  });

  it('a rule switched off through the published toggle does not fire either', async () => {
    // `dropEmptyToolNames: false` is the settings-card spelling of the same
    // decision, and it used to be read by nothing at all.
    const host = createHost();
    const disposer = await apply(
      host.ctx,
      { dropEmptyToolNames: false },
      { markers: fakeMarkers(), assemblerPrototype: fakeAssemblerPrototype() },
    );
    // One answered call with an empty name: only `tool-call-name` has anything
    // to say about it, so switching that rule off leaves a clean request. (An
    // unanswered call would still be repaired by `orphan-tool-call`, which is
    // correct — repairs compose — but it would not isolate this rule.)
    const fake = session(
      [
        message('assistant', [{ type: 'tool-call', id: 'call-1', name: '', arguments: '{}' }]),
        message('tool', [], 'call-1'),
      ],
      [80, 81],
    );

    assert.equal(await host.listeners[0]!(payload(fake.value), next), 'next');
    assert.equal(fake.projected.size, 0);
    disposer();
  });

  it('still recovers in fail-safe when the rules are left at their defaults', async () => {
    // The control for the three tests above: same shape, default config, retry.
    const host = createHost();
    const disposer = await apply(
      host.ctx,
      {},
      { markers: fakeMarkers(), assemblerPrototype: fakeAssemblerPrototype() },
    );
    const fake = session(interleaved('call_e'), [90, 91, 92, 93]);

    assert.deepEqual(await host.listeners[0]!(payload(fake.value), next), { kind: 'retry' });
    assert.deepEqual([...fake.projected.keys()], [90]);
    disposer();
  });
});

describe('apply · a runtime mode change reaches the seam', () => {
  /**
   * The reported incident's shape, as a request object the seam can be handed.
   */
  function request(): { messages: readonly MessageLike[] } {
    return {
      messages: [
        message('assistant', [
          { type: 'reasoning', text: 'redo' },
          { type: 'tool-call', id: 'call_1', name: 'bash', arguments: '{}' },
          { type: 'text', text: 'between' },
          { type: 'tool-call', id: 'call_2', name: 'bash', arguments: '{}' },
        ]),
        message('tool', [], 'call_1'),
        message('tool', [], 'call_2'),
        message('user', [{ type: 'text', text: 'continue' }]),
      ],
    };
  }

  /** What the seam did with this request: the message list the runtime would send. */
  function send(
    host: ReturnType<typeof createHost>,
    payload: { messages: readonly MessageLike[] },
  ) {
    const result = host.runtime.streamWithRegistration(payload) as {
      readonly options: { readonly messages: readonly MessageLike[] };
    };
    return result.options.messages;
  }

  it('/heal auto off disarms an installed proactive patch', async () => {
    // `install` receives a mode getter and wrote its runtime mode into a field
    // that getter never read, so this command used to report success and change
    // nothing: the seam kept rewriting every request for the rest of the process.
    const host = createHost();
    const disposer = await apply(
      host.ctx,
      { mode: 'heal' },
      { markers: fakeMarkers(), assemblerPrototype: fakeAssemblerPrototype() },
    );

    const before = request();
    assert.notEqual(send(host, before), before.messages, 'heal mode rewrites before dispatch');

    assert.equal(host.commandDefinition!.handler({ rawInput: 'auto off' }).kind, 'success');

    const after = request();
    assert.equal(send(host, after), after.messages, 'off forwards the request untouched');
    assert.match(host.commandDefinition!.handler({ rawInput: 'status' }).text, /mode = off/);
    disposer();
  });

  it('/heal auto on arms the configured recovery again', async () => {
    const host = createHost();
    const disposer = await apply(
      host.ctx,
      { mode: 'heal' },
      { markers: fakeMarkers(), assemblerPrototype: fakeAssemblerPrototype() },
    );

    host.commandDefinition!.handler({ rawInput: 'auto off' });
    const off = request();
    assert.equal(send(host, off), off.messages);

    assert.equal(host.commandDefinition!.handler({ rawInput: 'auto on' }).kind, 'success');
    // The host booted in `heal`, so `auto on` restores `heal`, not `fail-safe`.
    assert.match(host.commandDefinition!.handler({ rawInput: 'status' }).text, /mode = heal/);

    const armed = request();
    assert.notEqual(send(host, armed), armed.messages, 'the restored heal mode rewrites again');
    disposer();
  });

  it('the reactive hook follows the same mode', async () => {
    // One mode value drives the seam and the hook. If the command could change
    // one without the other, `auto off` would leave a recovery path armed.
    const host = createHost();
    const disposer = await apply(
      host.ctx,
      { mode: 'heal' },
      { markers: fakeMarkers(), assemblerPrototype: fakeAssemblerPrototype() },
    );
    const fake = session(
      [
        message('assistant', [{ type: 'tool-call', id: 'call_x', name: '', arguments: '{}' }]),
        message('user', [{ type: 'text', text: 'next' }]),
      ],
      [200, 201],
    );

    assert.deepEqual(await host.listeners[0]!(payload(fake.value), next), { kind: 'retry' });
    host.commandDefinition!.handler({ rawInput: 'auto off' });
    assert.equal(await host.listeners[0]!(payload(fake.value), next), 'next');
    disposer();
  });

  it('a check boot can be armed into fail-safe recovery', async () => {
    const host = createHost();
    const disposer = await apply(
      host.ctx,
      { mode: 'check' },
      { markers: fakeMarkers(), assemblerPrototype: fakeAssemblerPrototype() },
    );
    assert.match(host.commandDefinition!.handler({ rawInput: 'status' }).text, /mode = check/);

    host.commandDefinition!.handler({ rawInput: 'auto on' });
    // `check` cannot recover, so the configured mode falls back to the default.
    assert.match(host.commandDefinition!.handler({ rawInput: 'status' }).text, /mode = fail-safe/);
    disposer();
  });
});

describe('apply · live settings updates reach the running plugin', () => {
  /**
   * Every `Config` field is `.volatile()`, which is the Harness's contract for
   * "this value may change while the plugin runs". The host commits the new value
   * without remounting and dispatches `loader/volatile-update`. Reading settings
   * once in `apply` made the settings card restart-only — including the two repair
   * switches and the mode control it exists to edit.
   */

  /** A raw config whose fields are volatile refs, as the host supplies them. */
  function volatileConfig(state: { mode: string; rules?: unknown }) {
    return {
      get mode() {
        return { get: () => state.mode };
      },
      get rules() {
        return { get: () => state.rules };
      },
    };
  }

  function request(): { messages: readonly MessageLike[] } {
    return {
      messages: [
        message('assistant', [
          { type: 'reasoning', text: 'redo' },
          { type: 'tool-call', id: 'call_1', name: 'bash', arguments: '{}' },
          { type: 'text', text: 'between' },
          { type: 'tool-call', id: 'call_2', name: 'bash', arguments: '{}' },
        ]),
        message('tool', [], 'call_1'),
        message('tool', [], 'call_2'),
        message('user', [{ type: 'text', text: 'continue' }]),
      ],
    };
  }

  function send(
    host: ReturnType<typeof createHost>,
    payload: { messages: readonly MessageLike[] },
  ) {
    const result = host.runtime.streamWithRegistration(payload) as {
      readonly options: { readonly messages: readonly MessageLike[] };
    };
    return result.options.messages;
  }

  it('applies a mode change from the settings card without a restart', async () => {
    const host = createHost();
    const state = { mode: 'heal' };
    const disposer = await apply(host.ctx, volatileConfig(state), {
      markers: fakeMarkers(),
      assemblerPrototype: fakeAssemblerPrototype(),
    });

    const before = request();
    assert.notEqual(send(host, before), before.messages, 'heal mode rewrites');

    state.mode = 'off';
    assert.equal(host.volatileListeners.length, 1, 'the plugin subscribes to live updates');
    host.volatileListeners[0]!();

    const after = request();
    assert.equal(send(host, after), after.messages, 'the new mode reaches the seam');
    assert.match(host.commandDefinition!.handler({ rawInput: 'status' }).text, /mode = off/);
    disposer();
  });

  it('applies a rule change from the settings card to the reactive path', async () => {
    const host = createHost();
    const state: { mode: string; rules?: unknown } = { mode: 'fail-safe' };
    const disposer = await apply(host.ctx, volatileConfig(state), {
      markers: fakeMarkers(),
      assemblerPrototype: fakeAssemblerPrototype(),
    });

    const defective = () => [
      message('assistant', [{ type: 'tool-call', id: 'call-1', name: '', arguments: '{}' }]),
      message('tool', [], 'call-1'),
    ];

    const first = session(defective(), [300, 301]);
    assert.deepEqual(await host.listeners[0]!(payload(first.value), next), { kind: 'retry' });

    // Turn the rule off through its published switch, as the card would.
    state.rules = { 'tool-call-name': { enabled: false } };
    host.volatileListeners[0]!();

    const second = session(defective(), [302, 303]);
    assert.equal(await host.listeners[0]!(payload(second.value), next), 'next');
    assert.equal(second.projected.size, 0);
    disposer();
  });

  it('keeps the previous configuration when the update is rejected', async () => {
    const host = createHost();
    const state = { mode: 'heal' };
    const raw = volatileConfig(state);
    const disposer = await apply(host.ctx, raw, {
      markers: fakeMarkers(),
      assemblerPrototype: fakeAssemblerPrototype(),
    });

    state.mode = 'not-a-mode';
    host.volatileListeners[0]!();

    assert.equal(
      host.warn.some((line) => line.includes('ignoring an invalid live settings update')),
      true,
      `expected a warning, got ${JSON.stringify(host.warn)}`,
    );
    const after = request();
    assert.notEqual(send(host, after), after.messages, 'heal mode is still in force');
    disposer();
  });
});

describe('apply · proactive projection', () => {
  /** The payload `dsh-agent-loop` dispatches before each step. */
  const preStep = (sessionValue: unknown, aborted = false) => ({
    agent: { session: sessionValue },
    signal: { aborted },
  });

  const defective = () => [
    message('assistant', [
      { type: 'text', text: 'working' },
      { type: 'tool-call', id: 'call-3', name: '', arguments: '{}' },
    ]),
  ];

  it('repairs the projection before the request is derived (mode: heal)', async () => {
    const host = createHost();
    const disposer = await apply(
      host.ctx,
      { mode: 'heal' },
      { markers: fakeMarkers(), assemblerPrototype: fakeAssemblerPrototype() },
    );
    const fake = session(defective(), [10]);

    assert.equal(await host.preStepListeners[0]!(preStep(fake.value), next), 'next');
    assert.equal(fake.projected.size, 1, 'the malformed message must be projected');
    assert.equal(
      (fake.projected.get(10) as { content: readonly unknown[] }).content.length,
      1,
      'the empty-name call must be gone from the projected message',
    );
    disposer();
  });

  it('does nothing in mode: fail-safe, which is reactive by contract', async () => {
    const host = createHost();
    const disposer = await apply(
      host.ctx,
      { mode: 'fail-safe' },
      { markers: fakeMarkers(), assemblerPrototype: fakeAssemblerPrototype() },
    );
    const fake = session(defective(), [10]);

    assert.equal(await host.preStepListeners[0]!(preStep(fake.value), next), 'next');
    assert.equal(fake.projected.size, 0);
    disposer();
  });

  it('does nothing in mode: check, which is audit-only', async () => {
    const host = createHost();
    const disposer = await apply(
      host.ctx,
      { mode: 'check' },
      { markers: fakeMarkers(), assemblerPrototype: fakeAssemblerPrototype() },
    );
    const fake = session(defective(), [10]);

    assert.equal(await host.preStepListeners[0]!(preStep(fake.value), next), 'next');
    assert.equal(fake.projected.size, 0);
    disposer();
  });

  it('does nothing in mode: off', async () => {
    const host = createHost();
    const disposer = await apply(
      host.ctx,
      { mode: 'off' },
      { markers: fakeMarkers(), assemblerPrototype: fakeAssemblerPrototype() },
    );
    const fake = session(defective(), [10]);

    assert.equal(await host.preStepListeners[0]!(preStep(fake.value), next), 'next');
    assert.equal(fake.projected.size, 0);
    disposer();
  });

  it('skips an aborted step', async () => {
    const host = createHost();
    const disposer = await apply(
      host.ctx,
      { mode: 'heal' },
      { markers: fakeMarkers(), assemblerPrototype: fakeAssemblerPrototype() },
    );
    const fake = session(defective(), [10]);

    assert.equal(await host.preStepListeners[0]!(preStep(fake.value, true), next), 'next');
    assert.equal(fake.projected.size, 0);
    disposer();
  });

  it('projects nothing for a clean history', async () => {
    const host = createHost();
    const disposer = await apply(
      host.ctx,
      { mode: 'heal' },
      { markers: fakeMarkers(), assemblerPrototype: fakeAssemblerPrototype() },
    );
    const fake = session([message('user', [{ type: 'text', text: 'hi' }])], [1]);

    assert.equal(await host.preStepListeners[0]!(preStep(fake.value), next), 'next');
    assert.equal(fake.projected.size, 0);
    disposer();
  });

  it('is idempotent: a second pre-step projects nothing new', async () => {
    const host = createHost();
    const disposer = await apply(
      host.ctx,
      { mode: 'heal' },
      { markers: fakeMarkers(), assemblerPrototype: fakeAssemblerPrototype() },
    );
    const fake = session(defective(), [10]);

    await host.preStepListeners[0]!(preStep(fake.value), next);
    const afterFirst = fake.projected.size;
    await host.preStepListeners[0]!(preStep(fake.value), next);
    assert.equal(fake.projected.size, afterFirst);
    disposer();
  });

  it('never breaks the step when the projection pass throws', async () => {
    // A repair plugin must never be the thing that breaks a request. A rule that
    // throws on a shape it was not written against would otherwise propagate
    // into `agent/pre-step` and fail the step.
    const host = createHost();
    const disposer = await apply(
      host.ctx,
      { mode: 'heal' },
      { markers: fakeMarkers(), assemblerPrototype: fakeAssemblerPrototype() },
    );
    const throwing = {
      set() {
        throw new Error('boom');
      },
      get() {
        return undefined;
      },
    };
    const fake = {
      surface: { nodes: [10] },
      surfaceManager: { _state: { projectedMessages: throwing, contentGeneration: 0 } },
      deriveMessages: () => defective(),
    };

    assert.equal(await host.preStepListeners[0]!(preStep(fake), next), 'next');
    assert.equal(
      host.warn.some((line) => line.includes('the projection pass threw')),
      true,
      `expected a warning, got ${JSON.stringify(host.warn)}`,
    );
    disposer();
  });

  it('reports a whole-message drop it cannot project', async () => {
    // `orphan-tool-result` drops the result whose call `tool-call-name` removed.
    // The projection map can replace content but cannot remove a message, so the
    // drop is reported rather than silently treated as repaired.
    const host = createHost();
    const disposer = await apply(
      host.ctx,
      { mode: 'heal' },
      { markers: fakeMarkers(), assemblerPrototype: fakeAssemblerPrototype() },
    );
    const fake = session(
      [
        message('assistant', [{ type: 'tool-call', id: 'call-1', name: '', arguments: '{}' }]),
        message('tool', [], 'call-1'),
      ],
      [10, 11],
    );

    assert.equal(await host.preStepListeners[0]!(preStep(fake.value), next), 'next');
    assert.equal(
      host.warn.some((line) => line.includes('cannot be projected')),
      true,
      `expected an unprojectable warning, got ${JSON.stringify(host.warn)}`,
    );
    disposer();
  });
});

describe('apply · the cause-level patch follows the mode', () => {
  /** A raw config whose mode is a volatile ref, as the host supplies it. */
  function volatileConfig(state: { mode: string }) {
    return {
      get mode() {
        return { get: () => state.mode };
      },
    };
  }

  const marker = (target: AssemblerTarget) =>
    (target as Record<symbol, unknown>)[ASSEMBLER_PATCH_MARKER];

  it('installs on heal, removes on off, and reinstalls on heal', async () => {
    // The patch drops blocks, which is a repair. A mode switch to `off` must stop
    // it, and a switch back must resume — otherwise the patch outlives the mode
    // that justified it.
    const host = createHost();
    const assembler = fakeAssemblerPrototype();
    const state = { mode: 'heal' };
    const disposer = await apply(host.ctx, volatileConfig(state), {
      markers: fakeMarkers(),
      assemblerPrototype: assembler,
    });

    assert.notEqual(marker(assembler), undefined, 'heal mode installs the patch');

    state.mode = 'off';
    host.volatileListeners[0]!();
    assert.equal(marker(assembler), undefined, 'off mode removes it');

    state.mode = 'heal';
    host.volatileListeners[0]!();
    assert.notEqual(marker(assembler), undefined, 'heal mode reinstalls it');

    disposer();
    assert.equal(marker(assembler), undefined, 'dispose removes it');
  });

  it('does not install in check mode, which is audit-only', async () => {
    const host = createHost();
    const assembler = fakeAssemblerPrototype();
    const disposer = await apply(
      host.ctx,
      { mode: 'check' },
      {
        markers: fakeMarkers(),
        assemblerPrototype: assembler,
      },
    );
    assert.equal(marker(assembler), undefined);
    disposer();
  });

  it('does not install in off mode', async () => {
    const host = createHost();
    const assembler = fakeAssemblerPrototype();
    const disposer = await apply(
      host.ctx,
      { mode: 'off' },
      {
        markers: fakeMarkers(),
        assemblerPrototype: assembler,
      },
    );
    assert.equal(marker(assembler), undefined);
    disposer();
  });

  it('arms and disarms through /heal auto on and auto off', async () => {
    // `/heal auto on` from a `check` boot must start dropping blocks, and
    // `auto off` must stop — the command changes the mode, so the patch follows.
    const host = createHost();
    const assembler = fakeAssemblerPrototype();
    const disposer = await apply(
      host.ctx,
      { mode: 'check' },
      {
        markers: fakeMarkers(),
        assemblerPrototype: assembler,
      },
    );

    assert.equal(marker(assembler), undefined, 'check mode does not install it');

    host.commandDefinition!.handler({ rawInput: 'auto on' });
    assert.notEqual(marker(assembler), undefined, 'auto on installs it');

    host.commandDefinition!.handler({ rawInput: 'auto off' });
    assert.equal(marker(assembler), undefined, 'auto off removes it');

    disposer();
  });
});

describe('apply · a refusing command registry', () => {
  it('warns instead of failing, and keeps the patches installed', async () => {
    // `/heal` is a convenience, not a repair path. A registry that refuses the
    // command must not take the patches down with it.
    class FakeRuntime {
      streamWithRegistration(options: unknown): unknown {
        return options;
      }
    }
    const runtime = new FakeRuntime();
    const warn: string[] = [];
    const assembler = fakeAssemblerPrototype();
    const ctx = {
      get: (name: string) => (name === 'llm' ? runtime : undefined),
      logger: { info: () => {}, warn: (m: string) => warn.push(m) },
      on: () => () => {},
      inject: (_deps: string[], callback: (context: unknown) => void) => {
        callback({
          commands: {
            register() {
              throw new Error('registry refused');
            },
          },
        });
      },
    };

    const disposer = await apply(
      ctx,
      {},
      {
        markers: fakeMarkers(),
        assemblerPrototype: assembler,
      },
    );

    assert.equal(
      warn.some((line) => line.includes('could not register /heal')),
      true,
      `expected a warning, got ${JSON.stringify(warn)}`,
    );
    assert.notEqual(
      (assembler as Record<symbol, unknown>)[ASSEMBLER_PATCH_MARKER],
      undefined,
      'the cause-level patch must survive a refused command',
    );
    disposer();
  });
});

describe('apply · a host that refuses listeners', () => {
  it('warns instead of failing, and keeps the patches installed', async () => {
    // The seam and the assembler patch are already installed when the hooks are
    // registered. A host that refuses a listener must not leave them leaked for a
    // plugin it reported as failed.
    class FakeRuntime {
      streamWithRegistration(options: unknown): unknown {
        return options;
      }
    }
    const runtime = new FakeRuntime();
    const warn: string[] = [];
    const assembler = fakeAssemblerPrototype();
    const ctx = {
      get: (name: string) => (name === 'llm' ? runtime : undefined),
      logger: { info: () => {}, warn: (m: string) => warn.push(m) },
      on: () => {
        throw new Error('no listeners');
      },
      inject: () => {},
    };

    const disposer = await apply(
      ctx,
      {},
      {
        markers: fakeMarkers(),
        assemblerPrototype: assembler,
      },
    );

    assert.equal(
      warn.filter((line) => line.includes('could not subscribe')).length,
      3,
      `expected three warnings, got ${JSON.stringify(warn)}`,
    );
    assert.notEqual(
      (assembler as Record<symbol, unknown>)[ASSEMBLER_PATCH_MARKER],
      undefined,
      'the cause-level patch must survive a refused listener',
    );
    disposer();
  });
});
