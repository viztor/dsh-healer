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

import { createRequire } from 'node:module';
import { delimiter } from 'node:path';
import { isRecord } from './narrow.ts';
import type { HealerOptions, RuleConfig } from './types.ts';

// Minimal Schemastery interface
interface SchemasteryLike {
  object(dict: Record<string, unknown>): SchemasteryLike;
  union(choices: readonly unknown[]): SchemasteryLike;
  const(val: unknown): SchemasteryLike;
  string(): SchemasteryLike;
  boolean(): SchemasteryLike;
  default(val: unknown): SchemasteryLike;
  description(text: string): SchemasteryLike;
  volatile(): SchemasteryLike;
}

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
function loadSchemastery(): SchemasteryLike | null {
  const roots = [
    import.meta.url,
    ...(process.env.NODE_PATH ?? '')
      .split(delimiter)
      .filter(Boolean)
      .map((entry) => `${entry}/dsh-healer.cjs`),
  ];
  for (const root of roots) {
    try {
      return createRequire(root)('@deepseek-ai/schemastery') as SchemasteryLike;
    } catch {
      // Try the next root; the last failure means "not installed here".
    }
  }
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
export const Config: unknown = z
  ? z.object({
      mode: z
        .union([z.const('fail-safe'), z.const('heal'), z.const('check'), z.const('off')])
        .default('fail-safe')
        .description(
          "Operating mode: 'fail-safe' (non-intrusive auto-retry on 400 error), 'heal' (proactive sanitization), 'check' (audit only), or 'off' (disabled).",
        )
        .volatile(),
      onFindings: z
        .union([z.const('silent'), z.const('log'), z.const('throw')])
        .default('log')
        .description('What a pass does with what it found: stay quiet, log it, or throw.')
        .volatile(),
      strictRuleIds: z
        .boolean()
        .default(true)
        .description('Reject a configuration that names a rule id this build does not ship.')
        .volatile(),
      dropEmptyToolNames: z
        .boolean()
        .default(true)
        .description(
          'Drop tool calls with an empty name string produced by assembler defects. Alias for the tool-call-name rule.',
        )
        .volatile(),
      dropOrphanedResults: z
        .boolean()
        .default(true)
        .description(
          'Drop orphaned tool results answering calls that were dropped. Alias for the orphan-tool-result rule.',
        )
        .volatile(),
      reviewerRetry: z
        .boolean()
        .default(true)
        .description(
          'Retry a transiently failed auto-review reviewer call instead of failing the tool call. Covers the transport failures the host already retries for the agent loop.',
        )
        .volatile(),
    })
  : undefined;

/** How the plugin behaves on each request. */
export type HealMode = 'off' | 'check' | 'heal' | 'fail-safe';

/** What to do with the findings a pass produced. */
export type FindingAction = 'silent' | 'log' | 'throw';

/** Resolved plugin configuration. */
export interface HealConfig {
  readonly mode: HealMode;
  readonly rules: Readonly<Record<string, RuleConfig>>;
  readonly onFindings: FindingAction;
  readonly strictRuleIds: boolean;
  /**
   * Whether a transiently failed auto-review reviewer call is retried.
   *
   * The reviewer is the one auxiliary call whose failure fails a tool call, and
   * it is the one model call the host has no retry for (see
   * `reviewer-retry.ts`). Defaults on; the operating mode still gates it.
   */
  readonly reviewerRetry: boolean;
}

/** The defaults, which are also the documented behaviour. */
export const DEFAULT_CONFIG: HealConfig = {
  mode: 'fail-safe',
  rules: {},
  onFindings: 'log',
  strictRuleIds: true,
  reviewerRetry: true,
};

const MODES: readonly HealMode[] = ['off', 'check', 'heal', 'fail-safe'];
const ACTIONS: readonly FindingAction[] = ['silent', 'log', 'throw'];

function isHealMode(value: unknown): value is HealMode {
  return typeof value === 'string' && (MODES as readonly string[]).includes(value);
}

function isFindingAction(value: unknown): value is FindingAction {
  return typeof value === 'string' && (ACTIONS as readonly string[]).includes(value);
}

/** Raised for a configuration the plugin refuses to run with. */
export class ConfigError extends Error {
  readonly code = 'INVALID_CONFIG';
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

function unwrapVolatile<T>(value: T): unknown {
  if (
    typeof value === 'object' &&
    value !== null &&
    'get' in value &&
    typeof (value as { get: unknown }).get === 'function'
  ) {
    return (value as { get(): unknown }).get();
  }
  return value;
}

/** Every top-level key this build accepts. */
const CONFIG_KEYS = [
  'mode',
  'onFindings',
  'strictRuleIds',
  'rules',
  'dropEmptyToolNames',
  'dropOrphanedResults',
  'reviewerRetry',
] as const;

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
  dropEmptyToolNames: 'tool-call-name',
  dropOrphanedResults: 'orphan-tool-result',
} as const;

/**
 * Validate and normalise raw settings.
 *
 * Unknown top-level keys and malformed rule entries are rejected rather than
 * ignored, so a mistake surfaces at startup with a precise message. The failure
 * this prevents is the quietest one in the plugin: a typo such as
 * `modee: 'check'` would otherwise leave the default mode in force while the
 * operator believes they armed audit mode.
 */
export function resolveConfig(raw: unknown): HealConfig {
  if (raw === undefined || raw === null) return DEFAULT_CONFIG;
  if (!isRecord(raw)) {
    throw new ConfigError(`dsh-healer: config must be an object, got ${typeof raw}`);
  }

  const unknownKeys = Object.keys(raw).filter(
    (key) => !(CONFIG_KEYS as readonly string[]).includes(key),
  );
  if (unknownKeys.length > 0) {
    throw new ConfigError(
      `dsh-healer: unknown config key(s): ${unknownKeys.join(', ')}. ` +
        `Known keys: ${CONFIG_KEYS.join(', ')}`,
    );
  }

  // Legacy booleans are read with the same unwrapping as every other field, so a
  // schemastery volatile wrapper does not look like a non-boolean.
  const aliasedRules: Record<string, boolean> = {};
  for (const [key, ruleId] of Object.entries(LEGACY_RULE_ALIASES)) {
    const value = unwrapVolatile((raw as Record<string, unknown>)[key]);
    if (value === undefined) continue;
    if (typeof value !== 'boolean') {
      throw new ConfigError(`dsh-healer: config.${key} must be a boolean`);
    }
    aliasedRules[ruleId] = value;
  }

  const rawMode = unwrapVolatile(raw.mode);
  const mode = (rawMode ?? DEFAULT_CONFIG.mode) as HealMode;
  if (!isHealMode(mode)) {
    throw new ConfigError(
      `dsh-healer: config.mode must be one of ${MODES.join(', ')}; got ${JSON.stringify(rawMode)}`,
    );
  }

  const rawOnFindings = unwrapVolatile(raw.onFindings);
  const onFindings = (rawOnFindings ?? DEFAULT_CONFIG.onFindings) as FindingAction;
  if (!isFindingAction(onFindings)) {
    throw new ConfigError(
      `dsh-healer: config.onFindings must be one of ${ACTIONS.join(', ')}; got ${JSON.stringify(rawOnFindings)}`,
    );
  }

  const rawStrict = unwrapVolatile(raw.strictRuleIds);
  const strictRuleIds = (rawStrict ?? DEFAULT_CONFIG.strictRuleIds) as boolean;
  if (typeof strictRuleIds !== 'boolean') {
    throw new ConfigError('dsh-healer: config.strictRuleIds must be a boolean');
  }

  const rawReviewerRetry = unwrapVolatile(raw.reviewerRetry);
  const reviewerRetry = (rawReviewerRetry ?? DEFAULT_CONFIG.reviewerRetry) as boolean;
  if (typeof reviewerRetry !== 'boolean') {
    throw new ConfigError('dsh-healer: config.reviewerRetry must be a boolean');
  }

  const rules: Record<string, RuleConfig> = {};
  const rawRules = unwrapVolatile(raw.rules) ?? {};
  if (!isRecord(rawRules)) {
    throw new ConfigError('dsh-healer: config.rules must be an object keyed by rule id');
  }
  for (const [ruleId, rawValue] of Object.entries(rawRules)) {
    const value = unwrapVolatile(rawValue);
    if (!isRecord(value)) {
      throw new ConfigError(`dsh-healer: config.rules["${ruleId}"] must be an object`);
    }
    const enabled = unwrapVolatile(value.enabled);
    if (typeof enabled !== 'boolean') {
      throw new ConfigError(`dsh-healer: config.rules["${ruleId}"].enabled must be a boolean`);
    }
    const known = Object.keys(value).filter((key) => key !== 'enabled' && key !== 'options');
    if (known.length > 0) {
      throw new ConfigError(
        `dsh-healer: config.rules["${ruleId}"] has unknown key(s): ${known.join(', ')}`,
      );
    }
    rules[ruleId] = {
      enabled,
      ...(value.options === undefined ? {} : { options: unwrapVolatile(value.options) }),
    };
  }

  // Fold the legacy booleans in last, so an explicit `rules` entry — set either
  // here or by a later patch layer — always beats the deprecated control.
  //
  // Only a **disable** folds. Turning one of these switches on asks for exactly
  // what the rule already does by default, while pinning it explicitly would
  // freeze today's default into every operator's config: the formal `Config`
  // schema carries `.default(true)` for both fields, so the host normalises
  // "untouched" into "true" before this function ever sees it, and a later
  // release that flipped a default would silently be overridden by a switch
  // nobody touched. Explicitly arming a rule stays available as
  // `rules.<id>.enabled: true`, which says what it means.
  for (const [ruleId, enabled] of Object.entries(aliasedRules)) {
    if (enabled) continue;
    if (rules[ruleId] === undefined) rules[ruleId] = { enabled: false };
  }

  return { mode, rules, onFindings, strictRuleIds, reviewerRetry };
}

/** The engine options implied by a resolved config. */
export function healerOptions(config: HealConfig): HealerOptions {
  return { rules: config.rules };
}
