/**
 * Deriving a message history from a session log.
 *
 * This exists because of a bug I made and nearly shipped. A first version of the
 * audit script read `data.message` for every event type. Three event types carry
 * messages, and they do **not** carry them in the same place:
 *
 *   user/message      -> `data` **is** the message
 *   assistant/message -> `data.message`
 *   tool/result       -> `data.message`
 *
 * The result was an assistant-only history — 1 054 of 2 325 messages, with every
 * one of the 1 107 tool results silently dropped. Nothing threw. The audit
 * reported "0 stranded results", which was true only because the results were
 * never there to be stranded, and the cascade it existed to verify was hidden.
 *
 * The lesson is narrow and worth pinning: for a log parser, a wrong-but-quiet
 * shape read produces a plausible number, and a plausible number is worse than a
 * crash.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'vite-plus/test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { resolveInstalledEntry } from '../src/resolve-harness.ts';
import type { StoreFs } from '../src/resolve-harness.ts';
import { countRoles, deriveMessages, messageOf } from '../scripts/session-history.ts';
import type { SessionMessage } from '../scripts/session-history.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * Read the `text` of a message's first content block.
 *
 * A log message's content is `unknown[]` by design — the parser must survive
 * shapes it was not written against — so reading into a block needs a narrow.
 * Doing it here keeps the assertions readable.
 */
function firstBlockText(message: SessionMessage | undefined): unknown {
  const block = message?.content?.[0];
  if (typeof block !== 'object' || block === null) return undefined;
  return (block as { text?: unknown }).text;
}

/** The real shapes, taken from actual session events. */
const USER_EVENT = {
  type: 'user/message',
  seq: 9,
  data: {
    role: 'user',
    content: [{ type: 'text', text: 'hello' }],
    source: { kind: 'user' },
    id: 'm-1',
  },
};

const ASSISTANT_EVENT = {
  type: 'assistant/message',
  seq: 11,
  data: {
    turn: 1,
    step: 1,
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'hi' }],
      source: { kind: 'model', provider: 'p', model: 'm' },
      id: 'm-2',
    },
  },
};

const TOOL_EVENT = {
  type: 'tool/result',
  seq: 42,
  data: {
    turn: 1,
    step: 1,
    message: {
      role: 'tool',
      toolCallId: 'call_1',
      content: [{ type: 'text', text: 'ok' }],
      source: { kind: 'tool', callId: 'call_1' },
    },
  },
};

const OTHER_EVENT = { type: 'step/start', seq: 10, data: { turn: 1, step: 1 } };

describe('messageOf', () => {
  it('reads the message from each of the three real shapes', () => {
    assert.equal(messageOf(USER_EVENT)?.role, 'user');
    assert.equal(messageOf(ASSISTANT_EVENT)?.role, 'assistant');
    assert.equal(messageOf(TOOL_EVENT)?.role, 'tool');
  });

  it('finds the tool result, which is the one the shape trap dropped', () => {
    // `data.message` for this event, not `data` — reading the wrong one yields
    // undefined and silently loses every tool result in the log.
    assert.equal(messageOf(TOOL_EVENT)?.toolCallId, 'call_1');
    assert.equal(firstBlockText(messageOf(TOOL_EVENT)), 'ok');
  });

  it('does not mistake `data` for the message on a tool result', () => {
    // The regression in one assertion: `data` here has no `role`, so treating it
    // as the message must not produce a message.
    assert.equal(messageOf({ type: 'tool/result', data: TOOL_EVENT.data })?.role, 'tool');
    assert.equal(messageOf({ type: 'tool/result', data: { turn: 1, step: 1 } }), undefined);
  });

  it('returns undefined for events that carry no message', () => {
    for (const event of [
      OTHER_EVENT,
      { type: 'user/message' },
      { type: 'assistant/message' },
      {},
      null,
      undefined,
    ]) {
      assert.equal(messageOf(event as never), undefined);
    }
  });

  it('does not throw on a malformed event', () => {
    for (const event of [null, undefined, 7, 'x', [], { type: 'user/message', data: 7 }]) {
      assert.doesNotThrow(() => messageOf(event as never));
    }
  });
});

