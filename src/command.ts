/**
 * User-facing `/heal` slash command for the DSH command palette.
 *
 * Provides:
 *   - `/heal`: Audits current session history for corrupt blocks and displays health.
 *   - `/heal auto on`: Enables automatic fail-safe error recovery.
 *   - `/heal auto off`: Disables automatic recovery (manual only, zero intervention).
 *   - `/heal status`: Displays active configuration and rule set.
 *   - `/heal doctor`: Reports whether the plugin's wiring is actually live.
 *
 * Mounted via Cordis `ctx.inject(['commands'])` so it degrades gracefully to a
 * no-op in headless, CLI, or test environments without the commands service.
 *
 * @module dsh-healer/command
 */

import type { HealMode } from './config.ts';
import { createHealer, enabledRuleIds } from './engine.ts';
import { DEFAULT_RULES } from './rules/index.ts';
import type { HealableSession, HealerOptions, MessageLike } from './types.ts';

export interface CommandInvocationLike {
  readonly rawInput: string;
  readonly agent?: { readonly session?: HealableSession };
  readonly signal?: unknown;
}

export type CommandOutcome =
  | { readonly kind: 'success'; readonly text: string }
  | { readonly kind: 'error'; readonly text: string };

/**
 * Runtime state a `/heal doctor` report needs.
 *
 * Every field is a fact about the **live** host, which is the point: this plugin
 * installs itself by patching a prototype and subscribing to a waterfall, and
 * either step can fail without an exception — a host with no event bus, a
 * duplicated `@deepseek-ai/dsh-llm`, or a `mode: off` load all leave a plugin
 * that looks installed and repairs nothing. Reporting the wiring is cheaper than
 * debugging a 400 that never clears.
 */
export interface HealDiagnostics {
  readonly mode: HealMode;
  readonly rules: readonly string[];
  /** Whether the outbound seam wrapper is installed on the runtime prototype. */
  readonly patched: boolean;
  /** Whether the `agent/request-error` listener is registered. */
  readonly reactiveHook: boolean;
  /**
   * Whether the cause-level `BlockAssembler` patch is installed.
   *
   * `undefined` when the host could not report it (an older wiring), so the
   * doctor can distinguish "not installed" from "not inspected".
   */
  readonly assembler?: boolean;
  /** Whether the proactive `agent/pre-step` projection hook is registered. */
  readonly projectionHook?: boolean;
  /**
   * Whether this session exposes the projection store the reactive path writes.
   * `undefined` when the invocation carries no session to inspect.
   */
  readonly projection?: boolean;
  /**
   * Whether a transiently failed auto-review reviewer call is retried.
   *
   * `undefined` when the host cannot report it. A configured retry that the
   * mode gates off reports `false`, which is informational: unlike the wiring
   * flags, it does not make the install unhealthy.
   */
  readonly reviewerRetry?: boolean;
}

export interface CommandController {
  getMode(): HealMode;
  setMode(mode: HealMode): void;
  activeRules?(): readonly string[];
  /**
   * The resolved rule configuration every repair must honour.
   *
   * `/heal` repairs with this, not with the built-in defaults, so a rule the
   * operator disabled stays disabled when the command runs. Omitting it means
   * "defaults", which is only correct for a host that supplies no configuration.
   */
  healOptions?(): HealerOptions | undefined;
  /**
   * The mode `/heal auto on` arms.
   *
   * It is the mode the host was *configured* with — restored rather than
   * replaced by a hard-coded `fail-safe`, so `auto off` followed by `auto on`
   * returns to the operator's own setting instead of downgrading a `heal` boot.
   */
  armMode?(): HealMode;
  /** Live wiring, for `/heal doctor`. Omit in hosts that cannot report it. */
  diagnose?(session: unknown): HealDiagnostics;
}

export interface CommandsRegistryLike {
  register(definition: {
    name: string;
    description: string;
    input?: { hint?: string };
    handler(invocation: CommandInvocationLike): CommandOutcome | Promise<CommandOutcome>;
  }): void | (() => void);
}

/**
 * Read a live session's model-visible messages.
 *
 * Prefers the session's own projection: it is exactly what the harness would
 * send. Falls back to folding the raw event log when the session exposes no
 * `deriveMessages` — a detached session or a test double. Returns an empty list
 * for anything else, so every caller degrades to "nothing found" rather than
 * throwing inside a slash command.
 */
