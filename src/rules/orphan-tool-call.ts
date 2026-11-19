/**
 * `orphan-tool-call` — drop a tool call that no tool result answers.
 *
 * This is the mirror of `orphan-tool-result`, and the sibling of
 * `tool-call-order`: the same provider error text that the reported incident
 * produced is also what a strict provider emits when an assistant `tool_use` is
 * genuinely not answered by a `tool_result` in the *next* message. The reported
 * incident was not this shape (its results were paired; the turn interleaved text
 * between two calls — see `tool-call-order`), and the harness's recovery closes
 * pending calls before a step ends, so no such history exists in the corpus. The
 * rule stays enabled defensively: the error text is identical, and a rule cannot
 * answer a call, so if one ever appears the only expressible repair is to drop it.
 * Anthropic-compatible APIs say it like this:
 *
 *   messages.615.2: `tool_use` ids were found without `tool_result` blocks
 *   immediately after: call_c0ab… Each `tool_use` block must have a
 *   corresponding `tool_result` block in the next message.
 *
 * A history gets into that state when a call was recorded but its result never
 * was: an interrupted turn written by a build without tail closers, a surface
 * replacement that shadowed the result but not the call, or a plugin-owned
 * projection that dropped one side of the pair. Whatever produced it, every
 * later request is rejected until the call is answered — and the healer cannot
 * answer it, because a rule may only drop or replace, never insert a message.
 * Dropping the call is therefore the only repair that can be expressed, and it
 * is also the smallest one: the assistant turn keeps its text and reasoning, and
 * the adapter's own empty-message rule covers a turn that is left with nothing.
 *
 * ## The immediate window, and why it is not "anywhere later"
 *
 * The provider's requirement is positional: the result must be in the message
 * that follows. A result parked after an intervening turn does not satisfy it —
 * and repairs cannot move blocks between messages, so a call whose result sits
 * out of order is repaired by removing the call (its stranded result is then the
 * `orphan-tool-result` rule's problem, not this one).
 *
 * The window is therefore the run of `role:"tool"` messages immediately after
 * the assistant turn. That is exactly the shape the agent loop produces: it
 * appends one result per call, in model order, before the next step begins.
 *
 * ## The tail guard: a call still in flight is not a defect
 *
 * The one place this rule could destroy good data is the live session. While a
 * tool is executing, the transcript legitimately ends with an unanswered call,
 * and `/heal` can be run at any moment. A pending call is always at the
 * transcript boundary — the loop appends its result only when it completes — so
 * the rule declines to judge a call run that reaches the end of the list. A
 * genuine orphan is one the conversation has already moved past: at least one
 * non-tool message follows the run. This is also why the reactive path is safe:
 * the agent loop builds a request only after the previous step's results are
 * committed, so a failed request can never end inside a tool run.
 *
 * ## A missing id is not this rule's defect
 *
 * A call whose `id` is not a non-empty string cannot be correlated at all. That
 * is a malformed call (covered by the audit's `malformedCalls`), not an orphan,
 * and guessing would drop a call that a different adapter might still pair. This
 * rule reports nothing for it.
 *
 * @module dsh-healer/rules/orphan-tool-call
 */

import { isRecord, readString } from '../narrow.ts';
import type {
  DetectContext,
  Finding,
  MessageDetectContext,
  RepairDecision,
  Rule,
} from '../types.ts';

export const id = 'orphan-tool-call';

/** Only the model's own calls are sent as calls. */
export const roles = ['assistant'] as const;

/** Block tags that denote a model-requested tool invocation. */
const TOOL_CALL_TAGS = ['tool-call', 'tool_use'] as const;

/** The payload `detect` carries so `repair` can rebuild the message. */
interface OrphanDetail {
  /** The message `detect` judged (post content phase). Read-only. */
  readonly message: { readonly content: readonly unknown[]; readonly [key: string]: unknown };
  /** Coordinates of every orphan call block, ascending. */
  readonly blockIndexes: readonly number[];
  /** Ids of every orphan call, in block order. */
  readonly callIds: readonly string[];
}

/** True when `block` is a tool-call-shaped block (either accepted tag). */
function isToolCall(block: unknown): boolean {
  const tag = readString(block, 'type');
  return tag === TOOL_CALL_TAGS[0] || tag === TOOL_CALL_TAGS[1];
}

/** True when `message` is a tool result carrying a usable call id. */
function toolResultId(message: unknown): string | undefined {
  if (!isRecord(message)) return undefined;
  if (message['role'] !== 'tool') return undefined;
  const callId = message['toolCallId'];
  return typeof callId === 'string' && callId.length > 0 ? callId : undefined;
}

/**
 * Report one assistant message when it carries a call the next message never
 * answers.
 *
 * The engine hands the message itself, and the context supplies the whole
 * surviving list plus this message's position in it. Reading the list directly
 * is what keeps a clean pass allocation-free: no Set of answered ids is built,
 * and the scan only runs for a message that actually carries a call.
 *
 * A `listIndex` is used instead of `index` because the context's list is the
 * *surviving* list: once an earlier message rule has dropped something, the
 * message's original index is no longer a position in it. Falling back to `index`
 * is correct only when nothing was dropped, which is the shipped rule set's
 * order, but the guard keeps the rule honest under any composition.
 */
