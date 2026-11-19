/**
 * The shipped rule set, as an ordinary array.
 *
 * Order within this array is the order the engine consults rules; phase ordering
 * (content before message) is structural and belongs to the engine, not here.
 * Adding a rule is a one-line change in this list — no engine or patch file is
 * touched, which is the property that keeps the set extensible.
 *
 * Defaults are evidence-driven:
 *
 *   tool-call-name           on   the defect behind every observed empty-name 400
 *   tool-call-arguments      off  the adapter already tolerates bad arguments
 *   tool-call-order          on   the shape behind the reported interleaved-tool_use 400
 *   orphan-tool-call         on   a provider-fatal unanswered tool_use (same error text)
 *   orphan-tool-result       on   the cascade terminator for tool-call-name
 *   empty-assistant-message  off  content: [] is provider-dependent
 *
 * The message rules are ordered so repairs compose in one pass: `tool-call-order`
 * normalises the turn shape first (a reorder, which preserves every block), then
 * `orphan-tool-call` removes a call the next message never answers, then
 * `orphan-tool-result` sees the surviving calls and removes a stranded result.
 * Because no rule drops a message before `orphan-tool-call`, its neighbour scan
 * also sees original positions; under a custom order the engine's `listIndex`
 * keeps that scan correct.
 *
 * @module dsh-healer/rules
 */

import type { Rule } from '../types.ts';
import { rule as toolCallName } from './tool-call-name.ts';
import { rule as toolCallArguments } from './tool-call-arguments.ts';
import { rule as toolCallOrder } from './tool-call-order.ts';
import { rule as orphanToolCall } from './orphan-tool-call.ts';
import { rule as orphanToolResult } from './orphan-tool-result.ts';
import { rule as emptyAssistantMessage } from './empty-assistant-message.ts';

export {
  toolCallName,
  toolCallArguments,
  toolCallOrder,
  orphanToolCall,
  orphanToolResult,
  emptyAssistantMessage,
};

/** Every rule this package ships, enabled or not. */
export const DEFAULT_RULES: readonly Rule[] = [
  toolCallName,
  toolCallArguments,
  toolCallOrder,
  orphanToolCall,
  orphanToolResult,
  emptyAssistantMessage,
];