function sessionMessages(session: unknown): readonly MessageLike[] {
  if (typeof session !== 'object' || session === null) return [];
  const s = session as HealableSession;

  if (typeof s.deriveMessages === 'function') {
    try {
      const derived = s.deriveMessages();
      if (Array.isArray(derived)) return derived;
    } catch {}
  }

  if (typeof s.seq === 'number' && typeof s.eventAt === 'function') {
    const messages: MessageLike[] = [];
    for (let i = 0; i < s.seq; i += 1) {
      try {
        const event = s.eventAt(i) as { data?: { message?: MessageLike } } | undefined;
        const msg = event?.data?.message;
        if (typeof msg === 'object' && msg !== null) messages.push(msg);
      } catch {}
    }
    return messages;
  }

  return [];
}

/**
 * Count assistant messages whose tool calls are not a contiguous final run.
 *
 * Mirrors the `tool-call-order` rule: a text or reasoning block between (or after)
 * tool calls is the shape the reported provider 400 rejected. The diagnostic half
 * exists so `/heal` names the defect it is about to repair.
 */
function countInterleavedMessages(messages: readonly MessageLike[]): number {
  let count = 0;
  for (const message of messages) {
    if (typeof message !== 'object' || message === null) continue;
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue;
    let sawCall = false;
    let interleaved = false;
    for (const block of message.content) {
      const tag =
        typeof block === 'object' && block !== null
          ? (block as { type?: unknown }).type
          : undefined;
      const isCall = tag === 'tool-call' || tag === 'tool_use';
      if (isCall) sawCall = true;
      else if (sawCall) {
        interleaved = true;
        break;
      }
    }
    if (interleaved) count += 1;
  }
  return count;
}

/**
 * Count assistant tool calls that the next message never answers.
 *
 * Mirrors the `orphan-tool-call` rule, including its tail guard: a call run that
 * reaches the end of the history may still be in flight in a live session, so it
 * is not a defect `/heal` should report. This is the diagnostic half — the rule
 * is the repair half — and both exist because "history healthy" while every
 * request is rejected by a strict provider is the worst thing this command can
 * say.
 */
function countUnansweredCalls(messages: readonly MessageLike[]): number {
  let unanswered = 0;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (typeof message !== 'object' || message === null) continue;
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue;

    const calls: string[] = [];
    for (const block of message.content) {
      if (typeof block !== 'object' || block === null) continue;
      const candidate = block as { type?: string; id?: string };
      if (candidate.type !== 'tool-call' && candidate.type !== 'tool_use') continue;
      if (typeof candidate.id === 'string' && candidate.id.length > 0) calls.push(candidate.id);
    }
    if (calls.length === 0) continue;

    const answered = new Set<string>();
    let end = index + 1;
    for (; end < messages.length; end += 1) {
      const next = messages[end];
      if (typeof next !== 'object' || next === null || next.role !== 'tool') break;
      const callId = (next as { toolCallId?: unknown }).toolCallId;
      if (typeof callId === 'string' && callId.length > 0) answered.add(callId);
    }
    // A pending call is always at the transcript boundary; the conversation has
    // not moved past this one yet.
    if (end >= messages.length) continue;
    for (const callId of calls) if (!answered.has(callId)) unanswered += 1;
  }
  return unanswered;
}

/** What `/heal`'s audit counts, per known defect class. */
export interface SessionAudit {
  readonly emptyNames: number;
  readonly unansweredCalls: number;
  readonly interleavedMessages: number;
  readonly orphanedResults: number;
  readonly totalMessages: number;
}

/** The rule that repairs each defect class the audit counts. */
const AUDIT_RULE_IDS = {
  emptyNames: 'tool-call-name',
  unansweredCalls: 'orphan-tool-call',
  interleavedMessages: 'tool-call-order',
  orphanedResults: 'orphan-tool-result',
} as const;

/**
 * Audit defect classes the operator has configured *off*.
 *
 * The audit counts defects independently of the rule set — that is its job, and
 * it is why `/heal` can still tell you a history is broken after you disabled the
 * repair. What it must not do is imply a repair happened. Naming the disabled
 * rule turns "reported but not fixed" into something the operator can act on.
 */
