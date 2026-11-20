/**
 * Settings validation.
 *
 * The failure mode this guards is specific: a typo in a rule id would otherwise
 * silently disable a protection the operator believes is on. So unknown ids are
 * an error, not a no-op, and the check runs before anything is installed.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'vite-plus/test';

import { ConfigError, DEFAULT_CONFIG, healerOptions, resolveConfig } from '../src/config.ts';
import { enabledRuleIds } from '../src/engine.ts';
import { DEFAULT_RULES } from '../src/rules/index.ts';

describe('resolveConfig', () => {
  it('returns the defaults for absent settings', () => {
    assert.deepEqual(resolveConfig(undefined), DEFAULT_CONFIG);
    assert.deepEqual(resolveConfig(null), DEFAULT_CONFIG);
  });

  it('accepts a full valid configuration', () => {
    const config = resolveConfig({
      mode: 'check',
      onFindings: 'throw',
      strictRuleIds: false,
      rules: { 'tool-call-name': { enabled: false }, 'tool-call-arguments': { enabled: true } },
    });
    assert.equal(config.mode, 'check');
    assert.equal(config.onFindings, 'throw');
    assert.equal(config.strictRuleIds, false);
    assert.deepEqual(config.rules['tool-call-name'], { enabled: false });
    assert.deepEqual(config.rules['tool-call-arguments'], { enabled: true });
  });

  it('carries per-rule options through untouched', () => {
    const config = resolveConfig({
      rules: { 'some-rule': { enabled: true, options: { maxBytes: 4096 } } },
    });
    assert.deepEqual(config.rules['some-rule'], { enabled: true, options: { maxBytes: 4096 } });
  });

  it('rejects an unknown mode', () => {
    assert.throws(() => resolveConfig({ mode: 'fix' }), ConfigError);
  });

  it('rejects an unknown onFindings action', () => {
    assert.throws(() => resolveConfig({ onFindings: 'explode' }), ConfigError);
  });

  it('rejects a non-boolean strictRuleIds', () => {
    assert.throws(() => resolveConfig({ strictRuleIds: 'yes' }), ConfigError);
  });

  it('rejects a non-object config', () => {
    assert.throws(() => resolveConfig('heal'), ConfigError);
    assert.throws(() => resolveConfig([1, 2]), ConfigError);
  });

  it('rejects a rules entry that is not an object', () => {
    assert.throws(() => resolveConfig({ rules: { 'tool-call-name': true } }), ConfigError);
  });

  it('rejects a rules entry with no enabled flag', () => {
    assert.throws(() => resolveConfig({ rules: { 'tool-call-name': {} } }), ConfigError);
  });

  it('rejects a rules entry with an unknown key', () => {
    assert.throws(
      () => resolveConfig({ rules: { 'tool-call-name': { enabled: true, typo: 1 } } }),
      ConfigError,
    );
  });

  it('produces engine options keyed by rule id', () => {
    const config = resolveConfig({ rules: { 'tool-call-name': { enabled: false } } });
    assert.deepEqual(healerOptions(config), { rules: { 'tool-call-name': { enabled: false } } });
  });
});

describe('resolveConfig · additional guards', () => {
  it('rejects a non-object rules collection', () => {
    assert.throws(() => resolveConfig({ rules: 'tool-call-name' }), ConfigError);
    assert.throws(() => resolveConfig({ rules: ['tool-call-name'] }), ConfigError);
    assert.throws(() => resolveConfig({ rules: 7 }), ConfigError);
  });

  it('accepts an explicitly empty rules collection', () => {
    assert.deepEqual(resolveConfig({ rules: {} }).rules, {});
  });

  it('treats a null config as the defaults', () => {
    assert.deepEqual(resolveConfig(null), DEFAULT_CONFIG);
  });

  it('keeps options alongside enabled', () => {
    const config = resolveConfig({ rules: { r: { enabled: false, options: null } } });
    assert.deepEqual(config.rules.r, { enabled: false, options: null });
  });
});

describe('resolveConfig · legacy rule booleans', () => {
  /**
   * `0.1.0` published these two toggles and rendered them in the settings card,
   * and nothing read them: turning "Clean empty tool names" off left the
   * `tool-call-name` rule running. The card is the only place an operator can see
   * the switch, so an inert switch is worse than a missing one.
   */
  it('folds the published toggles into the rule each one controls', () => {
    const config = resolveConfig({ dropEmptyToolNames: false, dropOrphanedResults: false });
    assert.deepEqual(config.rules['tool-call-name'], { enabled: false });
    assert.deepEqual(config.rules['orphan-tool-result'], { enabled: false });
  });

  it('lets an explicit rules entry win over the legacy toggle', () => {
    const config = resolveConfig({
      dropEmptyToolNames: false,
      rules: { 'tool-call-name': { enabled: true } },
    });
    assert.deepEqual(config.rules['tool-call-name'], { enabled: true });
  });

  it('never pins a rule on: an enabled toggle is inert, not an override', () => {
    // The formal schema carries `.default(true)`, so the host normalises
    // "untouched" to `true`. Folding that into `rules` would freeze today's
    // default into every operator's config.
    assert.deepEqual(resolveConfig({ dropEmptyToolNames: true }).rules, {});
    assert.deepEqual(
      resolveConfig({ dropEmptyToolNames: true, dropOrphanedResults: true }).rules,
      {},
    );
  });

  it('does not change which rules are armed while a toggle is left on', () => {
    const armed = (raw: unknown) =>
      enabledRuleIds(DEFAULT_RULES, healerOptions(resolveConfig(raw)));
    assert.deepEqual(armed({ dropEmptyToolNames: true, dropOrphanedResults: true }), armed({}));
  });

  it('rejects a non-boolean toggle', () => {
    assert.throws(() => resolveConfig({ dropEmptyToolNames: 'no' }), ConfigError);
    assert.throws(() => resolveConfig({ dropOrphanedResults: 0 }), ConfigError);
  });

  it('maps every toggle onto a rule this build ships', () => {
    const config = resolveConfig({ dropEmptyToolNames: false, dropOrphanedResults: false });
    const known = new Set(DEFAULT_RULES.map((rule) => rule.id));
    for (const ruleId of Object.keys(config.rules)) {
      assert.equal(known.has(ruleId), true, `${ruleId} is not a shipped rule id`);
    }
  });
});

describe('resolveConfig · unknown top-level keys', () => {
  it('rejects a misspelt key instead of silently defaulting', () => {
    assert.throws(() => resolveConfig({ modee: 'check' }), ConfigError);
    assert.throws(() => resolveConfig({ mode: 'check', nope: 1 }), ConfigError);
  });

  it('names the offending key and the accepted ones', () => {
    assert.throws(
      () => resolveConfig({ modee: 'check' }),
      (error: unknown) => {
        const message = (error as Error).message;
        return message.includes('modee') && message.includes('mode');
      },
    );
  });
});

describe('resolveConfig · reviewer retry', () => {
  it('defaults on, because it is the layer that keeps a reviewer blip from failing a tool call', () => {
    assert.equal(resolveConfig({}).reviewerRetry, true);
    assert.equal(DEFAULT_CONFIG.reviewerRetry, true);
  });

  it('can be turned off explicitly', () => {
    assert.equal(resolveConfig({ reviewerRetry: false }).reviewerRetry, false);
  });

  it('rejects a non-boolean rather than guessing', () => {
    assert.throws(() => resolveConfig({ reviewerRetry: 'yes' }), ConfigError);
    assert.throws(() => resolveConfig({ reviewerRetry: 1 }), ConfigError);
  });
});