describe('deriveMessages', () => {
  const log = [
    JSON.stringify(USER_EVENT),
    JSON.stringify(OTHER_EVENT),
    JSON.stringify(ASSISTANT_EVENT),
    JSON.stringify(TOOL_EVENT),
  ].join('\n');

  it('keeps every role, in log order', () => {
    const { messages } = deriveMessages(log);
    assert.deepEqual(
      messages.map((message) => message.role),
      ['user', 'assistant', 'tool'],
      'an assistant-only history means the tool shape was read wrongly',
    );
  });

  it('reports the roles it found', () => {
    const { messages } = deriveMessages(log);
    assert.deepEqual(countRoles(messages), { user: 1, assistant: 1, tool: 1 });
  });

  it('ignores events that carry no message without reporting them as skipped', () => {
    const { skipped } = deriveMessages(log);
    assert.deepEqual(skipped, [], 'a step/start is not a skip; it is simply not a message');
  });

  it('reports a message-carrying event whose message is missing', () => {
    const { messages, skipped } = deriveMessages(
      JSON.stringify({ type: 'assistant/message', seq: 5, data: {} }),
    );
    assert.deepEqual(messages, []);
    assert.equal(skipped.length, 1);
    assert.match(skipped[0]!.reason, /carried no message/);
    assert.equal(skipped[0]!.seq, 5);
  });

  it('skips unparseable lines and reports them', () => {
    const { messages, skipped } = deriveMessages(`not json\n${JSON.stringify(USER_EVENT)}`);
    assert.equal(messages.length, 1);
    assert.equal(skipped.length, 1);
    assert.match(skipped[0]!.reason, /unparseable/);
  });

  it('tolerates blank lines and a trailing newline', () => {
    const { messages } = deriveMessages(`\n\n${JSON.stringify(USER_EVENT)}\n\n`);
    assert.equal(messages.length, 1);
  });

  it('returns nothing for an empty log', () => {
    assert.deepEqual(deriveMessages(''), { messages: [], skipped: [] });
  });
});