function disabledRulesFor(
  audit: SessionAudit,
  options: HealerOptions | undefined,
): readonly string[] {
  const armed = new Set(enabledRuleIds(DEFAULT_RULES, options));
  const disabled: string[] = [];
  for (const field of Object.keys(AUDIT_RULE_IDS) as (keyof typeof AUDIT_RULE_IDS)[]) {
    if (audit[field] > 0 && !armed.has(AUDIT_RULE_IDS[field])) disabled.push(AUDIT_RULE_IDS[field]);
  }
  return disabled;
}

/** Audit a session in memory for known assembler corruption. */
export function auditSessionHistory(session: unknown): SessionAudit {
  let emptyNames = 0;
  let orphanedResults = 0;
  const messages = sessionMessages(session);
  const totalMessages = messages.length;

  const survivingCalls = new Set<string>();
  const toolResults: string[] = [];

  for (const message of messages) {
    if (typeof message !== 'object' || message === null) continue;

    if (message.role === 'assistant' && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (typeof block !== 'object' || block === null) continue;
        const b = block as { type?: string; name?: string; id?: string };
        if (b.type === 'tool-call' || b.type === 'tool_use') {
          if (typeof b.name !== 'string' || b.name.trim().length === 0) {
            emptyNames += 1;
          } else if (typeof b.id === 'string' && b.id.length > 0) {
            survivingCalls.add(b.id);
          }
        }
      }
    } else if (message.role === 'tool') {
      const callId = (message as { toolCallId?: unknown }).toolCallId;
      if (typeof callId === 'string' && callId.length > 0) {
        toolResults.push(callId);
      }
    }
  }

  for (const callId of toolResults) {
    if (!survivingCalls.has(callId)) {
      orphanedResults += 1;
    }
  }

  return {
    emptyNames,
    unansweredCalls: countUnansweredCalls(messages),
    interleavedMessages: countInterleavedMessages(messages),
    orphanedResults,
    totalMessages,
  };
}

/**
 * What one in-memory projection pass changed.
 *
 * The split is not cosmetic: the harness's projection store can express only one
 * of the two repairs.
 *
 * - `projected` — messages whose **content** was rewritten. `projectedMessages`
 *   is a `Map<seq, message>` and `deriveEventMessage` returns the mapped message
 *   in place of the node's own one, so a block-level drop projects cleanly.
 * - `unprojectable` — whole messages the rules dropped. The map has no "this node
 *   produces nothing" state: a `tool/result` always derives a message, and a
 *   missing entry means "use the durable one". Removing a node would require a
 *   surface **replacement**, which rewrites the durable log — explicitly out of
 *   scope for this plugin.
 *
 * `unaligned` is the third outcome: the surface and the history could not be
 * paired exactly (see `messageSeqs`), so no projection was written at all.
 *
 * Counting them separately lets the reactive path retry only when a projection
 * actually landed, instead of retrying a request that is byte-identical to the
 * one just rejected — and never write a repair onto the wrong sequence.
 */
export interface SurfaceRepair {
  /** Messages whose repaired content was written into the live projection. */
  readonly projected: number;
  /** Whole messages dropped by a rule, which the projection cannot express. */
  readonly unprojectable: number;
  /**
   * Repairs not written because the surface could not be aligned with the
   * message history. Refusing beats writing a repair onto the wrong sequence.
   */
  readonly unaligned: number;
}

/** The empty result, shared so a no-op pass allocates nothing. */
const NO_SURFACE_REPAIR: SurfaceRepair = Object.freeze({
  projected: 0,
  unprojectable: 0,
  unaligned: 0,
});

/**
 * The surface sequence behind each model-visible message, or `undefined` when it
 * cannot be established.
 *
 * `messages[i]` is **not** `nodes[i]`. The harness derives history by walking
 * the surface nodes and dropping the ones that project to nothing
 * (`Session.deriveMessages`), and a max-tokens step appends an empty
 * `assistant/message` event that projects to exactly nothing. Pairing by index
 * then writes a repair onto the *empty* node — making an invisible turn visible —
 * and leaves the defect in place, which is worse than not repairing at all.
 *
 * So the mapping comes from the harness's own projection when the surface exposes
 * it. The index pairing remains only as a fallback for a host whose surface has
 * exactly one node per message, where the two coincide.
 */