export function detect(message: unknown, ctx?: DetectContext): Finding | undefined {
  if (message === undefined || message === null) return undefined;
  if (!isRecord(message)) return undefined;
  const content = message['content'];
  if (!Array.isArray(content)) return undefined;

  // Cheap rejection first: most assistant messages in a long history carry no
  // tool call, and the list scan below is only worth it for the ones that do.
  let hasCall = false;
  for (let index = 0; index < content.length; index += 1) {
    if (isToolCall(content[index])) {
      hasCall = true;
      break;
    }
  }
  if (!hasCall) return undefined;

  const context = ctx as MessageDetectContext | undefined;
  const messages = context?.messages;
  if (!Array.isArray(messages)) return undefined;
  const position = typeof context?.listIndex === 'number' ? context.listIndex : context?.index;
  if (typeof position !== 'number' || position < 0 || position >= messages.length) return undefined;

  // The immediate result window: the run of tool messages that follows.
  let windowEnd = position + 1;
  while (windowEnd < messages.length && isRecord(messages[windowEnd])) {
    const next = messages[windowEnd] as { readonly role?: unknown };
    if (next.role !== 'tool') break;
    windowEnd += 1;
  }

  // Tail guard: the conversation has not moved past this call run, so an
  // unanswered call here may still be in flight. Never repair the boundary.
  if (windowEnd >= messages.length) return undefined;

  const blockIndexes: number[] = [];
  const callIds: string[] = [];
  for (let blockIndex = 0; blockIndex < content.length; blockIndex += 1) {
    const block = content[blockIndex];
    if (!isToolCall(block)) continue;
    const callId = readString(block, 'id');
    // A missing/empty id cannot be correlated (see the module comment); another
    // reader owns that defect, and this rule must not guess.
    if (callId === undefined || callId.length === 0) continue;
    let answered = false;
    for (let resultIndex = position + 1; resultIndex < windowEnd; resultIndex += 1) {
      if (toolResultId(messages[resultIndex]) === callId) {
        answered = true;
        break;
      }
    }
    if (answered) continue;
    blockIndexes.push(blockIndex);
    callIds.push(callId);
  }

  if (blockIndexes.length === 0) return undefined;

  const first = callIds[0]!;
  const reason =
    callIds.length === 1
      ? `tool call "${first}" has no tool result in the next message`
      : `${callIds.length} tool calls have no tool result in the next message (${callIds.join(', ')})`;
  return {
    ruleId: id,
    reason,
    messageIndex: typeof context?.index === 'number' ? context.index : position,
    blockIndex: blockIndexes[0]!,
    detail: {
      message: message as OrphanDetail['message'],
      blockIndexes,
      callIds,
    } satisfies OrphanDetail,
  };
}

/**
 * Replace the message with its content minus the orphan call blocks.
 *
 * A content repair is the only kind the reactive path can project
 * (`projectedMessages` replaces a node's message), so a repaired history is
 * retryable without rewriting the durable log. A turn left with no blocks is
 * left as `content: []`: every adapter this harness ships skips an assistant
 * message that serialises to nothing (`dsh-llm-deepseek` skips empty
 * user/assistant turns, pi-ai's Anthropic conversion skips an assistant whose
 * block list is empty, and its OpenAI conversion skips one with no content and
 * no tool_calls).
 */
export function repair(finding: Finding): RepairDecision {
  const detail = finding.detail;
  if (!isRecord(detail) || !isRecord(detail['message'])) return { action: 'keep' };
  const judged = detail['message'];
  const content = judged['content'];
  if (!Array.isArray(content)) return { action: 'keep' };
  const indexes = detail['blockIndexes'];
  if (!Array.isArray(indexes) || indexes.length === 0) return { action: 'keep' };

  // Only remove blocks that still look like the call the finding named. A
  // mismatched or stale payload must not turn into data loss: `keep` reports the
  // finding without applying anything, which the engine tolerates.
  const ids = new Set<string>();
  const rawIds = detail['callIds'];
  if (Array.isArray(rawIds))
    for (const callId of rawIds) if (typeof callId === 'string') ids.add(callId);
  if (ids.size === 0) return { action: 'keep' };

  const drop = new Set<number>();
  for (const index of indexes) {
    if (typeof index !== 'number' || !Number.isInteger(index)) continue;
    const block = content[index];
    if (!isToolCall(block)) continue;
    const callId = readString(block, 'id');
    if (callId === undefined || !ids.has(callId)) continue;
    drop.add(index);
  }
  if (drop.size === 0) return { action: 'keep' };

  const next: unknown[] = [];
  for (let index = 0; index < content.length; index += 1) {
    if (!drop.has(index)) next.push(content[index]);
  }
  // Nothing removed means the finding and the message disagree — keep rather than
  // emit a replacement that changes nothing (a `replace` here would also cost the
  // engine an allocation for no repair).
  if (next.length === content.length) return { action: 'keep' };

  return { action: 'replace', value: { ...judged, content: next } };
}

export const rule: Rule = {
  id,
  kind: 'message',
  enabledByDefault: true,
  description:
    'Drop a tool call that no tool result in the next message answers, once the conversation has moved past it.',
  roles,
  detect: (message, ctx) => detect(message, ctx),
  // The detail carries the judged message, so the rebuild needs nothing from the
  // context — and never re-reads a list that a later phase may have changed.
  repair: (finding) => repair(finding),
};
