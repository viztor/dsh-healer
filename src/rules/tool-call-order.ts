/**
 * `tool-call-order` — move an assistant message's tool calls into one contiguous
 * run at the end of its content.
 *
 * This is the rule for the reported 400 that opened this work:
 *
 *   messages.615.2: `tool_use` ids were found without `tool_result` blocks
 *   immediately after: call_c0ab… Each `tool_use` block must have a
 *   corresponding `tool_result` block in the next message.
 *
 * The wording points at the *next message*, but in the real history the next
 * message did carry both tool results. Reconstructing the wire body from the
 * session that produced the failure showed the actual shape (0-based derived
 * message, 1-based block in the provider's index):
 *
 *   [thinking, tool_use(c0ab…), text("\n</think>\n\n"), tool_use(a2ec…)]
 *
 * and the following message paired both ids. DeepSeek's Anthropic-compatible
 * validator reports an interleaved assistant turn as "the earlier tool_use has no
 * tool_result immediately after", because it walks blocks in order and expects
 * the next block after a use to be its result — not text, and not a later use of
 * the same turn. A call that is adjacent to its siblings and last in the message
 * is the shape every provider's replay path actually produces and accepts:
 * `[thinking?, text?, tool_use…]`.
 *
 * ## The repair is a reorder, not a deletion
 *
 * Moving the use blocks to the end preserves every block and every relative
 * order among the remaining blocks: `[reasoning, call, text, call]` becomes
 * `[reasoning, text, call, call]`. The interleaved text is model output the
 * assistant did emit, so deleting it would lose content the model saw itself
 * write; reordering is the smallest change that makes the turn relayable. The
 * message is replaced with `{ ...message, content }`, so it is a **content**
 * repair and projects through the reactive path exactly like `orphan-tool-call`.
 *
 * ## Why the tail needs no guard
 *
 * Unlike an unanswered call, interleaved content is a property of a *settled*
 * message — the assembler only persists an assistant message once the stream
 * finished, and an in-flight attempt is not part of derived history. There is no
 * live shape in which a correct message momentarily looks interleaved, so the
 * rule can judge every assistant message it is shown.
 *
 * ## Replay metadata
 *
 * Reordering invalidates the index alignment of `source.replayState.blocks`. Both
 * shipped adapters degrade that message to provider-neutral history instead of
 * failing the request (`dsh-llm-deepseek`'s `validateReplay` rejects a block-type
 * mismatch at the same index, pi-ai's `replayedAssistant` throws
 * `INVALID_REPLAY_STATE` and `toPiAssistant` falls back to `foreignAssistant`), so
 * the cost is native signatures for that one message, not a rejected request. The
 * incident's message was cross-provider (`qoder-cn` → the DeepSeek route) and was
 * already degraded; for a same-model message the alternative to losing signatures
 * is continuing to send a shape the provider rejects.
 *
 * @module dsh-healer/rules/tool-call-order
 */

import { isRecord, readString } from '../narrow.ts';
import type {
  DetectContext,
  Finding,
  MessageDetectContext,
  RepairDecision,
  Rule,
} from '../types.ts';

export const id = 'tool-call-order';

/** Only the model's own assistant turn can interleave calls. */
export const roles = ['assistant'] as const;

/** Block tags that denote a model-requested tool invocation. */
const TOOL_CALL_TAGS = ['tool-call', 'tool_use'] as const;

/** The payload `detect` carries so `repair` can rebuild the message. */
interface OrderDetail {
  /** The message `detect` judged (post content phase). Read-only. */
  readonly message: { readonly content: readonly unknown[]; readonly [key: string]: unknown };
  /** Reordered content: every non-call block in order, then every call block in order. */
  readonly content: readonly unknown[];
  /** How many call blocks the reorder moved. */
  readonly callCount: number;
}

/** True when `block` is a tool-call-shaped block (either accepted tag). */
function isToolCall(block: unknown): boolean {
  const tag = readString(block, 'type');
  return tag === TOOL_CALL_TAGS[0] || tag === TOOL_CALL_TAGS[1];
}

/**
 * Report one assistant message whose tool calls are not a contiguous final run.
 *
 * The engine hands the message itself; no list context is needed, so the rule is
 * cheap: one scan for the shape, and the reordered content is built only when a
 * finding is actually returned.
 */
export function detect(message: unknown, ctx?: DetectContext): Finding | undefined {
  if (message === undefined || message === null) return undefined;
  if (!isRecord(message)) return undefined;
  const content = message['content'];
  if (!Array.isArray(content)) return undefined;

  let calls = 0;
  let firstCall = -1;
  let interleavedAt = -1;
  for (let index = 0; index < content.length; index += 1) {
    if (isToolCall(content[index])) {
      calls += 1;
      if (firstCall < 0) firstCall = index;
      continue;
    }
    // A non-call block after a call is the defect. The last such block is not
    // special: any content between calls (or after the final call) breaks the
    // contiguous-run shape.
    if (firstCall >= 0 && interleavedAt < 0) interleavedAt = index;
  }
  if (calls === 0 || interleavedAt < 0) return undefined;

  const survivors: unknown[] = [];
  const callBlocks: unknown[] = [];
  for (const block of content) {
    if (isToolCall(block)) callBlocks.push(block);
    else survivors.push(block);
  }

  const context = ctx as MessageDetectContext | undefined;
  return {
    ruleId: id,
    reason:
      `tool calls are not a contiguous final run: content block ${interleavedAt} follows a call; ` +
      'a provider walks the turn and expects each call to lead directly to its result',
    messageIndex: typeof context?.index === 'number' ? context.index : -1,
    blockIndex: interleavedAt,
    detail: {
      message: message as OrderDetail['message'],
      content: [...survivors, ...callBlocks],
      callCount: calls,
    } satisfies OrderDetail,
  };
}

/**
 * Replace the message with its content reordered: non-call blocks first (stable),
 * then the call blocks (stable).
 *
 * A content repair, so the reactive path can project it and retry. If the payload
 * is missing or inconsistent the rule keeps rather than guessing — a reorder it
 * cannot prove is a rewrite it must not perform.
 */
export function repair(finding: Finding): RepairDecision {
  const detail = finding.detail;
  if (!isRecord(detail) || !isRecord(detail['message'])) return { action: 'keep' };
  const judged = detail['message'];
  const original = judged['content'];
  const reordered = detail['content'];
  if (!Array.isArray(original) || !Array.isArray(reordered)) return { action: 'keep' };
  if (reordered.length !== original.length) return { action: 'keep' };
  if (reordered.length === 0) return { action: 'keep' };
  return { action: 'replace', value: { ...judged, content: [...reordered] } };
}

export const rule: Rule = {
  id,
  kind: 'message',
  enabledByDefault: true,
  description:
    'Reorder an assistant message so its tool calls form one contiguous run at the end, after its text and reasoning.',
  roles,
  detect: (message, ctx) => detect(message, ctx),
  repair: (finding) => repair(finding),
};