function messageSeqs(s: HealableSession, count: number): readonly number[] | undefined {
  const nodes = s.surface?.nodes;
  if (!Array.isArray(nodes)) return undefined;
  const manager = s.surfaceManager;
  const derive = manager?.deriveEventMessage;
  if (typeof derive === 'function' && typeof s.eventAt === 'function') {
    try {
      const seqs: number[] = [];
      for (const seq of nodes) {
        const message = derive.call(manager as object, s.eventAt(seq));
        if (message !== undefined && message !== null) seqs.push(seq);
      }
      return seqs.length === count ? seqs : undefined;
    } catch {
      // A surface that cannot be walked is one this pass must not write to.
      return undefined;
    }
  }
  return nodes.length === count ? nodes : undefined;
}

/**
 * Apply in-memory message projection repair to an active DSH Session.
 *
 * Cleans the model-visible message surface in RAM without modifying the durable
 * log on disk, so the GUI cache, event sequences, and session storage remain
 * 100% in sync and uncorrupted.
 *
 * **The healed list is not positionally aligned with the surface.** A dropped
 * message shortens the healed list while the surface keeps a node for every
 * original message, so zipping the two by index projects every later message onto
 * the wrong sequence. The alignment below is derived from `applied` instead: an
 * original index is either dropped (and therefore not projectable) or occupies
 * the next position in the healed list.
 *
 * @param session - the live session object from invocation.agent.session
 * @param options - the resolved rule configuration; omitted means the built-in
 *   defaults. The reactive hook and `/heal` both pass the operator's resolved
 *   configuration, so a disabled rule cannot fire on one path and not the other.
 * @returns what was projected and what could not be
 */
export function repairSessionSurface(session: unknown, options?: HealerOptions): SurfaceRepair {
  const s = (session ?? {}) as HealableSession;
  const projected = s.surfaceManager?._state?.projectedMessages;
  if (projected === undefined) return NO_SURFACE_REPAIR;

  const messages = sessionMessages(s);
  if (messages.length === 0) return NO_SURFACE_REPAIR;

  const healed = createHealer(DEFAULT_RULES, options).heal(messages);
  if (healed.messages === messages) return NO_SURFACE_REPAIR;

  // Whole-message drops are the only repairs that shorten the list. A content
  // drop carries a `blockIndex`; a message drop does not.
  const dropped = new Set<number>();
  for (const fix of healed.applied) {
    if (fix.action === 'drop' && fix.blockIndex === undefined) dropped.add(fix.messageIndex);
  }

  // The count of dropped messages must equal the shrinkage of the healed list. A
  // rule that reports a `blockIndex` on a whole-message drop would hide a drop
  // from `dropped` and silently desync the alignment; this check turns that into
  // a refusal instead of a mis-write.
  const shortfall = messages.length - healed.messages.length;
  const seqs = dropped.size === shortfall ? messageSeqs(s, messages.length) : undefined;
  if (seqs === undefined) {
    return { projected: 0, unprojectable: dropped.size, unaligned: healed.applied.length };
  }

  let projectedCount = 0;
  let healedIndex = 0;
  for (let i = 0; i < messages.length; i += 1) {
    if (dropped.has(i)) continue;
    const healedMessage = healed.messages[healedIndex];
    healedIndex += 1;
    if (healedMessage === undefined) continue;
    if (messages[i] === healedMessage) continue;
    const seq = seqs[i];
    if (seq === undefined) continue;
    projected.set(seq, healedMessage);
    projectedCount += 1;
  }

  if (projectedCount > 0 && typeof s.surfaceManager?._state?.contentGeneration === 'number') {
    s.surfaceManager._state.contentGeneration += 1;
  }
  return { projected: projectedCount, unprojectable: dropped.size, unaligned: 0 };
}

/** Join a Chinese and an English phrasing of one fact. */
const bi = (zh: string, en: string): string => `${zh} · ${en}`;

/** One indented bilingual phrase line. */
const fact = (zh: string, en: string): string => `  ${bi(zh, en)}\n`;

/**
 * One indented `label = value` line, for a value that is language-neutral.
 *
 * A mode name, a count or a rule id reads the same in both languages, so it
 * appears once and only the label is translated. Repeating it in both halves —
 * `生效规则 tool-call-name · rules tool-call-name` — is pure noise.
 */
const setting = (zh: string, en: string, value: string | number): string =>
  `  ${zh} ${en} = ${value}\n`;

