import { createRequire } from "node:module";
import { delimiter } from "node:path";
// \0rolldown/runtime.js
var __defProp = Object.defineProperty;
var __exportAll = (all, flags) => {
	let target = Object.setPrototypeOf({}, null);
	for (var name in all) __defProp(target, name, {
		get: all[name],
		enumerable: true
	});
	if (!(flags & 1)) __defProp(target, Symbol.toStringTag, { value: "Module" });
	return flags & 2 ? target : Object.preventExtensions(target);
};
// src/narrow.ts
/**
* Shape-narrowing helpers shared by rules and the engine.
*
* These live here, and not in `engine.ts`, so a rule can be genuinely
* standalone: a rule's test must be able to import its rule without pulling in
* the engine. This module depends on nothing.
*
* Everything here is defensive by contract. A rule must survive a harness
* vocabulary it was not written against, so these never throw and never assume a
* shape.
*
* @module dsh-healer/narrow
*/
/** True when a value is a plain (non-array, non-null) object. */
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
/** Read a string field off an unknown value, or `undefined`. */
function readString(source, key) {
	if (!isRecord(source)) return void 0;
	const value = source[key];
	return typeof value === "string" ? value : void 0;
}
/** True when a value carries the given `type` tag. */
function hasType(block, type) {
	return readString(block, "type") === type;
}
/**
* True when a value behaves like a `Set` for membership testing.
*
* Used where a rule receives a collection it did not build: calling `.has` on a
* non-Set would throw and take down the request, which is strictly worse than
* declining to answer.
*/
function isMembershipSet(value) {
	if (value === null || value === void 0) return false;
	if (typeof value !== "object" && typeof value !== "function") return false;
	return typeof value.has === "function";
}
// src/config.ts
/**
* The plugin's settings schema.
*
* Every rule is individually toggleable, and the toggle set is validated: a
* configuration that names a rule which does not exist is a startup error, not a
* silent no-op. That matters because the failure mode of a typo here is a
* protection the operator believes is on but which is not.
*
* The schema is plain data plus a small validator, so the plugin carries no
* runtime dependency on a schema library and the rules stay testable alone.
*
* @module dsh-healer/config
*/
/**
* Load `@deepseek-ai/schemastery`, or `null` when it is not installed.
*
* Schemastery is deliberately **not** a dependency: the formal Config schema is
* an enhancement, and a host without it still runs — just without a settings
* projection. Two roots are tried because the harness is loaded from a pnpm dlx
* store where schemastery is a sibling of `dsh`, not of this plugin, so a
* require rooted at this module finds nothing. The `NODE_PATH` entries the host
* exports are what actually reach it; measured, not assumed.
*/
function loadSchemastery() {
	const roots = [import.meta.url, ...(process.env.NODE_PATH ?? "").split(delimiter).filter(Boolean).map((entry) => `${entry}/dsh-healer.cjs`)];
	for (const root of roots) try {
		return createRequire(root)("@deepseek-ai/schemastery");
	} catch {}
	return null;
}
const z = loadSchemastery();
/**
* Formal Cordis Config schema.
*
* Exported so DSH config editor recognizes the plugin as configurable,
* and sets `status: "schema"` in `Config.listConfigs`. Every field carries
* `.volatile()` and `.description(...)` so DSH settings projects it.
*/
const Config = z ? z.object({
	mode: z.union([
		z.const("fail-safe"),
		z.const("heal"),
		z.const("check"),
		z.const("off")
	]).default("fail-safe").description("Operating mode: 'fail-safe' (non-intrusive auto-retry on 400 error), 'heal' (proactive sanitization), 'check' (audit only), or 'off' (disabled).").volatile(),
	onFindings: z.union([
		z.const("silent"),
		z.const("log"),
		z.const("throw")
	]).default("log").description("What a pass does with what it found: stay quiet, log it, or throw.").volatile(),
	strictRuleIds: z.boolean().default(true).description("Reject a configuration that names a rule id this build does not ship.").volatile(),
	dropEmptyToolNames: z.boolean().default(true).description("Drop tool calls with an empty name string produced by assembler defects. Alias for the tool-call-name rule.").volatile(),
	dropOrphanedResults: z.boolean().default(true).description("Drop orphaned tool results answering calls that were dropped. Alias for the orphan-tool-result rule.").volatile(),
	reviewerRetry: z.boolean().default(true).description("Retry a transiently failed auto-review reviewer call instead of failing the tool call. Covers the transport failures the host already retries for the agent loop.").volatile()
}) : void 0;
/** The defaults, which are also the documented behaviour. */
const DEFAULT_CONFIG = {
	mode: "fail-safe",
	rules: {},
	onFindings: "log",
	strictRuleIds: true,
	reviewerRetry: true
};
const MODES = [
	"off",
	"check",
	"heal",
	"fail-safe"
];
const ACTIONS = [
	"silent",
	"log",
	"throw"
];
function isHealMode(value) {
	return typeof value === "string" && MODES.includes(value);
}
function isFindingAction(value) {
	return typeof value === "string" && ACTIONS.includes(value);
}
/** Raised for a configuration the plugin refuses to run with. */
var ConfigError = class extends Error {
	code = "INVALID_CONFIG";
	constructor(message) {
		super(message);
		this.name = "ConfigError";
	}
};
function unwrapVolatile(value) {
	if (typeof value === "object" && value !== null && "get" in value && typeof value.get === "function") return value.get();
	return value;
}
/** Every top-level key this build accepts. */
const CONFIG_KEYS = [
	"mode",
	"onFindings",
	"strictRuleIds",
	"rules",
	"dropEmptyToolNames",
	"dropOrphanedResults",
	"reviewerRetry"
];
/**
* The published per-rule booleans, mapped to the rule each one controls.
*
* `0.1.0` shipped these two keys in the settings card, and they were read by
* nothing: toggling "Clean empty tool names" off left the `tool-call-name` rule
* running. They are a **legacy alias** now, folded into `rules` during
* resolution so the seam, the reactive hook, `/heal` and the settings card all
* consult one resolved rule set. An explicit `rules.<id>.enabled` wins, because
* it is the more specific control.
*
* The ids are literals rather than imports to keep this module free of the rule
* set; `test/config.test.ts` asserts each one names a rule that actually ships.
*/
const LEGACY_RULE_ALIASES = {
	dropEmptyToolNames: "tool-call-name",
	dropOrphanedResults: "orphan-tool-result"
};
/**
* Validate and normalise raw settings.
*
* Unknown top-level keys and malformed rule entries are rejected rather than
* ignored, so a mistake surfaces at startup with a precise message. The failure
* this prevents is the quietest one in the plugin: a typo such as
* `modee: 'check'` would otherwise leave the default mode in force while the
* operator believes they armed audit mode.
*/
function resolveConfig(raw) {
	if (raw === void 0 || raw === null) return DEFAULT_CONFIG;
	if (!isRecord(raw)) throw new ConfigError(`dsh-healer: config must be an object, got ${typeof raw}`);
	const unknownKeys = Object.keys(raw).filter((key) => !CONFIG_KEYS.includes(key));
	if (unknownKeys.length > 0) throw new ConfigError(`dsh-healer: unknown config key(s): ${unknownKeys.join(", ")}. Known keys: ${CONFIG_KEYS.join(", ")}`);
	const aliasedRules = {};
	for (const [key, ruleId] of Object.entries(LEGACY_RULE_ALIASES)) {
		const value = unwrapVolatile(raw[key]);
		if (value === void 0) continue;
		if (typeof value !== "boolean") throw new ConfigError(`dsh-healer: config.${key} must be a boolean`);
		aliasedRules[ruleId] = value;
	}
	const rawMode = unwrapVolatile(raw.mode);
	const mode = rawMode ?? DEFAULT_CONFIG.mode;
	if (!isHealMode(mode)) throw new ConfigError(`dsh-healer: config.mode must be one of ${MODES.join(", ")}; got ${JSON.stringify(rawMode)}`);
	const rawOnFindings = unwrapVolatile(raw.onFindings);
	const onFindings = rawOnFindings ?? DEFAULT_CONFIG.onFindings;
	if (!isFindingAction(onFindings)) throw new ConfigError(`dsh-healer: config.onFindings must be one of ${ACTIONS.join(", ")}; got ${JSON.stringify(rawOnFindings)}`);
	const strictRuleIds = unwrapVolatile(raw.strictRuleIds) ?? DEFAULT_CONFIG.strictRuleIds;
	if (typeof strictRuleIds !== "boolean") throw new ConfigError("dsh-healer: config.strictRuleIds must be a boolean");
	const reviewerRetry = unwrapVolatile(raw.reviewerRetry) ?? DEFAULT_CONFIG.reviewerRetry;
	if (typeof reviewerRetry !== "boolean") throw new ConfigError("dsh-healer: config.reviewerRetry must be a boolean");
	const rules = {};
	const rawRules = unwrapVolatile(raw.rules) ?? {};
	if (!isRecord(rawRules)) throw new ConfigError("dsh-healer: config.rules must be an object keyed by rule id");
	for (const [ruleId, rawValue] of Object.entries(rawRules)) {
		const value = unwrapVolatile(rawValue);
		if (!isRecord(value)) throw new ConfigError(`dsh-healer: config.rules["${ruleId}"] must be an object`);
		const enabled = unwrapVolatile(value.enabled);
		if (typeof enabled !== "boolean") throw new ConfigError(`dsh-healer: config.rules["${ruleId}"].enabled must be a boolean`);
		const known = Object.keys(value).filter((key) => key !== "enabled" && key !== "options");
		if (known.length > 0) throw new ConfigError(`dsh-healer: config.rules["${ruleId}"] has unknown key(s): ${known.join(", ")}`);
		rules[ruleId] = {
			enabled,
			...value.options === void 0 ? {} : { options: unwrapVolatile(value.options) }
		};
	}
	for (const [ruleId, enabled] of Object.entries(aliasedRules)) {
		if (enabled) continue;
		if (rules[ruleId] === void 0) rules[ruleId] = { enabled: false };
	}
	return {
		mode,
		rules,
		onFindings,
		strictRuleIds,
		reviewerRetry
	};
}
/** The engine options implied by a resolved config. */
function healerOptions(config) {
	return { rules: config.rules };
}
// src/engine.ts
/**
* The rule-agnostic healer engine.
*
* The engine owns everything that must hold no matter which rules are
* registered: phase ordering, role scoping, enablement, identity preservation,
* immutability, application, accounting, and diagnostics. A rule owns exactly
* one thing: judging what it is shown, and saying what to do about it.
*
* Two entry points share one detection implementation, so they cannot drift:
*
*   `check(messages)` detects and reports, and never repairs.
*   `heal(messages)` detects, repairs, and reports what it changed.
*
* ## Zero copy
*
* On a clean history a pass allocates **no message, no message list, and no
* per-message wrapper**. Three decisions get it there:
*
*   1. A content rule is handed the existing block, and a message rule the
*      existing message, as its target. The engine builds no view object — the
*      earlier design built one per message, which measured ~100 KB of garbage
*      on a 2 300-message history even when nothing changed.
*   2. The only per-call object is a **reused context** whose fields are
*      rewritten between calls. Rules read it; the contract says not to retain
*      it, and that is what buys the allocation away.
*   3. Content changes are recorded sparsely in a map that is not created unless
*      a rule actually changes something, and the projected list is built only
*      when that map exists.
*
* One thing is deliberately **not** free: `survivingToolCallIds`, a `Set` derived
* from the assistant messages. A message rule needs it to answer "does this tool
* result still have a matching call?" in one pass instead of a quadratic scan. It
* is a derived index rather than a copy, and it is named here rather than left
* for someone to rediscover.
*
* @module dsh-healer/engine
*/
function roleOf(message) {
	return message.role;
}
/** Whether a rule may be shown a message with this role. */
function roleAllowed(rule, role) {
	return rule.roles === void 0 || rule.roles.includes(role);
}
/**
* A shared empty list, returned instead of a fresh `[]`.
*
* `asFindings` is called once per rule per block. On a 2 342-message history that
* is thousands of calls, and a new empty array each time was measurable garbage.
* The result is never mutated, so one frozen instance is safe.
*/
const NO_FINDINGS = Object.freeze([]);
/** Normalise `detect`'s return into a list. */
function asFindings(result) {
	if (result === void 0) return NO_FINDINGS;
	return Array.isArray(result) ? result : [result];
}
/** Whether a rule is enabled under the resolved configuration. */
function isEnabled(rule, options) {
	const override = options?.rules?.[rule.id];
	return override === void 0 ? rule.enabledByDefault : override.enabled;
}
/**
* The ids of the rules a resolved configuration actually arms.
*
* Exported because three call sites used to spell this filter out by hand — the
* install log, `/heal`'s diagnostics, and the command controller's rule list —
* and a fourth resolved `DEFAULT_RULES` with no options at all. That fourth one
* was the bug: the reactive auto-repair path ignored `config.rules` while the
* outbound seam honoured it, so a rule the operator disabled still fired when a
* request was rejected. One helper makes that class of drift a compile-time
* impossibility rather than something a reviewer has to notice.
*/
function enabledRuleIds(rules, options) {
	return rules.filter((rule) => isEnabled(rule, options)).map((rule) => rule.id);
}
/** Configured rule ids that no registered rule provides. */
function unknownRuleIds(rules, options) {
	const known = new Set(rules.map((rule) => rule.id));
	return Object.keys(options?.rules ?? {}).filter((id) => !known.has(id));
}
/**
* Every tool-call id that survives, from assistant messages only.
*
* A `tool-call` parked in another role does not count: only the assistant's
* calls are sent as calls, so a result answering a non-assistant "call" is
* genuinely orphaned. Both block tags the content rules accept (`tool-call` and
* the forward-compatible `tool_use`) count, or a `tool_use`-tagged call would look
* missing and its result would be dropped as stranded.
*/
function collectToolCallIds(messages) {
	const ids = /* @__PURE__ */ new Set();
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		for (const block of message.content) {
			if (!hasType(block, "tool-call") && !hasType(block, "tool_use")) continue;
			const id = readString(block, "id");
			if (id !== void 0 && id.length > 0) ids.add(id);
		}
	}
	return ids;
}
/**
* The outcome when no rule decided anything about a block.
*
* Shared, and returned by identity. Building `{ dropped: false }` per block looks
* expensive and is not: re-injecting it measures ~56 bytes more, because V8
* eliminates an object that never escapes. An earlier comment here claimed
* ~270 KB; that figure came from a flawed measurement and does not reproduce.
* The constant stays because it is free and honest, not because it is load-bearing.
*/
const KEPT = Object.freeze({ dropped: false });
/**
* Fold one block's repair decisions into a single outcome, in rule order.
*
* The engine — not the rule — decides precedence, so rule ordering cannot
* produce a surprising result: a drop wins immediately over any replacement, and
* a replacement from an earlier rule can be superseded by a later one.
*/
function foldDecisions(decisions) {
	if (decisions.length === 0) return KEPT;
	let replacement;
	let hasReplacement = false;
	let source;
	for (const entry of decisions) {
		if (entry.decision.action === "drop") return { dropped: true };
		if (entry.decision.action === "replace") {
			replacement = entry.decision.value;
			hasReplacement = true;
			source = entry;
		}
	}
	return hasReplacement ? {
		dropped: false,
		replacement,
		source
	} : { dropped: false };
}
/**
* Run one full pass: content phase, then message phase.
*
* `repair` decides whether `repair()` is consulted. When it is `false` this is a
* pure detection pass: no message object and no message list is constructed.
*/
function runPass(rules, messages, options, repair) {
	const findings = [];
	const applied = [];
	const skipped = [];
	/**
	* Role skips, counted per rule per role.
	*
	* Counted rather than listed: on the real 2 342-message history, one entry per
	* message produced 2 498 diagnostics to say "these two rules never applied
	* here". Counting keeps the same information in six entries.
	*
	* This is a **reporting** fix, not an allocation fix. Re-injecting the
	* per-message form measures ~344 bytes more, because V8 eliminates the
	* short-lived entries; an earlier comment here claimed it saved ~40 KB, which
	* does not reproduce.
	*/
	const roleSkips = [];
	/**
	* Count one role skip.
	*
	* A linear scan over a handful of entries, deliberately: keying a `Map` by
	* `${ruleId}\u0000${role}` built a fresh string for **every message**, which
	* measured ~40 bytes per message — more than the bookkeeping it saved. With a
	* rule set this small, the scan is free and allocates nothing.
	*/
	const noteRoleSkip = (ruleId, role) => {
		for (let i = 0; i < roleSkips.length; i += 1) {
			const entry = roleSkips[i];
			if (entry.ruleId === ruleId && entry.role === role) {
				entry.count += 1;
				return;
			}
		}
		roleSkips.push({
			ruleId,
			role,
			count: 1
		});
	};
	const contentRules = [];
	const messageRules = [];
	for (let r = 0; r < rules.length; r += 1) {
		const rule = rules[r];
		if (!isEnabled(rule, options)) {
			skipped.push({
				ruleId: rule.id,
				reason: "disabled"
			});
			continue;
		}
		(rule.kind === "content" ? contentRules : messageRules).push(rule);
	}
	/**
	* Content changes, keyed by message index.
	*
	* `undefined` until a rule actually changes something, which is what makes a
	* clean history free: no map, no projected list, no copied message.
	*/
	let contentOverrides;
	/**
	* One reused context for the whole phase. `phase` never changes; the
	* coordinates are rewritten before each call. A content rule reads the block
	* it is handed and, at most, the phase.
	*/
	const contentCtx = {
		phase: "content",
		messageIndex: 0,
		blockIndex: 0
	};
	for (let index = 0; index < messages.length; index += 1) {
		const message = messages[index];
		const role = roleOf(message);
		let anyApplicable = false;
		for (let r = 0; r < contentRules.length; r += 1) {
			const rule = contentRules[r];
			if (roleAllowed(rule, role)) anyApplicable = true;
			else noteRoleSkip(rule.id, role);
		}
		if (!anyApplicable) continue;
		let next;
		const content = message.content;
		for (let blockIndex = 0; blockIndex < content.length; blockIndex += 1) {
			const block = content[blockIndex];
			contentCtx.messageIndex = index;
			contentCtx.blockIndex = blockIndex;
			let decisions;
			let dropped = false;
			for (let r = 0; r < contentRules.length; r += 1) {
				const rule = contentRules[r];
				if (!roleAllowed(rule, role)) continue;
				if (dropped) break;
				const reported = asFindings(rule.detect(block, contentCtx));
				for (let f = 0; f < reported.length; f += 1) {
					const raw = reported[f];
					const finding = {
						ruleId: rule.id,
						reason: raw.reason,
						messageIndex: index,
						blockIndex,
						...raw.detail === void 0 ? {} : { detail: raw.detail }
					};
					findings.push(finding);
					if (!repair) continue;
					const decision = rule.repair(finding, {
						phase: "content",
						messages
					});
					(decisions ??= []).push({
						ruleId: rule.id,
						reason: finding.reason,
						decision
					});
					if (decision.action === "drop") dropped = true;
				}
			}
			if (!repair) continue;
			if (decisions === void 0) {
				next?.push(block);
				continue;
			}
			const outcome = foldDecisions(decisions);
			if (outcome.dropped) {
				const winner = decisions.find((entry) => entry.decision.action === "drop");
				if (winner !== void 0) applied.push({
					ruleId: winner.ruleId,
					reason: winner.reason,
					messageIndex: index,
					blockIndex,
					action: "drop"
				});
				next ??= message.content.slice(0, blockIndex);
				continue;
			}
			if (outcome.source !== void 0) {
				next ??= message.content.slice(0, blockIndex);
				next.push(outcome.replacement);
				applied.push({
					ruleId: outcome.source.ruleId,
					reason: outcome.source.reason,
					messageIndex: index,
					blockIndex,
					action: "replace"
				});
				continue;
			}
			next?.push(block);
		}
		if (next !== void 0) (contentOverrides ??= /* @__PURE__ */ new Map()).set(index, next);
	}
	/**
	* The post-content-phase list.
	*
	* Returns the **input array** when the content phase changed nothing, which is
	* the common case and the reason a clean pass copies no list.
	*/
	const projectContent = () => {
		const overrides = contentOverrides;
		if (overrides === void 0) return messages;
		return messages.map((message, index) => {
			const content = overrides.get(index);
			return content === void 0 ? message : {
				...message,
				content
			};
		});
	};
	let droppedIndexes;
	let replacedMessages;
	/** The post-content-phase list, built once and only if a rule needs it. */
	let base;
	/**
	* The list behind the lazily-built surviving-id index, and the set itself.
	*
	* Two message rules read the surviving list for different reasons, but only
	* `orphan-tool-result` needs the id set. Building it per rule turned a derived
	* index into one allocation per message rule — measured, it pushed the clean
	* pass over a tool-call history past the zero-copy budget once a third message
	* rule shipped. The getter keeps that cost at exactly one set per pass.
	*/
	let idsFor;
	let ids;
	/**
	* One reused context per pass. `index`, `listIndex` and `messages` change
	* between calls; `survivingToolCallIds` is the lazy derived index above.
	*/
	const messageCtx = {
		phase: "message",
		index: 0,
		listIndex: 0,
		messages,
		get survivingToolCallIds() {
			return ids ??= collectToolCallIds(idsFor ?? []);
		}
	};
	for (let r = 0; r < messageRules.length; r += 1) {
		const rule = messageRules[r];
		const baseList = base ??= projectContent();
		const dropped = droppedIndexes;
		const replaced = replacedMessages;
		const list = replaced === void 0 ? baseList : baseList.map((message, index) => {
			if (!replaced.has(index)) return message;
			const replacement = replaced.get(index);
			return isRecord(replacement) ? replacement : message;
		});
		const surviving = dropped === void 0 ? list : list.filter((_, index) => !dropped.has(index));
		messageCtx.messages = surviving;
		idsFor = surviving;
		ids = void 0;
		let listIndex = 0;
		for (let position = 0; position < list.length; position += 1) {
			const message = list[position];
			if (droppedIndexes?.has(position) === true) continue;
			if (!roleAllowed(rule, message.role)) {
				noteRoleSkip(rule.id, message.role);
				listIndex += 1;
				continue;
			}
			messageCtx.index = position;
			messageCtx.listIndex = listIndex;
			listIndex += 1;
			const reported = asFindings(rule.detect(message, messageCtx));
			for (let f = 0; f < reported.length; f += 1) {
				const raw = reported[f];
				const finding = {
					ruleId: rule.id,
					reason: raw.reason,
					messageIndex: position,
					...raw.blockIndex === void 0 ? {} : { blockIndex: raw.blockIndex },
					...raw.detail === void 0 ? {} : { detail: raw.detail }
				};
				findings.push(finding);
				if (!repair) continue;
				const decision = rule.repair(finding, {
					phase: "message",
					messages: surviving
				});
				if (decision.action === "keep") continue;
				if (decision.action === "replace") {
					(replacedMessages ??= /* @__PURE__ */ new Map()).set(position, decision.value);
					applied.push({
						ruleId: rule.id,
						reason: finding.reason,
						messageIndex: position,
						...finding.blockIndex === void 0 ? {} : { blockIndex: finding.blockIndex },
						action: "replace"
					});
					continue;
				}
				(droppedIndexes ??= /* @__PURE__ */ new Set()).add(position);
				applied.push({
					ruleId: rule.id,
					reason: finding.reason,
					messageIndex: position,
					...finding.blockIndex === void 0 ? {} : { blockIndex: finding.blockIndex },
					action: "drop"
				});
			}
		}
	}
	for (let i = 0; i < roleSkips.length; i += 1) {
		const entry = roleSkips[i];
		skipped.push({
			ruleId: entry.ruleId,
			reason: "role",
			role: entry.role,
			count: entry.count
		});
	}
	if (!repair || applied.length === 0) return {
		findings,
		applied,
		skipped,
		messages: void 0
	};
	const projected = [];
	const finalList = base ?? projectContent();
	for (let index = 0; index < finalList.length; index += 1) {
		const message = finalList[index];
		if (droppedIndexes?.has(index) === true) continue;
		const replacement = replacedMessages?.get(index);
		if (replacedMessages?.has(index) === true) {
			projected.push(replacement);
			continue;
		}
		projected.push(message);
	}
	return {
		findings,
		applied,
		skipped,
		messages: projected
	};
}
/**
* Build a healer over a fixed rule set.
*
* The engine never inspects a rule beyond the {@link Rule} contract, so adding,
* removing or reordering rules requires no engine change.
*/
function createHealer(rules, options) {
	const frozenRules = [...rules];
	return {
		rules: frozenRules,
		check(messages) {
			if (!Array.isArray(messages)) return [];
			return runPass(frozenRules, messages, options, false).findings;
		},
		heal(messages) {
			if (!Array.isArray(messages)) return {
				messages,
				findings: [],
				applied: [],
				skipped: []
			};
			const result = runPass(frozenRules, messages, options, true);
			return {
				messages: result.messages ?? messages,
				findings: result.findings,
				applied: result.applied,
				skipped: result.skipped
			};
		}
	};
}
// src/rules/tool-call-name.ts
/** Block tags that denote a model-requested tool invocation. */
const TOOL_CALL_TAGS$2 = ["tool-call", "tool_use"];
const id$5 = "tool-call-name";
/**
* Tool calls are produced by the model, so only assistant messages are judged.
*
* The scope is deliberate, and the reason is stronger than "that is where they
* usually are". A `tool-call` block can sit in a `developer` message, but the
* pi-ai adapter rejects a developer message outright —
* `assertSupportedHistory` throws `UNSUPPORTED_CONTENT` before any block is
* projected — so a malformed name there cannot be the thing that breaks a
* request. Widening the scope would edit a message for no reason, which is the
* over-sanitization risk the design exists to avoid. Fuzzing found this
* boundary; `test/fuzz.test.ts` I1b pins it.
*/
const roles$5 = ["assistant"];
/**
* Report one block when it is a tool call with an unusable name.
*
* The engine hands the block itself, so there is nothing to unwrap — which is
* what keeps a clean pass allocation-free.
*/
function detect$5(block, _ctx) {
	if (block === void 0 || block === null) return void 0;
	const tag = readString(block, "type");
	if (tag === void 0 || tag !== TOOL_CALL_TAGS$2[0] && tag !== TOOL_CALL_TAGS$2[1]) return;
	const name = readString(block, "name");
	if (name === void 0) return {
		ruleId: id$5,
		reason: `${tag} has no string "name"`,
		messageIndex: -1,
		detail: {
			tag,
			name: null
		}
	};
	if (name.trim().length === 0) return {
		ruleId: id$5,
		reason: `${tag} has an empty "name"`,
		messageIndex: -1,
		detail: {
			tag,
			name
		}
	};
}
/** Removal is the only repair that cannot cause an unintended side effect. */
function repair$5() {
	return { action: "drop" };
}
const rule$5 = {
	id: id$5,
	kind: "content",
	enabledByDefault: true,
	description: "Drop a tool call whose name is missing, empty, or whitespace-only.",
	roles: roles$5,
	detect: (block) => detect$5(block),
	repair: () => repair$5()
};
// src/rules/tool-call-arguments.ts
const id$4 = "tool-call-arguments";
/** Tool calls are produced by the model, so only assistant messages are judged. */
const roles$4 = ["assistant"];
/** True when the string parses to a plain JSON object. */
function isJsonObject(raw) {
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return false;
	}
	return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
}
/** Report one block when it is a tool call with unusable arguments. */
function detect$4(block, _ctx) {
	if (block === void 0 || block === null) return void 0;
	if (!hasType(block, "tool-call") && !hasType(block, "tool_use")) return void 0;
	const raw = readString(block, "arguments");
	if (raw === void 0) return {
		ruleId: id$4,
		reason: "tool-call has no string \"arguments\"",
		messageIndex: -1,
		detail: { block }
	};
	if (!isJsonObject(raw)) return {
		ruleId: id$4,
		reason: "tool-call \"arguments\" is not a parseable JSON object",
		messageIndex: -1,
		detail: { block }
	};
}
/**
* Replace with `{}` — the value the pi-ai adapter already substitutes — so the
* repair reproduces existing semantics without removing the call or orphaning
* its result.
*/
function repair$4(finding) {
	const detail = finding.detail;
	if (typeof detail === "object" && detail !== null && "block" in detail) {
		const block = detail.block;
		if (typeof block === "object" && block !== null && !Array.isArray(block)) return {
			action: "replace",
			value: {
				...block,
				arguments: "{}"
			}
		};
	}
	return { action: "drop" };
}
const rule$4 = {
	id: id$4,
	kind: "content",
	enabledByDefault: false,
	description: "Normalise tool-call arguments that are not a parseable JSON object to {}. Disabled by default: the adapter already tolerates them.",
	roles: roles$4,
	detect: (block) => detect$4(block),
	repair: (finding) => repair$4(finding)
};
// src/rules/tool-call-order.ts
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
const id$3 = "tool-call-order";
/** Only the model's own assistant turn can interleave calls. */
const roles$3 = ["assistant"];
/** Block tags that denote a model-requested tool invocation. */
const TOOL_CALL_TAGS$1 = ["tool-call", "tool_use"];
/** True when `block` is a tool-call-shaped block (either accepted tag). */
function isToolCall$1(block) {
	const tag = readString(block, "type");
	return tag === TOOL_CALL_TAGS$1[0] || tag === TOOL_CALL_TAGS$1[1];
}
/**
* Report one assistant message whose tool calls are not a contiguous final run.
*
* The engine hands the message itself; no list context is needed, so the rule is
* cheap: one scan for the shape, and the reordered content is built only when a
* finding is actually returned.
*/
function detect$3(message, ctx) {
	if (message === void 0 || message === null) return void 0;
	if (!isRecord(message)) return void 0;
	const content = message["content"];
	if (!Array.isArray(content)) return void 0;
	let calls = 0;
	let firstCall = -1;
	let interleavedAt = -1;
	for (let index = 0; index < content.length; index += 1) {
		if (isToolCall$1(content[index])) {
			calls += 1;
			if (firstCall < 0) firstCall = index;
			continue;
		}
		if (firstCall >= 0 && interleavedAt < 0) interleavedAt = index;
	}
	if (calls === 0 || interleavedAt < 0) return void 0;
	const survivors = [];
	const callBlocks = [];
	for (const block of content) if (isToolCall$1(block)) callBlocks.push(block);
	else survivors.push(block);
	const context = ctx;
	return {
		ruleId: id$3,
		reason: `tool calls are not a contiguous final run: content block ${interleavedAt} follows a call; a provider walks the turn and expects each call to lead directly to its result`,
		messageIndex: typeof context?.index === "number" ? context.index : -1,
		blockIndex: interleavedAt,
		detail: {
			message,
			content: [...survivors, ...callBlocks],
			callCount: calls
		}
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
function repair$3(finding) {
	const detail = finding.detail;
	if (!isRecord(detail) || !isRecord(detail["message"])) return { action: "keep" };
	const judged = detail["message"];
	const original = judged["content"];
	const reordered = detail["content"];
	if (!Array.isArray(original) || !Array.isArray(reordered)) return { action: "keep" };
	if (reordered.length !== original.length) return { action: "keep" };
	if (reordered.length === 0) return { action: "keep" };
	return {
		action: "replace",
		value: {
			...judged,
			content: [...reordered]
		}
	};
}
const rule$3 = {
	id: id$3,
	kind: "message",
	enabledByDefault: true,
	description: "Reorder an assistant message so its tool calls form one contiguous run at the end, after its text and reasoning.",
	roles: roles$3,
	detect: (message, ctx) => detect$3(message, ctx),
	repair: (finding) => repair$3(finding)
};
// src/rules/orphan-tool-call.ts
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
const id$2 = "orphan-tool-call";
/** Only the model's own calls are sent as calls. */
const roles$2 = ["assistant"];
/** Block tags that denote a model-requested tool invocation. */
const TOOL_CALL_TAGS = ["tool-call", "tool_use"];
/** True when `block` is a tool-call-shaped block (either accepted tag). */
function isToolCall(block) {
	const tag = readString(block, "type");
	return tag === TOOL_CALL_TAGS[0] || tag === TOOL_CALL_TAGS[1];
}
/** True when `message` is a tool result carrying a usable call id. */
function toolResultId(message) {
	if (!isRecord(message)) return void 0;
	if (message["role"] !== "tool") return void 0;
	const callId = message["toolCallId"];
	return typeof callId === "string" && callId.length > 0 ? callId : void 0;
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
function detect$2(message, ctx) {
	if (message === void 0 || message === null) return void 0;
	if (!isRecord(message)) return void 0;
	const content = message["content"];
	if (!Array.isArray(content)) return void 0;
	let hasCall = false;
	for (let index = 0; index < content.length; index += 1) if (isToolCall(content[index])) {
		hasCall = true;
		break;
	}
	if (!hasCall) return void 0;
	const context = ctx;
	const messages = context?.messages;
	if (!Array.isArray(messages)) return void 0;
	const position = typeof context?.listIndex === "number" ? context.listIndex : context?.index;
	if (typeof position !== "number" || position < 0 || position >= messages.length) return void 0;
	let windowEnd = position + 1;
	while (windowEnd < messages.length && isRecord(messages[windowEnd])) {
		if (messages[windowEnd].role !== "tool") break;
		windowEnd += 1;
	}
	if (windowEnd >= messages.length) return void 0;
	const blockIndexes = [];
	const callIds = [];
	for (let blockIndex = 0; blockIndex < content.length; blockIndex += 1) {
		const block = content[blockIndex];
		if (!isToolCall(block)) continue;
		const callId = readString(block, "id");
		if (callId === void 0 || callId.length === 0) continue;
		let answered = false;
		for (let resultIndex = position + 1; resultIndex < windowEnd; resultIndex += 1) if (toolResultId(messages[resultIndex]) === callId) {
			answered = true;
			break;
		}
		if (answered) continue;
		blockIndexes.push(blockIndex);
		callIds.push(callId);
	}
	if (blockIndexes.length === 0) return void 0;
	const first = callIds[0];
	const reason = callIds.length === 1 ? `tool call "${first}" has no tool result in the next message` : `${callIds.length} tool calls have no tool result in the next message (${callIds.join(", ")})`;
	return {
		ruleId: id$2,
		reason,
		messageIndex: typeof context?.index === "number" ? context.index : position,
		blockIndex: blockIndexes[0],
		detail: {
			message,
			blockIndexes,
			callIds
		}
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
function repair$2(finding) {
	const detail = finding.detail;
	if (!isRecord(detail) || !isRecord(detail["message"])) return { action: "keep" };
	const judged = detail["message"];
	const content = judged["content"];
	if (!Array.isArray(content)) return { action: "keep" };
	const indexes = detail["blockIndexes"];
	if (!Array.isArray(indexes) || indexes.length === 0) return { action: "keep" };
	const ids = /* @__PURE__ */ new Set();
	const rawIds = detail["callIds"];
	if (Array.isArray(rawIds)) {
		for (const callId of rawIds) if (typeof callId === "string") ids.add(callId);
	}
	if (ids.size === 0) return { action: "keep" };
	const drop = /* @__PURE__ */ new Set();
	for (const index of indexes) {
		if (typeof index !== "number" || !Number.isInteger(index)) continue;
		const block = content[index];
		if (!isToolCall(block)) continue;
		const callId = readString(block, "id");
		if (callId === void 0 || !ids.has(callId)) continue;
		drop.add(index);
	}
	if (drop.size === 0) return { action: "keep" };
	const next = [];
	for (let index = 0; index < content.length; index += 1) if (!drop.has(index)) next.push(content[index]);
	if (next.length === content.length) return { action: "keep" };
	return {
		action: "replace",
		value: {
			...judged,
			content: next
		}
	};
}
const rule$2 = {
	id: id$2,
	kind: "message",
	enabledByDefault: true,
	description: "Drop a tool call that no tool result in the next message answers, once the conversation has moved past it.",
	roles: roles$2,
	detect: (message, ctx) => detect$2(message, ctx),
	repair: (finding) => repair$2(finding)
};
// src/rules/orphan-tool-result.ts
/**
* `orphan-tool-result` — drop a tool result whose tool call no longer exists.
*
* This rule is the cascade terminator, not a primary detector. In the real
* incident the fabricated call *was* dispatched and answered (`Error: unknown
* tool ""`), so nothing was orphaned until `tool-call-name` removed the call.
* Removing a call without removing its result would strand a `role:"tool"`
* message — which is why the message phase must run after the content phase.
*
* ## Whether the stranded result is fatal depends on the protocol
*
* Measured live against Anthropic Messages (`scripts/live-acceptance.mjs`,
* TESTPLAN §3l): an empty tool name is rejected with 400, while a `tool_result`
* answering a call absent from the request is **accepted**. An earlier version of
* this comment claimed it "would produce a fresh 400"; that is false for the one
* protocol we can measure, and it is corrected rather than left standing.
*
* The rule stays enabled for two reasons that do not depend on that measurement:
*
*   1. OpenAI-compatible protocols reject an unmatched tool result by contract —
*      each assistant `tool_calls` entry must be answered by a matching `tool`
*      message. That contract is **not** verified here.
*   2. A history where a result answers no call is internally inconsistent, and
*      sending it forward makes the next reader rediscover why.
*
* What the rule must never do is fire on a result whose call is still present.
* That is what the surviving-id set is for, and why a missing or non-Set
* collection means "report nothing" rather than "assume orphan".
*
* Ids may be harness-synthesised rather than provider-issued: the assembler
* falls back to `call-${index}` when a block never received an id. The rule
* therefore compares ids literally and makes no assumption about provenance.
*
* @module dsh-healer/rules/orphan-tool-result
*/
const id$1 = "orphan-tool-result";
/** Only tool-role messages carry a result to correlate. */
const roles$1 = ["tool"];
/**
* Report one message when its result answers a call that did not survive.
*
* The engine hands the message itself, so `.toolCallId` is read directly and the
* context supplies only the position and the surviving ids. Reading the message
* rather than a wrapper is what keeps a clean pass allocation-free.
*/
function detect$1(message, ctx) {
	if (message === void 0 || message === null) return void 0;
	const callId = message.toolCallId;
	if (typeof callId !== "string" || callId.length === 0) return;
	const surviving = ctx?.survivingToolCallIds;
	if (!isMembershipSet(surviving)) return void 0;
	if (surviving.has(callId)) return void 0;
	return {
		ruleId: id$1,
		reason: `tool result "${callId}" has no surviving tool call`,
		messageIndex: ctx.index,
		detail: { toolCallId: callId }
	};
}
/** A result with no call cannot be sent; the whole message goes. */
function repair$1() {
	return { action: "drop" };
}
const rule$1 = {
	id: id$1,
	kind: "message",
	enabledByDefault: true,
	description: "Drop a tool result whose tool call did not survive the content phase (the cascade terminator).",
	roles: roles$1,
	detect: (message, ctx) => detect$1(message, ctx),
	repair: () => repair$1()
};
// src/rules/empty-assistant-message.ts
const id = "empty-assistant-message";
/** Only assistant messages can be emptied by the content phase. */
const roles = ["assistant"];
/** Report one message when the content phase left it with nothing to say. */
function detect(message, ctx) {
	if (message === void 0 || message === null) return void 0;
	const candidate = message;
	const content = candidate.content;
	if (!Array.isArray(content)) return void 0;
	if (content.length > 0) return void 0;
	return {
		ruleId: id,
		reason: "assistant message has no content blocks left",
		messageIndex: ctx.index,
		detail: { role: candidate.role }
	};
}
/** An empty assistant turn carries no information; drop it. */
function repair() {
	return { action: "drop" };
}
// src/rules/index.ts
/** Every rule this package ships, enabled or not. */
const DEFAULT_RULES = [
	rule$5,
	rule$4,
	rule$3,
	rule$2,
	rule$1,
	{
		id,
		kind: "message",
		enabledByDefault: false,
		description: "Drop an assistant message whose content is empty after the content phase. Disabled by default: some providers accept content: [].",
		roles,
		detect: (message, ctx) => detect(message, ctx),
		repair: () => repair()
	}
];
// src/command.ts
/**
* Read a live session's model-visible messages.
*
* Prefers the session's own projection: it is exactly what the harness would
* send. Falls back to folding the raw event log when the session exposes no
* `deriveMessages` — a detached session or a test double. Returns an empty list
* for anything else, so every caller degrades to "nothing found" rather than
* throwing inside a slash command.
*/
function sessionMessages(session) {
	if (typeof session !== "object" || session === null) return [];
	const s = session;
	if (typeof s.deriveMessages === "function") try {
		const derived = s.deriveMessages();
		if (Array.isArray(derived)) return derived;
	} catch {}
	if (typeof s.seq === "number" && typeof s.eventAt === "function") {
		const messages = [];
		for (let i = 0; i < s.seq; i += 1) try {
			const msg = s.eventAt(i)?.data?.message;
			if (typeof msg === "object" && msg !== null) messages.push(msg);
		} catch {}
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
function countInterleavedMessages(messages) {
	let count = 0;
	for (const message of messages) {
		if (typeof message !== "object" || message === null) continue;
		if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
		let sawCall = false;
		let interleaved = false;
		for (const block of message.content) {
			const tag = typeof block === "object" && block !== null ? block.type : void 0;
			if (tag === "tool-call" || tag === "tool_use") sawCall = true;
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
function countUnansweredCalls(messages) {
	let unanswered = 0;
	for (let index = 0; index < messages.length; index += 1) {
		const message = messages[index];
		if (typeof message !== "object" || message === null) continue;
		if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
		const calls = [];
		for (const block of message.content) {
			if (typeof block !== "object" || block === null) continue;
			const candidate = block;
			if (candidate.type !== "tool-call" && candidate.type !== "tool_use") continue;
			if (typeof candidate.id === "string" && candidate.id.length > 0) calls.push(candidate.id);
		}
		if (calls.length === 0) continue;
		const answered = /* @__PURE__ */ new Set();
		let end = index + 1;
		for (; end < messages.length; end += 1) {
			const next = messages[end];
			if (typeof next !== "object" || next === null || next.role !== "tool") break;
			const callId = next.toolCallId;
			if (typeof callId === "string" && callId.length > 0) answered.add(callId);
		}
		if (end >= messages.length) continue;
		for (const callId of calls) if (!answered.has(callId)) unanswered += 1;
	}
	return unanswered;
}
/** The rule that repairs each defect class the audit counts. */
const AUDIT_RULE_IDS = {
	emptyNames: "tool-call-name",
	unansweredCalls: "orphan-tool-call",
	interleavedMessages: "tool-call-order",
	orphanedResults: "orphan-tool-result"
};
/**
* Audit defect classes the operator has configured *off*.
*
* The audit counts defects independently of the rule set — that is its job, and
* it is why `/heal` can still tell you a history is broken after you disabled the
* repair. What it must not do is imply a repair happened. Naming the disabled
* rule turns "reported but not fixed" into something the operator can act on.
*/
function disabledRulesFor(audit, options) {
	const armed = new Set(enabledRuleIds(DEFAULT_RULES, options));
	const disabled = [];
	for (const field of Object.keys(AUDIT_RULE_IDS)) if (audit[field] > 0 && !armed.has(AUDIT_RULE_IDS[field])) disabled.push(AUDIT_RULE_IDS[field]);
	return disabled;
}
/** Audit a session in memory for known assembler corruption. */
function auditSessionHistory(session) {
	let emptyNames = 0;
	let orphanedResults = 0;
	const messages = sessionMessages(session);
	const totalMessages = messages.length;
	const survivingCalls = /* @__PURE__ */ new Set();
	const toolResults = [];
	for (const message of messages) {
		if (typeof message !== "object" || message === null) continue;
		if (message.role === "assistant" && Array.isArray(message.content)) for (const block of message.content) {
			if (typeof block !== "object" || block === null) continue;
			const b = block;
			if (b.type === "tool-call" || b.type === "tool_use") {
				if (typeof b.name !== "string" || b.name.trim().length === 0) emptyNames += 1;
				else if (typeof b.id === "string" && b.id.length > 0) survivingCalls.add(b.id);
			}
		}
		else if (message.role === "tool") {
			const callId = message.toolCallId;
			if (typeof callId === "string" && callId.length > 0) toolResults.push(callId);
		}
	}
	for (const callId of toolResults) if (!survivingCalls.has(callId)) orphanedResults += 1;
	return {
		emptyNames,
		unansweredCalls: countUnansweredCalls(messages),
		interleavedMessages: countInterleavedMessages(messages),
		orphanedResults,
		totalMessages
	};
}
/** The empty result, shared so a no-op pass allocates nothing. */
const NO_SURFACE_REPAIR = Object.freeze({
	projected: 0,
	unprojectable: 0,
	unaligned: 0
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
function messageSeqs(s, count) {
	const nodes = s.surface?.nodes;
	if (!Array.isArray(nodes)) return void 0;
	const manager = s.surfaceManager;
	const derive = manager?.deriveEventMessage;
	if (typeof derive === "function" && typeof s.eventAt === "function") try {
		const seqs = [];
		for (const seq of nodes) {
			const message = derive.call(manager, s.eventAt(seq));
			if (message !== void 0 && message !== null) seqs.push(seq);
		}
		return seqs.length === count ? seqs : void 0;
	} catch {
		return;
	}
	return nodes.length === count ? nodes : void 0;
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
function repairSessionSurface(session, options) {
	const s = session ?? {};
	const projected = s.surfaceManager?._state?.projectedMessages;
	if (projected === void 0) return NO_SURFACE_REPAIR;
	const messages = sessionMessages(s);
	if (messages.length === 0) return NO_SURFACE_REPAIR;
	const healed = createHealer(DEFAULT_RULES, options).heal(messages);
	if (healed.messages === messages) return NO_SURFACE_REPAIR;
	const dropped = /* @__PURE__ */ new Set();
	for (const fix of healed.applied) if (fix.action === "drop" && fix.blockIndex === void 0) dropped.add(fix.messageIndex);
	const shortfall = messages.length - healed.messages.length;
	const seqs = dropped.size === shortfall ? messageSeqs(s, messages.length) : void 0;
	if (seqs === void 0) return {
		projected: 0,
		unprojectable: dropped.size,
		unaligned: healed.applied.length
	};
	let projectedCount = 0;
	let healedIndex = 0;
	for (let i = 0; i < messages.length; i += 1) {
		if (dropped.has(i)) continue;
		const healedMessage = healed.messages[healedIndex];
		healedIndex += 1;
		if (healedMessage === void 0) continue;
		if (messages[i] === healedMessage) continue;
		const seq = seqs[i];
		if (seq === void 0) continue;
		projected.set(seq, healedMessage);
		projectedCount += 1;
	}
	if (projectedCount > 0 && typeof s.surfaceManager?._state?.contentGeneration === "number") s.surfaceManager._state.contentGeneration += 1;
	return {
		projected: projectedCount,
		unprojectable: dropped.size,
		unaligned: 0
	};
}
/** Join a Chinese and an English phrasing of one fact. */
const bi = (zh, en) => `${zh} · ${en}`;
/** One indented bilingual phrase line. */
const fact = (zh, en) => `  ${bi(zh, en)}\n`;
/**
* One indented `label = value` line, for a value that is language-neutral.
*
* A mode name, a count or a rule id reads the same in both languages, so it
* appears once and only the label is translated. Repeating it in both halves —
* `生效规则 tool-call-name · rules tool-call-name` — is pure noise.
*/
const setting = (zh, en, value) => `  ${zh} ${en} = ${value}\n`;
/**
* What `/heal auto on` would do in this mode, or nothing when it would do nothing.
*
* The old text promised "sanitise future requests before dispatch" in every
* mode. That is only what a `heal` boot does: `fail-safe` repairs *after* a
* rejection, and in `heal` mode there is nothing left to arm. Telling an
* operator to run a command that changes nothing is the failure this plugin
* exists to avoid, so the sentence follows the resolved arm mode.
*/
function armHint(mode, controller) {
	if (mode !== "off" && mode !== "check") return "";
	return (controller.armMode?.() ?? "fail-safe") === "heal" ? fact("要让后续请求在发送前被清洗，运行 `/heal auto on`", "to sanitise future requests before dispatch, run `/heal auto on`") : fact("要让被拒绝的请求自动修复并重试，运行 `/heal auto on`", "to repair and retry a rejected request automatically, run `/heal auto on`");
}
/** Whether this session exposes the store the in-memory repair writes. */
function projectionAvailable(session) {
	if (typeof session !== "object" || session === null) return void 0;
	const s = session;
	return s.surfaceManager?._state?.projectedMessages instanceof Map && Array.isArray(s.surface?.nodes);
}
/** `OK`, `MISSING`, or `—` for a capability that could not be inspected here. */
function capability(value) {
	if (value === void 0) return "—";
	return value ? "OK" : "MISSING";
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
function executeHealCommand(invocation, controller) {
	const input = invocation.rawInput.trim().toLowerCase();
	if (input === "auto on" || input === "on") {
		if (controller.diagnose?.(invocation.agent?.session)?.patched === false) return {
			kind: "error",
			text: `✗ ${bi("自动自愈无法开启", "cannot enable auto recovery")}\n` + setting("接缝", "seam", "MISSING") + fact("本次启动使用了 mode: off，未安装接缝补丁", "this host booted with mode: off, so no seam patch was installed") + fact("以 mode: fail-safe 重启 DSH 后生效", "restart DSH with mode: fail-safe (or heal) to arm it")
		};
		const armed = controller.armMode?.() ?? "fail-safe";
		controller.setMode(armed);
		return {
			kind: "success",
			text: `✓ ${bi("自动自愈已开启", "Auto recovery ON")}\n` + setting("运行模式", "mode", armed) + fact("遇到 400 拒绝时自动修复历史并重试", "heals history and retries on a 400")
		};
	}
	if (input === "auto off" || input === "off") {
		controller.setMode("off");
		return {
			kind: "success",
			text: `✓ ${bi("自动自愈已关闭", "Auto fail-safe OFF")}\n` + fact("仅手动修复", "manual repair only — run `/heal`")
		};
	}
	if (input === "status") {
		const mode = controller.getMode();
		const rules = controller.activeRules?.() ?? [];
		const autoEn = mode === "off" ? "OFF" : "ON";
		return {
			kind: "success",
			text: `⚙ ${bi("Heal 状态", "Heal status")}\n` + setting("运行模式", "mode", mode) + setting("自动自愈", "auto fail-safe", autoEn) + setting("生效规则", "rules", rules.join(", ") || "—") + "\n" + fact("运行 `/heal help` 查看全部指令", "run `/heal help` for commands")
		};
	}
	if (input === "doctor") {
		const session = invocation.agent?.session;
		const diagnostics = controller.diagnose?.(session);
		if (diagnostics === void 0) return {
			kind: "error",
			text: `⚠ ${bi("本宿主未提供诊断接口", "this host exposes no diagnostics interface")}\n` + fact("插件仍可工作，但无法从指令内验证接线", "the plugin may still work; wiring is unverified") + fact("运行 `/heal status` 查看模式与规则", "run `/heal status` for mode and rules")
		};
		const projection = diagnostics.projection === void 0 ? capability(void 0) : capability(diagnostics.projection);
		const healthy = diagnostics.patched && diagnostics.reactiveHook && diagnostics.projection !== false && diagnostics.assembler !== false && diagnostics.projectionHook !== false;
		return {
			kind: healthy ? "success" : "error",
			text: `🩺 ${bi("Heal 诊断", "Heal doctor")}\n` + setting("运行模式", "mode", diagnostics.mode) + setting("生效规则", "rules", diagnostics.rules.join(", ") || "—") + setting("接缝", "seam", capability(diagnostics.patched)) + setting("组装器", "assembler", capability(diagnostics.assembler)) + setting("反应钩子", "reactive hook", capability(diagnostics.reactiveHook)) + setting("投影钩子", "projection hook", capability(diagnostics.projectionHook)) + setting("会话投影", "session projection", projection) + setting("评审重试", "reviewer retry", diagnostics.reviewerRetry === void 0 ? "—" : diagnostics.reviewerRetry ? "ON" : "OFF") + "\n" + (healthy ? fact("全部接线就绪", "all wiring live") : fact("接线不完整：自动自愈可能不生效", "wiring is incomplete: automatic recovery may not work") + fact("以 mode: fail-safe 重启 DSH，或检查宿主是否提供事件总线", "restart DSH with mode: fail-safe, and check the host exposes an event bus"))
		};
	}
	if (input === "help") return {
		kind: "success",
		text: `📖 ${bi("Heal 指令", "Heal commands")}\n  \`/heal\`           ${bi("检查并修复会话日志", "audit and repair the session log")}\n  \`/heal auto on\`   ${bi("开启自动自愈", "enable automatic recovery")}\n  \`/heal auto off\`  ${bi("关闭自动自愈", "disable automatic recovery")}\n  \`/heal status\`    ${bi("查看当前配置", "show current configuration")}\n  \`/heal doctor\`    ${bi("检查插件接线是否生效", "verify the plugin wiring is live")}\n`
	};
	const mode = controller.getMode();
	const session = invocation.agent?.session;
	const audit = auditSessionHistory(session);
	const autoEn = mode === "off" ? "OFF" : "ON";
	if (audit.emptyNames === 0 && audit.unansweredCalls === 0 && audit.interleavedMessages === 0 && audit.orphanedResults === 0) return {
		kind: "success",
		text: `✓ ${bi("会话历史健康", "Session history healthy")}\n` + setting("已扫描", "scanned", audit.totalMessages) + setting("空工具名", "empty tool names", 0) + setting("未应答调用", "unanswered tool calls", 0) + setting("乱序消息", "interleaved messages", 0) + setting("孤立结果", "orphaned results", 0) + setting("自动自愈", "auto fail-safe", autoEn)
	};
	const healOptions = controller.healOptions?.();
	let repair;
	try {
		repair = repairSessionSurface(session, healOptions);
	} catch (error) {
		return {
			kind: "error",
			text: `✗ ${bi("修复失败", "repair failed")}\n` + fact(`投影修复抛出异常：${error instanceof Error ? error.message : String(error)}`, `the projection pass threw: ${error instanceof Error ? error.message : String(error)}`)
		};
	}
	const patched = controller.diagnose?.(session)?.patched ?? true;
	const disabled = disabledRulesFor(audit, healOptions);
	const repairFacts = [];
	if (repair.projected > 0) repairFacts.push(fact(`内存投影已更新（${repair.projected} 条）`, `in-memory projection updated (${repair.projected})`));
	else if (disabled.length === 0) repairFacts.push(fact("无需写入投影的修复", "no projection write was needed"));
	if (disabled.length > 0) repairFacts.push(fact(`以下规则已停用，相关坏块保持原样：${disabled.join(", ")}`, `these rules are disabled, so their defects were left as they are: ${disabled.join(", ")}`));
	if (repair.unprojectable > 0) repairFacts.push(fact(`${repair.unprojectable} 条整消息无法写入投影（需重写历史）`, `${repair.unprojectable} whole message(s) cannot be projected (needs a history rewrite)`));
	if (repair.unaligned > 0) repairFacts.push(fact(`${repair.unaligned} 处修复无法对齐到日志序列，已放弃写入`, `${repair.unaligned} repair(s) could not be aligned to the log and were not written`));
	if (!patched) repairFacts.push(fact("本次启动为 mode: off，未安装接缝补丁", "this host booted with mode: off, so no seam patch was installed"));
	return {
		kind: "success",
		text: `🔧 ${bi("会话日志已修复", "Session log repaired")}\n\n${bi("诊断", "diagnosis")}\n` + setting("已扫描", "scanned", audit.totalMessages) + setting("空工具名", "empty tool names", `${audit.emptyNames} (name: "")`) + setting("未应答调用", "unanswered tool calls", audit.unansweredCalls) + setting("乱序消息", "interleaved messages", audit.interleavedMessages) + setting("孤立结果", "orphaned results", audit.orphanedResults) + fact("严格模型会以 400 拒绝此类历史", "strict providers reject this history with 400") + `\n${bi("修复", "repair")}\n` + repairFacts.join("") + fact("磁盘日志未改动，界面缓存保持同步", "durable log untouched, UI cache in sync") + `\n${bi("下一步", "next")}\n` + fact("点击「继续执行目标」或直接发送消息", "click Continue, or just send a message") + armHint(mode, controller)
	};
}
/** Register the `/heal` command with the DSH commands service. */
function registerHealCommand(commands, controller) {
	return commands.register({
		name: "heal",
		description: "修复损坏的会话日志，或管理自动故障自愈 (Fix broken session log / fail-safe)",
		input: { hint: "[doctor | status | auto on | auto off]" },
		handler: (invocation) => executeHealCommand(invocation, controller)
	});
}
// src/assembler.ts
/** Key under which the installed patch records itself on the prototype. */
const ASSEMBLER_PATCH_MARKER = Symbol.for("dsh-healer.assembler-patched");
/**
* Whether a block is a tool call the model never named.
*
* A `name` that is missing, empty, or whitespace-only is unusable: no provider
* accepts it, and no repair short of removal is safe — substituting a name would
* send a real invocation the model never requested.
*/
function isUnnamedToolCall(block) {
	if (block.type !== "tool-call") return false;
	const name = block.name;
	return typeof name !== "string" || name.trim().length === 0;
}
/**
* The keep/drop decision, extended with the unnamed-tool-call reason.
*
* Mirrors the original `assembled()` exactly, with one extra filter. Kept as a
* pure function of the assembler's own state so it can be tested without the
* harness.
*/
function assembleWithDrop(assembler, fallback) {
	if (!Array.isArray(assembler.order) || typeof assembler.assemble !== "function" || typeof assembler.mustGet !== "function") {
		if (fallback !== void 0) return fallback.call(assembler);
		throw new Error("dsh-healer: BlockAssembler internals do not match the shape this patch expects; refusing to assemble with a patch that cannot read them");
	}
	const all = assembler.order.map((index) => assembler.assemble(assembler.mustGet(index), index));
	const usable = all.map((block) => !isUnnamedToolCall(block));
	const kept = assembler.finish.kind === "max-tokens" ? all.map((block) => block.type !== "tool-call") : void 0;
	const keep = kept === void 0 ? usable : all.map((_, index) => kept[index] === true && usable[index] === true);
	const blocks = all.filter((_, index) => keep[index] === true);
	const envelope = assembler._replayState;
	if (envelope?.blocks === void 0) return {
		blocks,
		replay: envelope
	};
	if (envelope.blocks.length !== all.length) return {
		blocks,
		replay: void 0
	};
	return {
		blocks,
		replay: keep.every(Boolean) ? envelope : {
			...envelope,
			blocks: envelope.blocks.filter((_, index) => keep[index] === true)
		}
	};
}
/**
* Install the assembler patch once.
*
* Idempotent: a second install returns the existing handle rather than wrapping
* the wrapper, so a repeated `apply` cannot stack filters.
*/
function installAssemblerPatch(target) {
	const existing = target[ASSEMBLER_PATCH_MARKER];
	if (existing !== void 0) return existing;
	const original = target.assembled;
	if (typeof original !== "function") throw new Error("dsh-healer: BlockAssembler.prototype.assembled is not a function; the DSH version may have changed. Refusing to install a patch that would silently no-op.");
	const patched = function assembled() {
		return assembleWithDrop(this, original);
	};
	Object.defineProperty(patched, "name", {
		value: "assembled",
		configurable: true
	});
	target.assembled = patched;
	let disposed = false;
	const handle = { dispose() {
		if (disposed) return;
		disposed = true;
		if (target.assembled === patched) target.assembled = original;
		delete target[ASSEMBLER_PATCH_MARKER];
	} };
	Object.defineProperty(target, ASSEMBLER_PATCH_MARKER, {
		value: handle,
		configurable: true,
		enumerable: false,
		writable: true
	});
	return handle;
}
// src/resolve-harness.ts
var resolve_harness_exports = /* @__PURE__ */ __exportAll({ loadLlmModule: () => loadLlmModule });
const DEFAULT_LLM_PACKAGE = "@deepseek-ai/dsh-llm";
/** The module specifier to load, honouring the override. */
function llmSpecifier() {
	const override = process.env.DSH_HEAL_LLM_MODULE;
	return override !== void 0 && override.length > 0 ? override : DEFAULT_LLM_PACKAGE;
}
/**
* The pnpm store directory prefix for a `@deepseek-ai` package.
*
* Generalised from the llm-only original so the session package can be resolved
* the same portable way. Two resolvers with different reach is how one test ends
* up failing on a clean checkout while its neighbours pass.
*/
function storePrefixFor(packageName) {
	return `${packageName.startsWith("@") ? packageName.replace("/", "+") : packageName}@`;
}
/** A package name's path segments under `node_modules`. */
function packageSegments(packageName) {
	return packageName.split("/");
}
/**
* Path of a `@deepseek-ai` package entry point inside one `.pnpm` store.
*
* Defaults to the llm package, which is what the plugin patches. Package names are
* always **fully qualified** (`@deepseek-ai/dsh-llm`): a bare `dsh-llm` would
* encode to the wrong store prefix and silently find nothing.
*/
function findHarnessInStore(store, fs, packageName = DEFAULT_LLM_PACKAGE) {
	let packages;
	try {
		packages = fs.readdir(store);
	} catch {
		return;
	}
	const prefix = storePrefixFor(packageName);
	for (const pkg of packages) {
		if (!pkg.startsWith(prefix)) continue;
		const candidate = fs.join(store, pkg, "node_modules", ...packageSegments(packageName), "lib", "index.js");
		if (fs.exists(candidate)) return candidate;
	}
}
/**
* Search one directory for a `.pnpm` store, descending at most `depth` levels.
*
* The dlx layout is not fixed — the store has appeared at
* `<root>/node_modules/.pnpm`, `<root>/<entry>/node_modules/.pnpm`, and
* `<root>/<hash>/<version>/node_modules/.pnpm` — so rather than encode one
* shape, the search walks a bounded depth. Returns the first harness found.
*
* Defensive by contract: a missing directory, an unreadable one, or a partially
* written entry must all degrade to "not found" rather than throwing.
*/
function searchForHarness(dir, depth, fs, packageName = DEFAULT_LLM_PACKAGE) {
	const direct = fs.join(dir, "node_modules", ".pnpm");
	if (fs.exists(direct)) {
		const found = findHarnessInStore(direct, fs, packageName);
		if (found !== void 0) return found;
	}
	if (depth <= 0) return void 0;
	let entries;
	try {
		entries = fs.readdir(dir);
	} catch {
		return;
	}
	for (const entry of entries) {
		if (entry === "node_modules" || entry === ".pnpm" || entry.startsWith(".")) continue;
		const found = searchForHarness(fs.join(dir, entry), depth - 1, fs, packageName);
		if (found !== void 0) return found;
	}
}
/**
* The in-flight or completed scan, cached so it runs at most once.
*
* Caching the *promise* rather than a three-state value (`null` unscanned,
* `undefined` not found, `string` found) fixes two things at once: the result is
* plainly `string | undefined`, which a typecheck can verify, and two concurrent
* callers share one scan instead of the second returning "not found" while the
* first is still running.
*/
let scanPromise;
/** Find the harness inside a pnpm store, or `undefined`. */
function scanStore() {
	scanPromise ??= (async () => {
		try {
			const { readdirSync, existsSync } = await import("node:fs");
			const { homedir } = await import("node:os");
			const { join } = await import("node:path");
			const { pathToFileURL } = await import("node:url");
			const fs = {
				readdir: (dir) => readdirSync(dir),
				exists: (path) => existsSync(path),
				join: (...parts) => join(...parts)
			};
			const roots = [
				join(homedir(), "Library", "Caches", "pnpm", "dlx"),
				join(homedir(), ".cache", "pnpm", "dlx"),
				join(homedir(), ".local", "share", "pnpm", "dlx")
			];
			for (const root of roots) {
				if (!existsSync(root)) continue;
				const found = searchForHarness(root, 3, fs);
				if (found !== void 0) return pathToFileURL(found).href;
			}
		} catch {}
	})();
	return scanPromise;
}
/**
* Load the harness module, or throw a diagnostic naming the real cause.
*
* An explicit override must fail loudly rather than silently falling back: a
* mistyped override that quietly resolved to the default copy would hide the
* very packaging problem the override exists to investigate.
*
* The bare-specifier failure message is deliberately explicit about the peer
* dependency, because the failure it describes (a second copy, or none) is the
* one that would otherwise manifest as a patch that quietly does nothing.
*/
async function loadLlmModule() {
	const override = process.env.DSH_HEAL_LLM_MODULE;
	if (override !== void 0 && override.length > 0) try {
		return await import(override);
	} catch (error) {
		throw new Error(`dsh-healer: cannot import the module named by DSH_HEAL_LLM_MODULE (${override}). Underlying error: ${error.message}`);
	}
	const nodePaths = (process.env.NODE_PATH ?? "").split(":").filter(Boolean);
	if (nodePaths.length > 0) try {
		const { createRequire } = await import("node:module");
		const { pathToFileURL } = await import("node:url");
		for (const p of nodePaths) try {
			return await import(pathToFileURL(createRequire(p + "/dummy.js").resolve(DEFAULT_LLM_PACKAGE)).href);
		} catch {}
	} catch {}
	try {
		return await import(DEFAULT_LLM_PACKAGE);
	} catch (bareError) {
		const scannedUrl = await scanStore();
		if (scannedUrl !== void 0) return await import(scannedUrl);
		throw new Error(`dsh-healer: cannot import ${DEFAULT_LLM_PACKAGE}. Declare it as a peerDependency so the plugin resolves the same copy the runtime uses. Underlying error: ${bareError.message}`);
	}
}
// src/markers.ts
let cached;
/** Load the marker functions, or throw a diagnostic error. */
async function loadMarkers() {
	if (cached !== void 0) return cached;
	const loaded = await loadLlmModule();
	const isAgentLoopRequest = loaded.isAgentLoopRequest;
	const markAgentLoopRequest = loaded.markAgentLoopRequest;
	if (typeof isAgentLoopRequest !== "function" || typeof markAgentLoopRequest !== "function") throw new Error(`dsh-healer: ${llmSpecifier()} does not export isAgentLoopRequest/markAgentLoopRequest. The DSH version may have changed; refusing to run without marker preservation.`);
	cached = {
		isAgentLoopRequest,
		markAgentLoopRequest
	};
	return cached;
}
/**
* A `MarkerPort` that preserves the marker by delegating to the harness.
*
* Marking is what makes the repaired request indistinguishable, to downstream
* listeners, from the loop-built request it replaces.
*/
async function createMarkerPort() {
	const markers = await loadMarkers();
	return {
		isMarked: (request) => markers.isAgentLoopRequest(request),
		mark: (request) => markers.markAgentLoopRequest(request)
	};
}
/**
* The `LlmRuntime` prototype of the module this bridge loaded.
*
* Exposed so `apply` can prove the marker bridge and the patched runtime are the
* **same physical module**. The marker is identity-keyed — `markAgentLoopRequest`
* adds the request object to a process-local `WeakSet`, and `isAgentLoopRequest`
* tests membership in that same set — so a second copy of `@deepseek-ai/dsh-llm`
* marks each repaired request in a set nothing reads. The failure is silent by
* construction: the request is dispatched, the marker is simply never seen.
*
* This is reachable in practice: a `link:` install points at a checkout that
* carries its own dev copy of the package, and it is the host's `NODE_PATH`
* (checked first in `loadLlmModule`) that keeps this bridge on the runtime's
* copy. When that export is missing, refusing loudly beats losing the marker.
*/
async function markerRuntimePrototype() {
	const loaded = await loadLlmModule();
	return (loaded.LlmRuntime ?? loaded.default)?.prototype;
}
// src/reviewer-retry.ts
/**
* Retry a transiently failed **auxiliary** model call — in practice the
* auto-review reviewer.
*
* ## Why this exists
*
* The reviewer is the one auxiliary call whose failure is not cosmetic. It runs
* inside `tools/pre-execute`, before the tool body, and its throw is converted
* into `AutoReviewFailedError`, so the tool call the model had already decided
* to make never runs. Measured on 2026-11-20 in one live session log
* (the keshangxian workspace, `session-65579c8e…`):
*
*   - the **agent loop's** request hit the same transport failure 13 times
*     across 11 steps, and every single step still produced a message — the
*     harness retries the agent loop's request;
*   - the **reviewer** hit it 6 times in 53 tool calls and every one became a
*     failed tool call, because `experimental-auto-review` calls
*     `ctx.llm.stream()` exactly once and turns any terminal error into a
*     denial (`dsh-experimental-auto-review/lib/index.js:494`, `:546-556`).
*
* The reviewer's request also bypasses both retry layers the host already has:
* `dsh-llm-retry` listens on `agent/request-error`, which only the agent loop
* dispatches (`dsh-agent-loop/lib/index.js:929`), and the Command Code
* provider's transport budget hangs off the same event. An auxiliary call emits
* neither, so one dropped connection is final.
*
* ## What is retried
*
* Only the terminal `finish` chunk's failure **code**, and only the five codes
* the harness itself treats as transient for the agent loop
* (`dsh-llm/lib/types/retry-policy.js`). A protocol violation, a bad credential
* or a context-window rejection is not retried: repeating it would only delay
* the same answer.
*
* ## Why the stream is buffered
*
* A retry is only sound before the consumer has seen anything, so chunks are
* held until the attempt finishes. That is safe for the reviewer, which feeds
* them into a `BlockAssembler` and reads only the final decision; the buffer is
* capped so a caller that streams a large answer commits to its first attempt
* instead of growing without bound. Nothing here applies to the agent loop's
* own request — that path keeps the byte-identical pass-through it has always
* had.
*
* @module dsh-healer/reviewer-retry
*/
/** The `purpose` value `dsh-experimental-auto-review` tags its request with. */
const AUTO_REVIEW_PURPOSE = "auto-review";
/**
* The terminal failure codes the harness retries for the agent loop.
*
* Kept identical to `dsh-llm`'s default retry policy on purpose: a code the
* host considers permanent for its own request must not be treated as
* transient here, or the two layers would disagree about the same failure.
*/
const RETRYABLE_FAILURE_CODES = Object.freeze([
	"EMPTY_RESPONSE",
	"RATE_LIMIT",
	"SERVER",
	"TIMEOUT",
	"TRANSPORT"
]);
/**
* Defaults.
*
* Two retries, 250 ms → 500 ms: the observed failures returned in 4–6 s, so a
* short pause is enough to let a reset connection be replaced, and three
* attempts bound the added latency to roughly a second of waiting. The buffer
* cap is far above the reviewer's one-JSON-object answer and far below anything
* a session could stream.
*/
const DEFAULT_REVIEWER_RETRY_LIMITS = Object.freeze({
	maxRetries: 2,
	baseDelayMs: 250,
	maxDelayMs: 2e3,
	maxBufferedBytes: 1048576,
	maxElapsedMs: 6e4
});
/** Narrow a value to the abort-signal shape, or `undefined`. */
function asAbortSignalLike(value) {
	if (typeof value !== "object" || value === null) return void 0;
	const candidate = value;
	if (typeof candidate.aborted !== "boolean") return void 0;
	if (typeof candidate.addEventListener !== "function") return void 0;
	if (typeof candidate.removeEventListener !== "function") return void 0;
	return candidate;
}
/** Whether a value is an async iterable — the only shape this module can wrap. */
function isAsyncIterable(value) {
	if (typeof value !== "object" || value === null) return false;
	return typeof value[Symbol.asyncIterator] === "function";
}
/** The failure record of a terminal error chunk, or `undefined` when it is not one. */
function terminalFailure(chunk) {
	if (chunk.type !== "finish") return void 0;
	const reason = chunk.reason;
	if (typeof reason !== "object" || reason === null) return void 0;
	const record = reason;
	if (record.kind !== "error") return void 0;
	const failure = record.failure;
	if (typeof failure !== "object" || failure === null) return void 0;
	return failure;
}
/** The retryable failure code of one chunk, or `undefined` when it is not one. */
function retryableFailureCode(chunk) {
	const code = terminalFailure(chunk)?.code;
	if (typeof code !== "string") return void 0;
	return RETRYABLE_FAILURE_CODES.includes(code) ? code : void 0;
}
/**
* The provider's own back-off request, when it made one.
*
* `LlmFailure.providerRetryAfterMs` is populated from a `Retry-After` header. The
* host's retry policy honours it for the agent loop; a reviewer retry that
* ignored it would come back 250 ms into a limit the provider said lasts
* seconds. `undefined` means "use the local backoff".
*/
function retryAfterMsOf(chunk) {
	const value = terminalFailure(chunk)?.providerRetryAfterMs;
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : void 0;
}
/** The pause before retry number `attempt` (1-based), capped. */
function retryDelayMs(attempt, limits) {
	const safeAttempt = Number.isFinite(attempt) && attempt >= 1 ? Math.floor(attempt) : 1;
	const delay = limits.baseDelayMs * 2 ** (safeAttempt - 1);
	return Math.min(limits.maxDelayMs, delay);
}
/**
* Wait `ms`, resolving `false` when the signal aborts first.
*
* A retry that ignores an abort would keep a cancelled turn alive for another
* round-trip, which is the opposite of what the caller asked for.
*/
function wait(ms, signal) {
	if (signal?.aborted === true) return Promise.resolve(false);
	return new Promise((resolve) => {
		let settled = false;
		let timer;
		const finish = (value) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			resolve(value);
		};
		const onAbort = () => finish(false);
		timer = setTimeout(() => finish(true), ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}
/** A cheap size estimate, so the buffer cap does not stringify every token. */
function chunkBytes(chunk) {
	const text = chunk.text;
	if (typeof text === "string") return text.length;
	try {
		return JSON.stringify(chunk)?.length ?? 0;
	} catch {
		return 0;
	}
}
/**
* Re-open the stream on every attempt, then replay the winning attempt.
*
* The first attempt uses the stream the seam already opened; later attempts
* call `open()` again, which is what re-runs adapter selection and dispatch.
* Chunks are buffered until the attempt finishes so a failed attempt never
* reaches the consumer; once the buffer passes its cap the attempt is
* committed, flushed, and left alone.
*
* @param open - opens one fresh attempt.
* @param signal - the caller's abort signal, if it supplied one.
* @param limits - retry budget and buffer cap.
* @param deps - timer injection for tests.
* @returns the chunks of the first attempt that finished, or of the last one.
*/
async function* reviewerRetryStream(open, signal, limits, deps = {}) {
	const delay = deps.delay ?? wait;
	const now = deps.now ?? Date.now;
	const startedAt = now();
	for (let attempt = 0;; attempt += 1) {
		const buffered = [];
		let bufferedBytes = 0;
		let committed = false;
		let terminal = false;
		let failureChunk;
		let failureCode;
		const iterator = open()[Symbol.asyncIterator]();
		try {
			for (;;) {
				const next = await iterator.next();
				if (next.done === true) break;
				const chunk = next.value;
				if (committed) yield chunk;
				else {
					buffered.push(chunk);
					bufferedBytes += chunkBytes(chunk);
					if (bufferedBytes > limits.maxBufferedBytes) {
						committed = true;
						yield* buffered;
						buffered.length = 0;
					}
				}
				if (terminal) {
					if (!committed) failureCode = void 0;
					continue;
				}
				if (chunk.type === "finish") {
					terminal = true;
					if (!committed) {
						failureChunk = chunk;
						failureCode = retryableFailureCode(chunk);
					}
				}
			}
		} finally {
			await iterator.return?.();
		}
		if (failureCode === void 0) {
			if (!committed) yield* buffered;
			return;
		}
		if (signal?.aborted === true) {
			yield* buffered;
			return;
		}
		if (now() - startedAt >= limits.maxElapsedMs) {
			yield* buffered;
			return;
		}
		if (attempt >= limits.maxRetries) {
			yield* buffered;
			return;
		}
		const requested = failureChunk === void 0 ? void 0 : retryAfterMsOf(failureChunk);
		if (requested !== void 0 && requested > limits.maxDelayMs) {
			yield* buffered;
			return;
		}
		const waitMs = requested ?? retryDelayMs(attempt + 1, limits);
		if (now() - startedAt + waitMs > limits.maxElapsedMs) {
			yield* buffered;
			return;
		}
		deps.onRetry?.({
			attempt: attempt + 1,
			code: failureCode,
			delayMs: waitMs
		});
		if (!await delay(waitMs, signal)) {
			yield* buffered;
			return;
		}
	}
}
// src/patch.ts
/**
* Whether this request is an auxiliary call rather than the agent loop's.
*
* The seam is host-wide: `streamWithRegistration` is the one method every
* `llm.stream()` caller goes through, so the patch sees the auto-review
* reviewer's request, the session-title request, and the compaction request as
* well as the agent loop's. Those callers build their own message lists and
* parse their own output, and the healer has no business rewriting them — the
* auto-review reviewer, in particular, must receive exactly the request it
* built or its JSON decision protocol breaks.
*
* A non-empty `purpose` is the harness's own signal for "this is not the agent
* loop". The agent loop's request carries no `purpose`; it is identified by the
* identity-keyed marker instead.
*/
function isAuxiliaryRequest(options) {
	const purpose = options.purpose;
	return typeof purpose === "string" && purpose.length > 0;
}
/** Key under which the installed patch records itself on the prototype. */
const PATCH_MARKER = Symbol.for("dsh-healer.patched");
/** Raised when the seam is absent or is not the one we resolved. */
var SeamError = class extends Error {
	code;
	constructor(message, code) {
		super(message);
		this.name = "SeamError";
		this.code = code;
	}
};
/** Determine whether a thrown error or failure payload indicates a provider invalid-request rejection. */
function isRecoverableError(err) {
	if (err === null || err === void 0) return false;
	if (typeof err === "object") {
		const errorObj = err;
		if (errorObj.status === 400 || errorObj.statusCode === 400) return true;
		const code = String(errorObj.code ?? errorObj.name ?? "");
		if (code === "INVALID_ARGUMENT" || code === "BAD_REQUEST" || code === "INVALID_REQUEST" || code === "400") return true;
	}
	const str = typeof err === "string" ? err : JSON.stringify(err);
	return str.includes("400") || str.includes("INVALID_ARGUMENT") || str.includes("invalid_request_error") || str.includes("INVALID_REQUEST") || str.includes("bad_request") || str.includes("tool_call") || str.includes("tool call") || str.includes("invalid argument");
}
/**
* Wrap one auxiliary stream in the reviewer retry, when the policy arms it.
*
* Every condition is a reason **not** to wrap: no policy, a disabled mode, a
* different purpose, a prepared (single-dispatch) call, or a value that is not
* an async iterable. Returning the original value by identity in those cases
* keeps the byte-identical pass-through every other caller relies on.
*
* The first attempt reuses the stream the seam already opened; a retry calls
* `original` again, which re-runs adapter selection and dispatch. A `prepared`
* call is excluded because the harness forbids dispatching one twice
* (`dsh-llm`: "a prepared LLM call can only be dispatched once"), and the
* reviewer never uses one.
*/
function maybeRetryReviewer(stream, original, receiver, options, prepared, policy) {
	if (policy === void 0 || prepared !== void 0 || !policy.enabled()) return stream;
	const purpose = options.purpose;
	if (typeof purpose !== "string" || !policy.purposes.includes(purpose)) return stream;
	if (!isAsyncIterable(stream)) return stream;
	let pending = stream;
	const open = () => {
		if (pending !== void 0) {
			const opened = pending;
			pending = void 0;
			return opened;
		}
		const next = original.call(receiver, options, prepared);
		if (!isAsyncIterable(next)) throw new Error("dsh-healer: a retried auxiliary stream is not async-iterable, so it cannot be retried");
		return next;
	};
	return reviewerRetryStream(open, asAbortSignalLike(options.signal), policy.limits, policy.onRetry === void 0 ? {} : { onRetry: policy.onRetry });
}
/**
* Build the wrapped method.
*
* The wrapper does **proactive** work only: `heal` rewrites the request before
* dispatch, `check` reports without rewriting, and `off`/`fail-safe` pass the
* request and the stream straight through.
*
* `fail-safe` deliberately does **not** intercept the agent loop's stream. An
* earlier version watched for a provider error chunk and healed-and-retried
* inside this method, which hid the failure from `dsh-agent-loop` — so the
* `agent/request-error` hook that repairs the *session* never ran. Every later
* request then paid a failed round-trip plus a fresh heal, indefinitely,
* because the durable history was still poisoned. Letting the error surface is
* what lets the hook fix the cause rather than one symptom of it.
*
* The one stream this wrapper may hold is an **auxiliary** call the policy names
* (the auto-review reviewer): the host retries the agent loop's request itself
* but has no retry for an auxiliary call, so one dropped connection there is
* final. See `reviewer-retry.ts` for the measured asymmetry and why replaying
* that stream is safe.
*/
function wrapStreamWithRegistration(original, heal, markers, mode = "fail-safe", reviewerRetry) {
	const getMode = typeof mode === "function" ? mode : () => mode;
	return function streamWithRegistration(options, prepared) {
		if (isAuxiliaryRequest(options)) return maybeRetryReviewer(original.call(this, options, prepared), original, this, options, prepared, reviewerRetry);
		const currentMode = getMode();
		if (currentMode === "check") {
			heal(options.messages);
			return original.call(this, options, prepared);
		}
		if (currentMode === "heal") {
			const healed = heal(options.messages);
			if (healed.messages === options.messages) return original.call(this, options, prepared);
			const next = {
				...options,
				messages: healed.messages
			};
			if (markers.isMarked(options)) markers.mark(next);
			return original.call(this, next, prepared);
		}
		return original.call(this, options, prepared);
	};
}
/**
* Install the patch on a prototype, once.
*
* Throws rather than no-ops when the seam is missing: a silent no-op is the
* worst failure mode here, because the plugin would appear healthy while every
* poisoned request still fails.
*
* A second install with a **different** `mode` also throws. The wrapper closes
* over its healer, so returning the existing handle would leave the new
* configuration silently inert — an operator who changed `mode: check` to
* `mode: heal` would see no change and no error. Refusing is the only outcome
* that cannot mislead. Installing again with the *same* mode is still a no-op,
* which is what makes a repeated `apply` idempotent.
*/
function install(target, heal, markers, mode = "fail-safe", reviewerRetry, seamName = "streamWithRegistration") {
	let dynamicMode = typeof mode === "function" ? mode() : mode;
	const getMode = typeof mode === "function" ? mode : () => dynamicMode;
	const existing = target[PATCH_MARKER];
	if (existing !== void 0) {
		const requestedMode = getMode();
		if (existing.mode !== requestedMode) throw new SeamError(`dsh-healer: the patch is already installed in mode "${existing.mode}", so a second install in mode "${requestedMode}" could not take effect. Dispose the existing install before changing mode.`, "MODE_CONFLICT");
		return existing;
	}
	const original = target[seamName];
	if (typeof original !== "function") throw new SeamError(`dsh-healer: ${seamName} is not a function on the resolved LlmRuntime prototype; the DSH version may have changed. Refusing to install a patch that would silently no-op.`, "SEAM_MISSING");
	const wrapped = wrapStreamWithRegistration(original, heal, markers, getMode, reviewerRetry);
	Object.defineProperty(wrapped, "name", {
		value: seamName,
		configurable: true
	});
	target[seamName] = wrapped;
	let disposed = false;
	const handle = {
		get mode() {
			return getMode();
		},
		setMode(newMode) {
			dynamicMode = newMode;
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			if (target[seamName] === wrapped) target[seamName] = original;
			delete target[PATCH_MARKER];
		}
	};
	Object.defineProperty(target, PATCH_MARKER, {
		value: handle,
		configurable: true,
		enumerable: false,
		writable: true
	});
	return handle;
}
/**
* Assert the live service really inherits from the prototype we patched.
*
* A duplicated copy of `@deepseek-ai/dsh-llm` would make `install` patch a class
* the runtime never uses, which fails silently. This turns that packaging
* accident into a loud startup error.
*/
function assertSeamIdentity(service, prototype) {
	let current = typeof service === "object" && service !== null ? service : null;
	while (current !== null) {
		if (current === prototype) return;
		current = Object.getPrototypeOf(current);
	}
	throw new SeamError("dsh-healer: the live `llm` service does not inherit from the LlmRuntime prototype this plugin resolved, so the patch would target an unused class. This usually means two copies of @deepseek-ai/dsh-llm are installed. Refusing to install.", "SEAM_IDENTITY_MISMATCH");
}
// src/index.ts
/**
* The cordis plugin: `dsh-healer`.
*
* Wires the healer, the rule set, the settings, and the prototype patch into the
* host. The heavy lifting lives in `engine.ts` (rules and invariants) and
* `patch.ts` (the seam); this module owns policy: what to install, what to
* report, and what to refuse.
*
* @module dsh-healer
*/
/** Cordis plugin name used by loader diagnostics. */
const name = "dsh-healer";
/** The service this plugin needs before it can install its patch. */
const inject = ["llm"];
/** Wrap a patch handle as a cordis-shaped disposer. */
function toDisposer(handle) {
	const disposer = (() => handle.dispose());
	disposer.dispose = () => handle.dispose();
	return disposer;
}
/**
* Used when the host supplies no logger.
*
* Deliberately silent: a library module must not assume `console` exists, and
* findings are already surfaced through the `onFindings` policy. A host that
* wants the lines passes its own logger.
*/
const silentLogger = {
	info: () => {},
	warn: () => {}
};
/**
* Resolve the `LlmRuntime` prototype from the harness.
*
* When the live service is present, its prototype chain holds the exact
* `LlmRuntime` class running in the host. Otherwise, delegates to
* `resolve-harness`.
*/
async function resolveRuntimePrototype(service) {
	if (service !== void 0 && typeof service === "object" && service !== null) {
		let current = Object.getPrototypeOf(service);
		while (current !== null && current !== Object.prototype) {
			if (typeof current.streamWithRegistration === "function") return current;
			current = Object.getPrototypeOf(current);
		}
	}
	const { loadLlmModule } = await Promise.resolve().then(() => resolve_harness_exports);
	const loaded = await loadLlmModule();
	const runtime = loaded.LlmRuntime ?? loaded.default;
	if (runtime === void 0 || runtime.prototype === void 0) throw new Error("dsh-healer: the resolved @deepseek-ai/dsh-llm does not export LlmRuntime (named or default). The DSH version may have changed; refusing to install a patch that would silently no-op.");
	return runtime.prototype;
}
/** Apply one pass's findings to the configured sink. */
function report(findings, config, logger) {
	if (findings.length === 0) return;
	if (config.onFindings === "throw") {
		const detail = findings.map((finding) => `${finding.ruleId} at message ${finding.messageIndex}` + (finding.blockIndex === void 0 ? "" : ` block ${finding.blockIndex}`) + `: ${finding.reason}`).join("; ");
		throw new Error(`dsh-healer: ${findings.length} malformed block(s) detected (${detail})`);
	}
	if (config.onFindings === "log") for (const finding of findings) logger.warn(`dsh-healer: ${finding.ruleId} message ${finding.messageIndex}` + (finding.blockIndex === void 0 ? "" : ` block ${finding.blockIndex}`) + `: ${finding.reason}`);
}
/**
* Report what a projection pass did, and what it could not do.
*
* Both repair paths — the proactive `agent/pre-step` hook and the reactive
* `agent/request-error` hook — share this, so a repair the projection map cannot
* express is reported the same way on both. Silently dropping it would make the
* plugin look healthy while the history stayed poisoned.
*
* @param repair - the pass result.
* @param logger - the host's logger.
* @param where - a short label naming the caller, for the log line.
*/
function reportSurfaceRepair(repair, logger, where) {
	if (repair.unaligned > 0) logger.warn(`dsh-healer: ${where}: ${repair.unaligned} repair(s) could not be aligned with the session surface and were not written; the history is left unchanged rather than written onto the wrong sequence`);
	if (repair.unprojectable > 0) logger.warn(`dsh-healer: ${where}: ${repair.unprojectable} defective message(s) cannot be projected in memory (a whole-message drop needs a surface rewrite, which this plugin does not perform), so history is only partially repaired`);
	if (repair.projected > 0) logger.info(`dsh-healer: ${where}: projected ${repair.projected} repaired message(s) in memory`);
}
/**
* Run a projection pass, never letting a healer defect break the host.
*
* `repairSessionSurface` is defensive, but it runs the rule pipeline over a live
* session: a rule that throws on a shape it was not written against would
* otherwise propagate into `agent/pre-step` and fail the step. A repair plugin
* must never be the thing that breaks a request, so a throw is reported and the
* pass is treated as "nothing to repair".
*
* @param session - the live session.
* @param options - the resolved rule configuration.
* @param logger - the host's logger.
* @param where - a short label naming the caller, for the log line.
* @returns the pass result, or `undefined` when the pass threw.
*/
function safeRepair(session, options, logger, where) {
	try {
		return repairSessionSurface(session, options);
	} catch (error) {
		logger.warn(`dsh-healer: ${where}: the projection pass threw (${error instanceof Error ? error.message : String(error)}); the history is left unchanged`);
		return;
	}
}
/**
* Install the healer with explicitly supplied dependencies.
*
* Separated from `apply` so the whole plugin can be exercised with a fake
* prototype and marker port, and so the seam-identity assertion is testable
* without a second copy of the harness.
*/
async function applyWith(rawConfig, deps, rules = DEFAULT_RULES) {
	const logger = deps.logger ?? silentLogger;
	const config = deps.config ?? resolveConfig(rawConfig);
	const options = deps.options ?? healerOptions(config);
	if (config.strictRuleIds) {
		const unknown = unknownRuleIds(rules, options);
		if (unknown.length > 0) throw new ConfigError(`dsh-healer: config.rules names unknown rule id(s): ${unknown.join(", ")}. Known rules: ${rules.map((rule) => rule.id).join(", ")}`);
	}
	let currentMode = config.mode;
	if (currentMode === "off") {
		logger.info("dsh-healer: mode \"off\" — no patch installed");
		return {
			get mode() {
				return currentMode;
			},
			setMode(m) {
				currentMode = m;
			},
			dispose() {}
		};
	}
	const markers = deps.markers ?? await createMarkerPort();
	const target = deps.runtimePrototype ?? await resolveRuntimePrototype();
	const healer = createHealer(rules, options);
	const handle = install(target, (messages) => {
		if (currentMode === "check") {
			report(healer.check(messages), config, logger);
			return { messages };
		}
		const result = healer.heal(messages);
		report(result.findings, config, logger);
		return { messages: result.messages };
	}, markers, () => currentMode, config.reviewerRetry ? {
		purposes: [AUTO_REVIEW_PURPOSE],
		limits: DEFAULT_REVIEWER_RETRY_LIMITS,
		enabled: () => currentMode === "fail-safe" || currentMode === "heal",
		onRetry: ({ attempt, code, delayMs }) => {
			logger.warn(`dsh-healer: retrying the auto-review reviewer after ${code} (attempt ${attempt}, ${delayMs} ms backoff)`);
		}
	} : void 0);
	handle.setMode = (next) => {
		currentMode = next;
	};
	logger.info(`dsh-healer: installed (mode=${config.mode}, rules=${enabledRuleIds(rules, options).join(", ") || "none"})`);
	return handle;
}
/**
* Whether `ancestor` is `prototype` itself or one of its prototypes.
*
* Used for the marker-bridge guard, where the live service may be an instance of
* a subclass: patching the subclass's method while marking through the base
* module is correct, because both live in the same module instance and share the
* identity set.
*/
function isPrototypeAncestorOf(ancestor, prototype) {
	let current = prototype;
	while (current !== null) {
		if (current === ancestor) return true;
		current = Object.getPrototypeOf(current);
	}
	return false;
}
/**
* Cordis entry point.
*
* `apply` installs the patch once and returns its disposer, so disabling the
* plugin is a true revert rather than a permanent behavioural change.
*/
async function apply(ctx, rawConfig, deps = {}) {
	const context = ctx;
	const service = context.get?.("llm");
	const runtimePrototype = await resolveRuntimePrototype(service);
	if (service !== void 0) assertSeamIdentity(service, runtimePrototype);
	const logger = context.logger ?? silentLogger;
	/**
	* Subscribe to a host event, or warn and continue when the host refuses.
	*
	* A listener that cannot be registered must not take the patches down with it:
	* the seam and the assembler patch are already installed by this point, and a
	* leaked patch would keep healing requests for a plugin the host reported as
	* failed.
	*/
	const tryOn = (event, listener) => {
		try {
			return context.on(event, listener);
		} catch (error) {
			logger.warn(`dsh-healer: could not subscribe to "${event}" (${error instanceof Error ? error.message : String(error)}); that path is inactive`);
			return;
		}
	};
	let liveConfig = resolveConfig(rawConfig);
	const liveOptions = { rules: liveConfig.rules };
	let markers = deps.markers;
	if (markers === void 0 && service !== void 0 && liveConfig.mode !== "off") {
		markers = await createMarkerPort();
		const bridgePrototype = await markerRuntimePrototype();
		if (bridgePrototype === null || typeof bridgePrototype !== "object" || !isPrototypeAncestorOf(bridgePrototype, runtimePrototype)) logger.warn("dsh-healer: the marker bridge resolved a different @deepseek-ai/dsh-llm than the live runtime, so a request rewritten in \"heal\" mode may lose its agent-loop marker. Reactive recovery and /heal are unaffected. This usually means the host did not export NODE_PATH, or two copies of the package are installed.");
	}
	const handle = await applyWith(rawConfig, {
		runtimePrototype,
		logger,
		markers,
		config: liveConfig,
		options: liveOptions
	});
	let assemblerTarget;
	if (liveConfig.mode !== "off") {
		if (deps.assemblerPrototype !== void 0) assemblerTarget = deps.assemblerPrototype;
		else try {
			const BlockAssembler = (await loadLlmModule()).BlockAssembler;
			if (typeof BlockAssembler === "function") assemblerTarget = BlockAssembler.prototype;
			else logger.warn("dsh-healer: the resolved @deepseek-ai/dsh-llm does not export BlockAssembler, so the cause-level patch was not installed; the seam patch still repairs the outbound request");
		} catch (error) {
			logger.warn(`dsh-healer: could not resolve BlockAssembler (${error instanceof Error ? error.message : String(error)}); the cause-level patch was not installed and the seam patch still repairs the outbound request`);
		}
	}
	let assemblerHandle;
	/** Whether a mode wants the cause-level patch installed. */
	const wantsAssembler = (mode) => mode !== "off" && mode !== "check";
	/**
	* Install or remove the cause-level patch so it matches `mode`.
	*
	* Called at boot and again on every live settings change: a mode switch to
	* `off` or `check` must stop dropping blocks, and a switch back must resume.
	* Without this the patch outlived the mode that justified it.
	*/
	const syncAssembler = (mode) => {
		if (wantsAssembler(mode) && assemblerHandle === void 0 && assemblerTarget !== void 0) try {
			assemblerHandle = installAssemblerPatch(assemblerTarget);
		} catch (error) {
			logger.warn(`dsh-healer: could not install the assembler patch (${error instanceof Error ? error.message : String(error)}); the seam patch still repairs the outbound request`);
		}
		else if (!wantsAssembler(mode) && assemblerHandle !== void 0) {
			assemblerHandle.dispose();
			assemblerHandle = void 0;
		}
	};
	syncAssembler(liveConfig.mode);
	let reactiveHookRegistered = false;
	const armedRules = () => enabledRuleIds(DEFAULT_RULES, liveOptions);
	/**
	* The mode `/heal auto on` restores.
	*
	* The configured mode, not a hard-coded default, so `auto off` followed by
	* `auto on` returns to the operator's own setting. `off` and `check` cannot be
	* "armed" — they do not recover — so those fall back to the default.
	*/
	const armMode = () => {
		const configured = liveConfig.mode;
		return configured === "heal" || configured === "fail-safe" ? configured : "fail-safe";
	};
	const controller = {
		getMode: () => handle.mode,
		setMode: (m) => {
			handle.setMode?.(m);
			syncAssembler(m);
			logger.info(`dsh-healer: mode changed to "${m}" via /heal command`);
		},
		activeRules: () => armedRules(),
		healOptions: () => liveOptions,
		armMode,
		diagnose: (session) => ({
			mode: handle.mode,
			rules: armedRules(),
			patched: runtimePrototype[PATCH_MARKER] !== void 0,
			assembler: assemblerHandle !== void 0,
			reactiveHook: reactiveHookRegistered,
			projectionHook: unregisterProjectionHook !== void 0,
			projection: projectionAvailable(session),
			reviewerRetry: liveConfig.reviewerRetry && (handle.mode === "fail-safe" || handle.mode === "heal")
		})
	};
	let unregisterCommand;
	const tryRegister = (registry) => {
		if (registry && typeof registry.register === "function") try {
			unregisterCommand = registerHealCommand(registry, controller) ?? void 0;
		} catch (error) {
			logger.warn(`dsh-healer: could not register /heal (${error instanceof Error ? error.message : String(error)}); automatic recovery is unaffected`);
		}
	};
	const directCommands = context.get?.("commands");
	if (directCommands) tryRegister(directCommands);
	else if (typeof context.inject === "function") context.inject(["commands"], (commandCtx) => {
		const cmdService = commandCtx.commands ?? commandCtx.get?.("commands");
		tryRegister(cmdService);
	});
	else logger.info("dsh-healer: this host has no commands service; /heal is unavailable");
	let unregisterErrorHook;
	if (typeof context.on === "function") {
		unregisterErrorHook = tryOn("agent/request-error", async ({ agent, failure, signal }, next) => {
			if (signal?.aborted) return next();
			const mode = controller.getMode();
			if (mode !== "fail-safe" && mode !== "heal") return next();
			if (!isRecoverableError(failure)) return next();
			const session = agent?.session;
			if (session === void 0) return next();
			const repair = safeRepair(session, liveOptions, logger, "post-failure hook");
			if (repair === void 0) return next();
			reportSurfaceRepair(repair, logger, "post-failure hook");
			if (repair.projected === 0) return next();
			return { kind: "retry" };
		});
		reactiveHookRegistered = true;
	} else logger.warn("dsh-healer: the host context exposes no event bus, so the reactive \"agent/request-error\" hook was NOT registered; fail-safe recovery is inactive in this host (only /heal and proactive mode can repair history here)");
	let unregisterProjectionHook;
	if (typeof context.on === "function") unregisterProjectionHook = tryOn("agent/pre-step", async ({ agent, signal }, next) => {
		if (signal?.aborted) return next();
		if (controller.getMode() !== "heal") return next();
		const session = agent?.session;
		if (session === void 0) return next();
		const repair = safeRepair(session, liveOptions, logger, "pre-step hook");
		if (repair !== void 0) reportSurfaceRepair(repair, logger, "pre-step hook");
		return next();
	});
	let unregisterVolatile;
	const bootedOff = liveConfig.mode === "off";
	if (typeof context.on === "function") unregisterVolatile = tryOn("loader/volatile-update", () => {
		let next;
		try {
			next = resolveConfig(rawConfig);
		} catch (error) {
			logger.warn(`dsh-healer: ignoring an invalid live settings update (${error instanceof Error ? error.message : String(error)}); the previous configuration stays in effect`);
			return;
		}
		liveConfig = next;
		liveOptions.rules = next.rules;
		if (!bootedOff) handle.setMode?.(next.mode);
		syncAssembler(next.mode);
		logger.info(`dsh-healer: settings reloaded (mode=${bootedOff ? "off" : next.mode}, rules=${enabledRuleIds(DEFAULT_RULES, liveOptions).join(", ") || "none"})`);
		if (bootedOff && next.mode !== "off") logger.warn("dsh-healer: this host booted with mode \"off\", so no seam patch exists to arm; restart DSH with a mode that recovers to apply the new setting");
	});
	const patchDisposer = toDisposer(handle);
	const combinedDisposer = (() => {
		patchDisposer();
		assemblerHandle?.dispose();
		if (typeof unregisterCommand === "function") unregisterCommand();
		if (typeof unregisterErrorHook === "function") unregisterErrorHook();
		if (typeof unregisterProjectionHook === "function") unregisterProjectionHook();
		if (typeof unregisterVolatile === "function") unregisterVolatile();
	});
	combinedDisposer.dispose = () => combinedDisposer();
	return combinedDisposer;
}
export { Config, apply, applyWith, inject, name };