describe('session-history · agreement with the harness projection', () => {
  /**
   * The mirror must agree with the harness, not merely look right.
   *
   * It is a reimplementation of `deriveEventMessage`, so the only thing that
   * makes it trustworthy is checking it against the original. The first version
   * omitted `system/message` and `developer/message`: on a real 2,343-message
   * history it read 2,333, silently dropping ten system messages. Every message it
   * did read was byte-identical, which is exactly why nothing caught it.
   */
  /** The two harness functions this file compares its mirror against. */
  interface HarnessProjection {
    readonly foldSurface: (events: unknown[]) => {
      readonly projectedMessages: Map<number, unknown>;
    };
    readonly deriveEventMessage: (event: unknown, projected: Map<number, unknown>) => unknown;
  }

  /** Import a module specifier, or `undefined` when it does not exist here. */
  async function tryImport(specifier: string): Promise<Record<string, unknown> | undefined> {
    try {
      return (await import(specifier)) as Record<string, unknown>;
    } catch {
      return undefined;
    }
  }

  /**
   * Every place the harness projection may live, in preference order.
   *
   * The two published DSH channels export the same two functions from different
   * modules, so a single hard-coded import cannot cover both:
   *
   *   - `foldSurface` moved on the 0.2.3 line. The 0.2.2 rc channel exports it
   *     from the `@deepseek-ai/dsh-session/surface` subpath; 0.2.3-alpha.4 moved
   *     it to `@deepseek-ai/dsh-session-store`, and `dsh-session` no longer
   *     publishes `/surface` at all (it is a library now, not the plugin).
   *   - `deriveEventMessage` stays on `@deepseek-ai/dsh-session` (and is
   *     re-exported from `/surface` on the rc channel).
   *
   * The first version of this helper stopped after one normal resolution, which
   * made it *weaker* than its neighbours: on a clean checkout with no
   * `NODE_PATH` the store scan finds the harness and every other
   * harness-dependent test runs, while this one failed. So the same three
   * layers apply here — an explicit override, a normal resolution of each
   * package that may own the function, then a bounded scan of the pnpm stores.
   */
  async function* harnessProjectionModules(): AsyncGenerator<Record<string, unknown>> {
    const override = process.env.DSH_SESSION_MODULE;
    if (override !== undefined && override.length > 0) {
      const module = await tryImport(override);
      if (module !== undefined) yield module;
    }

    for (const specifier of [
      // 0.2.3-alpha.4 and later: the plugin/export carrier of the surface fold.
      '@deepseek-ai/dsh-session-store',
      // 0.2.2 rc channel: the subpath that carried the fold before the split.
      '@deepseek-ai/dsh-session/surface',
      // Both channels: the event-to-message projection.
      '@deepseek-ai/dsh-session',
    ]) {
      const module = await tryImport(specifier);
      if (module !== undefined) yield module;
    }

    const { existsSync, readdirSync } = await import('node:fs');
    const { homedir } = await import('node:os');
    const storeFs: StoreFs = {
      readdir: (dir) => readdirSync(dir),
      exists: (path) => existsSync(path),
      join: (...parts) => join(...parts),
    };
    for (const [packageName, inner] of [
      ['@deepseek-ai/dsh-session-store', 'lib/index.js'],
      ['@deepseek-ai/dsh-session', 'lib/types/surface.js'],
      ['@deepseek-ai/dsh-session', 'lib/index.js'],
    ] as const) {
      const found = resolveInstalledEntry(packageName, inner, storeFs, homedir());
      if (found === undefined) continue;
      const module = await tryImport(pathToFileURL(found).href);
      if (module !== undefined) yield module;
    }
  }

  /**
   * Resolve both projection functions, taking each from the first module that
   * exports it.
   *
   * Combining them by name rather than taking one module means an override that
   * points at a module carrying only one of the two still contributes the other
   * from the installed harness. Neither function may be substituted with a local
   * reimplementation — that is the mirror this test exists to check.
   */
  async function loadHarnessProjection(): Promise<HarnessProjection | undefined> {
    let foldSurface: HarnessProjection['foldSurface'] | undefined;
    let deriveEventMessage: HarnessProjection['deriveEventMessage'] | undefined;
    for await (const module of harnessProjectionModules()) {
      if (foldSurface === undefined && typeof module.foldSurface === 'function') {
        foldSurface = module.foldSurface as HarnessProjection['foldSurface'];
      }
      if (deriveEventMessage === undefined && typeof module.deriveEventMessage === 'function') {
        deriveEventMessage = module.deriveEventMessage as HarnessProjection['deriveEventMessage'];
      }
      if (foldSurface !== undefined && deriveEventMessage !== undefined) {
        return { foldSurface, deriveEventMessage };
      }
    }
    return undefined;
  }

  const shapes = readFileSync(join(HERE, 'fixtures', 'projection-shapes.jsonl'), 'utf8');

  it('projects the shape fixture through the mirror', () => {
    const { messages } = deriveMessages(shapes);
    assert.deepEqual(
      messages.map((message) => message.role),
      ['system', 'user', 'assistant', 'tool', 'developer', 'assistant', 'tool'],
      'system and developer messages are kept; the empty assistant turn is not',
    );
  });

  it('matches the harness event-for-event, when the harness is installed', async () => {
    const harness = await loadHarnessProjection();
    if (harness === undefined) {
      // Same contract as the other harness-dependent tests: name what did not run.
      assert.ok(
        process.env.DSH_HEAL_ALLOW_NO_HARNESS === '1',
        'the DSH session package is not installed, so the mirror was not checked ' +
          'against it; set DSH_HEAL_ALLOW_NO_HARNESS=1 to accept that',
      );
      return;
    }

    const { foldSurface, deriveEventMessage } = harness;

    const parsed = shapes
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as { type?: string; seq?: number });
    const events = parsed.filter(
      (event) => event.type !== 'session' && typeof event.seq === 'number',
    );
    const folded = foldSurface(events);

    const theirs: unknown[] = [];
    for (const event of events) {
      const message = deriveEventMessage(event, folded.projectedMessages);
      if (message === undefined || message === null) continue;
      theirs.push(message);
    }
    const mine = deriveMessages(shapes).messages;

    assert.equal(mine.length, theirs.length, 'the mirror must project the same number of messages');
    for (let index = 0; index < mine.length; index += 1) {
      assert.deepEqual(
        JSON.parse(JSON.stringify(mine[index])),
        JSON.parse(JSON.stringify(theirs[index])),
        `message ${index} must match the harness exactly`,
      );
    }
  });
});