/**
 * What `/heal auto on` would do in this mode, or nothing when it would do nothing.
 *
 * The old text promised "sanitise future requests before dispatch" in every
 * mode. That is only what a `heal` boot does: `fail-safe` repairs *after* a
 * rejection, and in `heal` mode there is nothing left to arm. Telling an
 * operator to run a command that changes nothing is the failure this plugin
 * exists to avoid, so the sentence follows the resolved arm mode.
 */
function armHint(mode: HealMode, controller: CommandController): string {
  if (mode !== 'off' && mode !== 'check') return '';
  const armed = controller.armMode?.() ?? 'fail-safe';
  return armed === 'heal'
    ? fact(
        '要让后续请求在发送前被清洗，运行 `/heal auto on`',
        'to sanitise future requests before dispatch, run `/heal auto on`',
      )
    : fact(
        '要让被拒绝的请求自动修复并重试，运行 `/heal auto on`',
        'to repair and retry a rejected request automatically, run `/heal auto on`',
      );
}

/** Whether this session exposes the store the in-memory repair writes. */
export function projectionAvailable(session: unknown): boolean | undefined {
  if (typeof session !== 'object' || session === null) return undefined;
  const s = session as HealableSession;
  const store = s.surfaceManager?._state?.projectedMessages;
  return store instanceof Map && Array.isArray(s.surface?.nodes);
}

/** `OK`, `MISSING`, or `—` for a capability that could not be inspected here. */
function capability(value: boolean | undefined): string {
  if (value === undefined) return '—';
  return value ? 'OK' : 'MISSING';
}

/**
 * Execute `/heal` given the raw input and the active controller.
 *
 * Every message is bilingual, one line per fact. That is a response to a
 * platform limit rather than a style choice: `CommandInvocation` carries no
 * locale, and the locale plugin keeps its `preference` in a settings namespace
 * that is unset unless the user picks a language explicitly — so a host command
 * handler cannot know which language to answer in. The first version restated
 * each sentence in full in both languages, which doubled the output and read as
 * noise; one line per fact carries the same information in half the space.
 */
export function executeHealCommand(
  invocation: CommandInvocationLike,
  controller: CommandController,
): CommandOutcome {
  const input = invocation.rawInput.trim().toLowerCase();

  if (input === 'auto on' || input === 'on') {
    // Loading with `mode: off` installs no patch at all, so switching the mode on
    // at runtime cannot arm anything: the wrapper was never created. Claiming
    // success here would be the same silent no-op the plugin exists to prevent.
    if (controller.diagnose?.(invocation.agent?.session)?.patched === false) {
      return {
        kind: 'error',
        text:
          `✗ ${bi('自动自愈无法开启', 'cannot enable auto recovery')}\n` +
          setting('接缝', 'seam', 'MISSING') +
          fact(
            '本次启动使用了 mode: off，未安装接缝补丁',
            'this host booted with mode: off, so no seam patch was installed',
          ) +
          fact(
            '以 mode: fail-safe 重启 DSH 后生效',
            'restart DSH with mode: fail-safe (or heal) to arm it',
          ),
      };
    }
    // Restore the mode the host was configured with. Hard-coding `fail-safe`
    // here downgraded a `mode: heal` boot the first time someone ran
    // `auto off` and then `auto on`.
    const armed = controller.armMode?.() ?? 'fail-safe';
    controller.setMode(armed);
    return {
      kind: 'success',
      text:
        `✓ ${bi('自动自愈已开启', 'Auto recovery ON')}\n` +
        setting('运行模式', 'mode', armed) +
        fact('遇到 400 拒绝时自动修复历史并重试', 'heals history and retries on a 400'),
    };
  }

  if (input === 'auto off' || input === 'off') {
    controller.setMode('off');
    return {
      kind: 'success',
      text:
        `✓ ${bi('自动自愈已关闭', 'Auto fail-safe OFF')}\n` +
        fact('仅手动修复', 'manual repair only — run `/heal`'),
    };
  }

  if (input === 'status') {
    const mode = controller.getMode();
    const rules = controller.activeRules?.() ?? [];
    const autoEn = mode === 'off' ? 'OFF' : 'ON';
    return {
      kind: 'success',
      text:
        `⚙ ${bi('Heal 状态', 'Heal status')}\n` +
        setting('运行模式', 'mode', mode) +
        setting('自动自愈', 'auto fail-safe', autoEn) +
        setting('生效规则', 'rules', rules.join(', ') || '—') +
        '\n' +
        fact('运行 `/heal help` 查看全部指令', 'run `/heal help` for commands'),
    };
  }

  if (input === 'doctor') {
    const session = invocation.agent?.session;
    const diagnostics = controller.diagnose?.(session);
    if (diagnostics === undefined) {
      return {
        kind: 'error',
        text:
          `⚠ ${bi('本宿主未提供诊断接口', 'this host exposes no diagnostics interface')}\n` +
          fact(
            '插件仍可工作，但无法从指令内验证接线',
            'the plugin may still work; wiring is unverified',
          ) +
          fact('运行 `/heal status` 查看模式与规则', 'run `/heal status` for mode and rules'),
      };
    }
    const projection =
      diagnostics.projection === undefined
        ? capability(undefined)
        : capability(diagnostics.projection);
    // Every layer that can be reported must be live. `undefined` means the host
    // could not report it, which is not a failure; `false` is.
    const healthy =
      diagnostics.patched &&
      diagnostics.reactiveHook &&
      diagnostics.projection !== false &&
      diagnostics.assembler !== false &&
      diagnostics.projectionHook !== false;
    return {
      kind: healthy ? 'success' : 'error',
      text:
        `🩺 ${bi('Heal 诊断', 'Heal doctor')}\n` +
        setting('运行模式', 'mode', diagnostics.mode) +
        setting('生效规则', 'rules', diagnostics.rules.join(', ') || '—') +
        setting('接缝', 'seam', capability(diagnostics.patched)) +
        setting('组装器', 'assembler', capability(diagnostics.assembler)) +
        setting('反应钩子', 'reactive hook', capability(diagnostics.reactiveHook)) +
        setting('投影钩子', 'projection hook', capability(diagnostics.projectionHook)) +
        setting('会话投影', 'session projection', projection) +
        setting(
          '评审重试',
          'reviewer retry',
          diagnostics.reviewerRetry === undefined ? '—' : diagnostics.reviewerRetry ? 'ON' : 'OFF',
        ) +
        '\n' +
        (healthy
          ? fact('全部接线就绪', 'all wiring live')
          : fact(
              '接线不完整：自动自愈可能不生效',
              'wiring is incomplete: automatic recovery may not work',
            ) +
            fact(
              '以 mode: fail-safe 重启 DSH，或检查宿主是否提供事件总线',
              'restart DSH with mode: fail-safe, and check the host exposes an event bus',
            )),
    };
  }

  if (input === 'help') {
    return {
      kind: 'success',
      text:
        `📖 ${bi('Heal 指令', 'Heal commands')}\n` +
        `  \`/heal\`           ${bi('检查并修复会话日志', 'audit and repair the session log')}\n` +
        `  \`/heal auto on\`   ${bi('开启自动自愈', 'enable automatic recovery')}\n` +
        `  \`/heal auto off\`  ${bi('关闭自动自愈', 'disable automatic recovery')}\n` +
        `  \`/heal status\`    ${bi('查看当前配置', 'show current configuration')}\n` +
        `  \`/heal doctor\`    ${bi('检查插件接线是否生效', 'verify the plugin wiring is live')}\n`,
    };
  }

  // Default: audit, and repair in place when a live session is available.
  const mode = controller.getMode();
  const session = invocation.agent?.session;
  const audit = auditSessionHistory(session);
  const autoEn = mode === 'off' ? 'OFF' : 'ON';

  if (
    audit.emptyNames === 0 &&
    audit.unansweredCalls === 0 &&
    audit.interleavedMessages === 0 &&
    audit.orphanedResults === 0
  ) {
    return {
      kind: 'success',
      text:
        `✓ ${bi('会话历史健康', 'Session history healthy')}\n` +
        setting('已扫描', 'scanned', audit.totalMessages) +
        setting('空工具名', 'empty tool names', 0) +
        setting('未应答调用', 'unanswered tool calls', 0) +
        setting('乱序消息', 'interleaved messages', 0) +
        setting('孤立结果', 'orphaned results', 0) +
        setting('自动自愈', 'auto fail-safe', autoEn),
    };
  }

  // Repair the live surface now, so the next request is clean without paying a
  // rejected round-trip first.
  //
  // This deliberately does **not** change the operating mode. It used to arm
  // `heal` here so the next request would be sanitised before dispatch, which
  // made a read-shaped audit silently rewrite the global strategy — and undid
  // `/heal auto off` the moment someone ran `/heal` to see what was wrong. The
  // projection alone is enough to clean the next request; arming proactive
  // repair stays explicit, in `/heal auto on`.
  const healOptions = controller.healOptions?.();
  let repair: SurfaceRepair;
  try {
    repair = repairSessionSurface(session, healOptions);
  } catch (error) {
    // A healer defect must not turn `/heal` into a thrown command: the operator
    // asked for a report, and a report is what they should get.
    return {
      kind: 'error',
      text:
        `✗ ${bi('修复失败', 'repair failed')}\n` +
        fact(
          `投影修复抛出异常：${error instanceof Error ? error.message : String(error)}`,
          `the projection pass threw: ${error instanceof Error ? error.message : String(error)}`,
        ),
    };
  }
  // Proactive mode is only honest when the seam wrapper exists. A `mode: off`
  // boot installs none, so a future `auto on` would advertise a repair path that
  // no request will ever take.
  const patched = controller.diagnose?.(session)?.patched ?? true;
  const disabled = disabledRulesFor(audit, healOptions);

  const repairFacts: string[] = [];
  if (repair.projected > 0) {
    repairFacts.push(
      fact(
        `内存投影已更新（${repair.projected} 条）`,
        `in-memory projection updated (${repair.projected})`,
      ),
    );
  } else if (disabled.length === 0) {
    repairFacts.push(fact('无需写入投影的修复', 'no projection write was needed'));
  }
  if (disabled.length > 0) {
    repairFacts.push(
      fact(
        `以下规则已停用，相关坏块保持原样：${disabled.join(', ')}`,
        `these rules are disabled, so their defects were left as they are: ${disabled.join(', ')}`,
      ),
    );
  }
  if (repair.unprojectable > 0) {
    repairFacts.push(
      fact(
        `${repair.unprojectable} 条整消息无法写入投影（需重写历史）`,
        `${repair.unprojectable} whole message(s) cannot be projected (needs a history rewrite)`,
      ),
    );
  }
  if (repair.unaligned > 0) {
    repairFacts.push(
      fact(
        `${repair.unaligned} 处修复无法对齐到日志序列，已放弃写入`,
        `${repair.unaligned} repair(s) could not be aligned to the log and were not written`,
      ),
    );
  }
  if (!patched) {
    repairFacts.push(
      fact(
        '本次启动为 mode: off，未安装接缝补丁',
        'this host booted with mode: off, so no seam patch was installed',
      ),
    );
  }

  return {
    kind: 'success',
    text:
      `🔧 ${bi('会话日志已修复', 'Session log repaired')}\n\n` +
      `${bi('诊断', 'diagnosis')}\n` +
      setting('已扫描', 'scanned', audit.totalMessages) +
      setting('空工具名', 'empty tool names', `${audit.emptyNames} (name: "")`) +
      setting('未应答调用', 'unanswered tool calls', audit.unansweredCalls) +
      setting('乱序消息', 'interleaved messages', audit.interleavedMessages) +
      setting('孤立结果', 'orphaned results', audit.orphanedResults) +
      fact('严格模型会以 400 拒绝此类历史', 'strict providers reject this history with 400') +
      `\n${bi('修复', 'repair')}\n` +
      repairFacts.join('') +
      fact('磁盘日志未改动，界面缓存保持同步', 'durable log untouched, UI cache in sync') +
      `\n${bi('下一步', 'next')}\n` +
      fact('点击「继续执行目标」或直接发送消息', 'click Continue, or just send a message') +
      armHint(mode, controller),
  };
}

/** Register the `/heal` command with the DSH commands service. */
export function registerHealCommand(
  commands: CommandsRegistryLike,
  controller: CommandController,
): void | (() => void) {
  return commands.register({
    name: 'heal',
    description: '修复损坏的会话日志，或管理自动故障自愈 (Fix broken session log / fail-safe)',
    input: { hint: '[doctor | status | auto on | auto off]' },
    handler: (invocation) => executeHealCommand(invocation, controller),
  });
}
