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

import { Config, ConfigError, healerOptions, resolveConfig } from './config.ts';
import type { HealConfig, HealMode } from './config.ts';
import { registerHealCommand, repairSessionSurface, projectionAvailable } from './command.ts';
import type { CommandController, CommandsRegistryLike, SurfaceRepair } from './command.ts';
import { installAssemblerPatch } from './assembler.ts';
import type { AssemblerPatchHandle, AssemblerTarget } from './assembler.ts';
import { createHealer, enabledRuleIds, unknownRuleIds } from './engine.ts';
import type { Healer } from './engine.ts';
import { createMarkerPort, markerRuntimePrototype } from './markers.ts';
import { PATCH_MARKER, assertSeamIdentity, install, isRecoverableError } from './patch.ts';
import type { MarkerPort, PatchHandle, PatchTarget } from './patch.ts';
import { loadLlmModule } from './resolve-harness.ts';
import { AUTO_REVIEW_PURPOSE, DEFAULT_REVIEWER_RETRY_LIMITS } from './reviewer-retry.ts';
import type { ReviewerRetryPolicy } from './reviewer-retry.ts';
import { DEFAULT_RULES } from './rules/index.ts';
import type { HealableSession, HealerOptions, MessageLike, Rule, RuleConfig } from './types.ts';

/** Cordis plugin name used by loader diagnostics. */
export const name = 'dsh-healer';

/** The service this plugin needs before it can install its patch. */
export const inject = ['llm'];

/** Formal Cordis Config schema exported for DSH settings editor. */
export { Config };

/**
 * A disposer in the shape cordis expects.
 *
 * Cordis treats a plugin's return value as an effect: a **function** is called
 * to tear the plugin down, while a bare object is rejected with
 * `TypeError: Invalid effect`. It is callable *and* carries `dispose()` so both
 * idioms work.
 */
export interface Disposer {
  (): void;
  dispose(): void;
}

/** Wrap a patch handle as a cordis-shaped disposer. */
function toDisposer(handle: PatchHandle): Disposer {
  const disposer = (() => handle.dispose()) as Disposer;
  disposer.dispose = () => handle.dispose();
  return disposer;
}

/** A minimal logger surface, matching what a cordis context provides. */
export interface LoggerLike {
  info(message: string): void;
  warn(message: string): void;
}

/**
 * The `agent/request-error` payload this plugin reads.
 *
 * A structural subset on purpose: the waterfall also passes `turn`, `step`,
 * `provider` and `retryPolicy`, none of which this hook needs. Declaring only
 * what it reads keeps the hook independent of the harness's event type.
 */
interface RequestErrorPayload {
  readonly agent?: { readonly session?: HealableSession };
  readonly failure?: unknown;
  readonly signal?: { readonly aborted?: boolean };
}

/**
 * The `agent/pre-step` payload this plugin reads.
 *
 * `agentEvents` fuses `agent` into every agent-subject payload
 * (`dsh-agent/lib/index.js`, `fused(payload)`), so the session is reachable here
 * even though the loop's own fields are `messages`, `turn`, `step`, `signal` and
 * `modelSelection`.
 */
interface PreStepPayload {
  readonly agent?: { readonly session?: HealableSession };
  readonly signal?: { readonly aborted?: boolean };
}

/** Everything `applyWith` needs, so it can be driven without the real harness. */
export interface Deps {
  /** Marker port. Loaded from the harness when omitted. */
  readonly markers?: MarkerPort;
  /** The prototype to patch. Resolved from the harness when omitted. */
  readonly runtimePrototype?: PatchTarget;
  /** Diagnostics sink. Silent when omitted. */
  readonly logger?: LoggerLike;
  /**
   * A configuration `apply` already resolved.
   *
   * Supplied so the host entry point resolves settings once and every consumer —
   * the seam, the hook, `/heal` — reads the same resolution instead of three
   * independent ones that happen to agree today.
   */
  readonly config?: HealConfig;
  /**
   * A **mutable** holder for the rule options, read on every pass.
   *
   * `apply` keeps the reference and rewrites `rules` in place when the host
   * reports a live settings change, so the seam and `/heal` pick up a new rule
   * set without a restart. The engine reads `options.rules[id]` per pass rather
   * than caching it, which is what makes the mutation observable.
   */
  readonly options?: HealerOptions;
}

/**
 * Used when the host supplies no logger.
 *
 * Deliberately silent: a library module must not assume `console` exists, and
 * findings are already surfaced through the `onFindings` policy. A host that
 * wants the lines passes its own logger.
 */
const silentLogger: LoggerLike = {
  info: () => {},
  warn: () => {},
};

/**
 * Resolve the `LlmRuntime` prototype from the harness.
 *
 * When the live service is present, its prototype chain holds the exact
 * `LlmRuntime` class running in the host. Otherwise, delegates to
 * `resolve-harness`.
 */
async function resolveRuntimePrototype(service?: unknown): Promise<PatchTarget> {
  if (service !== undefined && typeof service === 'object' && service !== null) {
    let current: object | null = Object.getPrototypeOf(service) as object | null;
    while (current !== null && current !== Object.prototype) {
      if (typeof (current as PatchTarget).streamWithRegistration === 'function') {
        return current as PatchTarget;
      }
      current = Object.getPrototypeOf(current) as object | null;
    }
  }

  const { loadLlmModule } = await import('./resolve-harness.ts');
  const loaded = await loadLlmModule();
  const runtime = (loaded.LlmRuntime ?? loaded.default) as { prototype?: PatchTarget } | undefined;
  if (runtime === undefined || runtime.prototype === undefined) {
    throw new Error(
      'dsh-healer: the resolved @deepseek-ai/dsh-llm does not export LlmRuntime (named or default). ' +
        'The DSH version may have changed; refusing to install a patch that would silently no-op.',
    );
  }
  return runtime.prototype;
}

/** Apply one pass's findings to the configured sink. */
function report(
  findings: readonly {
    ruleId: string;
    reason: string;
    messageIndex: number;
    blockIndex?: number;
  }[],
  config: HealConfig,
  logger: LoggerLike,
): void {
  if (findings.length === 0) return;
  if (config.onFindings === 'throw') {
    const detail = findings
      .map(
        (finding) =>
          `${finding.ruleId} at message ${finding.messageIndex}` +
          (finding.blockIndex === undefined ? '' : ` block ${finding.blockIndex}`) +
          `: ${finding.reason}`,
      )
      .join('; ');
    throw new Error(`dsh-healer: ${findings.length} malformed block(s) detected (${detail})`);
  }
  if (config.onFindings === 'log') {
    for (const finding of findings) {
      logger.warn(
        `dsh-healer: ${finding.ruleId} message ${finding.messageIndex}` +
          (finding.blockIndex === undefined ? '' : ` block ${finding.blockIndex}`) +
          `: ${finding.reason}`,
      );
    }
  }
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
function reportSurfaceRepair(repair: SurfaceRepair, logger: LoggerLike, where: string): void {
  if (repair.unaligned > 0) {
    logger.warn(
      `dsh-healer: ${where}: ${repair.unaligned} repair(s) could not be aligned with the session ` +
        'surface and were not written; the history is left unchanged rather than written ' +
        'onto the wrong sequence',
    );
  }
  if (repair.unprojectable > 0) {
    logger.warn(
      `dsh-healer: ${where}: ${repair.unprojectable} defective message(s) cannot be projected in ` +
        'memory (a whole-message drop needs a surface rewrite, which this plugin does not ' +
        'perform), so history is only partially repaired',
    );
  }
  if (repair.projected > 0) {
    logger.info(
      `dsh-healer: ${where}: projected ${repair.projected} repaired message(s) in memory`,
    );
  }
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
function safeRepair(
  session: unknown,
  options: HealerOptions,
  logger: LoggerLike,
  where: string,
): SurfaceRepair | undefined {
  try {
    return repairSessionSurface(session, options);
  } catch (error) {
    logger.warn(
      `dsh-healer: ${where}: the projection pass threw (${
        error instanceof Error ? error.message : String(error)
      }); the history is left unchanged`,
    );
    return undefined;
  }
}

/**
 * Install the healer with explicitly supplied dependencies.
 *
 * Separated from `apply` so the whole plugin can be exercised with a fake
 * prototype and marker port, and so the seam-identity assertion is testable
 * without a second copy of the harness.
 */
export async function applyWith(
  rawConfig: unknown,
  deps: Deps,
  rules: readonly Rule[] = DEFAULT_RULES,
): Promise<PatchHandle> {
  const logger = deps.logger ?? silentLogger;
  const config = deps.config ?? resolveConfig(rawConfig);
  const options = deps.options ?? healerOptions(config);

  // Configuration is validated against the registered rules before anything is
  // installed: a typo must fail here, not silently disable a protection.
  if (config.strictRuleIds) {
    const unknown = unknownRuleIds(rules, options);
    if (unknown.length > 0) {
      throw new ConfigError(
        `dsh-healer: config.rules names unknown rule id(s): ${unknown.join(', ')}. ` +
          `Known rules: ${rules.map((rule) => rule.id).join(', ')}`,
      );
    }
  }

  let currentMode: HealMode = config.mode;

  if (currentMode === 'off') {
    logger.info('dsh-healer: mode "off" — no patch installed');
    // Carries `mode` like every other handle, so a caller can tell "nothing was
    // installed" from "something was installed in some other mode".
    return {
      get mode() {
        return currentMode;
      },
      setMode(m: string) {
        currentMode = m as HealMode;
      },
      dispose() {},
    };
  }

  const markers = deps.markers ?? (await createMarkerPort());
  const target = deps.runtimePrototype ?? (await resolveRuntimePrototype());

  const healer: Healer = createHealer(rules, options);

  /**
   * The reviewer-retry policy.
   *
   * `enabled` reads the live mode, not the boot mode: `/heal auto off` must stop
   * every automatic path, this one included, and `auto on` must rearm them. The
   * retry is part of automatic recovery, so `check` (audit only) and `off`
   * (disabled) do not get it — a mode an operator picks to *look* must not
   * quietly perform network work.
   */
  const reviewerRetry: ReviewerRetryPolicy | undefined = config.reviewerRetry
    ? {
        purposes: [AUTO_REVIEW_PURPOSE],
        limits: DEFAULT_REVIEWER_RETRY_LIMITS,
        enabled: () => currentMode === 'fail-safe' || currentMode === 'heal',
        onRetry: ({ attempt, code, delayMs }) => {
          logger.warn(
            `dsh-healer: retrying the auto-review reviewer after ${code} ` +
              `(attempt ${attempt}, ${delayMs} ms backoff)`,
          );
        },
      }
    : undefined;

  const handle = install(
    target,
    (messages: readonly MessageLike[]) => {
      if (currentMode === 'check') {
        // Detection only: report, and hand back the identical list so the
        // outbound request is byte-identical to the unhealed one.
        report(healer.check(messages), config, logger);
        return { messages };
      }
      const result = healer.heal(messages);
      report(result.findings, config, logger);
      return { messages: result.messages };
    },
    markers,
    () => currentMode,
    reviewerRetry,
  );

  // `install` is handed a mode **getter**, and its own `setMode` writes a
  // `dynamicMode` that getter never reads. So the handle's setter has to write
  // the value the getter actually returns — this closure's `currentMode` — or
  // every runtime mode change is discarded. It was: `/heal auto on` and
  // `/heal auto off` printed success and changed nothing, because the seam and
  // the mode gate both read the boot value forever.
  //
  // (The `mode: 'off'` handle above already writes `currentMode` directly; this
  // is the same contract for the installed path.)
  handle.setMode = (next: string) => {
    currentMode = next as HealMode;
  };

  logger.info(
    `dsh-healer: installed (mode=${config.mode}, rules=${
      enabledRuleIds(rules, options).join(', ') || 'none'
    })`,
  );
  return handle;
}

/**
 * Dependencies `apply` accepts so the cordis entry point itself can be driven
 * without a live host. Production passes nothing and the plugin resolves each
 * one from the running harness.
 *
 * Only the marker port is injectable: the prototype and the logger are already
 * derived from the host context, which is the thing under test.
 */
export interface ApplyDeps {
  /** Marker port. Loaded from the harness when omitted. */
  readonly markers?: MarkerPort;
  /**
   * The `BlockAssembler` prototype to patch.
   *
   * Resolved from the harness when omitted. Injected by tests so a unit test
   * never patches the real class in the shared process.
   */
  readonly assemblerPrototype?: AssemblerTarget;
}

/**
 * Whether `ancestor` is `prototype` itself or one of its prototypes.
 *
 * Used for the marker-bridge guard, where the live service may be an instance of
 * a subclass: patching the subclass's method while marking through the base
 * module is correct, because both live in the same module instance and share the
 * identity set.
 */
function isPrototypeAncestorOf(ancestor: object, prototype: object): boolean {
  let current: object | null = prototype;
  while (current !== null) {
    if (current === ancestor) return true;
    current = Object.getPrototypeOf(current) as object | null;
  }
  return false;
}

/**
 * Cordis entry point.
 *
 * `apply` installs the patch once and returns its disposer, so disabling the
 * plugin is a true revert rather than a permanent behavioural change.
 */
export async function apply(
  ctx: unknown,
  rawConfig?: unknown,
  deps: ApplyDeps = {},
): Promise<Disposer> {
  const context = ctx as {
    get?: (name: string) => unknown;
    logger?: LoggerLike;
    effect?: (execute: () => Generator<unknown, void, void>, label?: string) => () => void;
  };
  const service = context.get?.('llm');

  // Resolve the prototype once and hand it to `applyWith`. If the live service
  // is provided, we derive its prototype directly so we target the exact
  // running class.
  const runtimePrototype = await resolveRuntimePrototype(service);

  // Check identity **before** installing. The patch is only useful if the live
  // service inherits from the prototype we resolved; a duplicated dsh-llm copy
  // would make it a no-op. Checking first means a rejected load leaves the seam
  // untouched rather than installing and then failing.
  if (service !== undefined) {
    assertSeamIdentity(service, runtimePrototype);
  }

  const logger = context.logger ?? silentLogger;

  /**
   * Subscribe to a host event, or warn and continue when the host refuses.
   *
   * A listener that cannot be registered must not take the patches down with it:
   * the seam and the assembler patch are already installed by this point, and a
   * leaked patch would keep healing requests for a plugin the host reported as
   * failed.
   */
  const tryOn = (event: string, listener: unknown): (() => void) | undefined => {
    try {
      return (context as { on: (e: string, cb: unknown) => () => void }).on(event, listener);
    } catch (error) {
      logger.warn(
        `dsh-healer: could not subscribe to "${event}" (${
          error instanceof Error ? error.message : String(error)
        }); that path is inactive`,
      );
      return undefined;
    }
  };

  let liveConfig = resolveConfig(rawConfig);

  // The seam's healer closes over this object and the engine reads `.rules` on
  // every pass, so rewriting the field in place is what lets a live settings
  // change reach a running plugin. Without it the card's switches (and its mode
  // control) only applied after a restart, because every `Config` field is
  // `.volatile()` and `apply` read them exactly once.
  //
  // Typed mutably rather than as `HealerOptions`, whose `rules` is `readonly`;
  // it is still assignable everywhere a `HealerOptions` is expected.
  const liveOptions: { rules?: Readonly<Record<string, RuleConfig>> } = {
    rules: liveConfig.rules,
  };

  // The marker bridge should reach the same module the live runtime was built
  // from, and a mismatch is reported rather than fatal.
  //
  // `assertSeamIdentity` above cannot see this: with a live service the prototype
  // is derived from that service, while the marker functions are *imported*. A
  // second copy of `@deepseek-ai/dsh-llm` would then mark repaired requests in a
  // `WeakSet` nothing reads — silent, because the marker is pure identity. A
  // `link:` install makes that reachable (the checkout carries its own dev copy),
  // and only the host's `NODE_PATH` keeps the bridge on the runtime's copy.
  //
  // It stays a warning, not a refusal, because the marker is used only when the
  // seam *rewrites* a request (`heal` mode). Reactive recovery and `/heal` do not
  // use it, and a host may legitimately wrap the `llm` service in a decorator
  // whose prototype is unrelated to `LlmRuntime` — throwing there would trade a
  // degraded marker for no recovery at all.
  let markers = deps.markers;
  if (markers === undefined && service !== undefined && liveConfig.mode !== 'off') {
    markers = await createMarkerPort();
    const bridgePrototype = await markerRuntimePrototype();
    if (
      bridgePrototype === null ||
      typeof bridgePrototype !== 'object' ||
      !isPrototypeAncestorOf(bridgePrototype, runtimePrototype)
    ) {
      logger.warn(
        'dsh-healer: the marker bridge resolved a different @deepseek-ai/dsh-llm than the live ' +
          'runtime, so a request rewritten in "heal" mode may lose its agent-loop marker. ' +
          'Reactive recovery and /heal are unaffected. This usually means the host did not ' +
          'export NODE_PATH, or two copies of the package are installed.',
      );
    }
  }

  // `applyWith` is async, so the handle cannot be created inside a synchronous
  // generator: await it first, then register the teardown.
  const handle = await applyWith(rawConfig, {
    runtimePrototype,
    logger,
    markers,
    config: liveConfig,
    options: liveOptions,
  });

  // The cause-level patch: stop `BlockAssembler` fabricating an unnamed tool
  // call. This is prevention, not repair — a block that is never fabricated
  // never needs a repair, and the cascade that follows it (a stranded tool
  // result needing a whole-message drop) never starts.
  //
  // The target is resolved once, at boot, because `loadLlmModule` is async and
  // the live-settings handler is not. Whether the patch is *installed* follows
  // the mode: `check` is audit-only and `off` is disabled, so neither may drop a
  // block — dropping one is a repair, and the one mode an operator picks to
  // *look* must not mutate anything.
  let assemblerTarget: AssemblerTarget | undefined;
  if (liveConfig.mode !== 'off') {
    if (deps.assemblerPrototype !== undefined) {
      assemblerTarget = deps.assemblerPrototype;
    } else {
      try {
        const loaded = await loadLlmModule();
        const BlockAssembler: unknown = loaded.BlockAssembler;
        if (typeof BlockAssembler === 'function') {
          assemblerTarget = (BlockAssembler as { prototype: AssemblerTarget }).prototype;
        } else {
          logger.warn(
            'dsh-healer: the resolved @deepseek-ai/dsh-llm does not export BlockAssembler, so the ' +
              'cause-level patch was not installed; the seam patch still repairs the outbound request',
          );
        }
      } catch (error) {
        logger.warn(
          `dsh-healer: could not resolve BlockAssembler (${
            error instanceof Error ? error.message : String(error)
          }); the cause-level patch was not installed and the seam patch still repairs the outbound request`,
        );
      }
    }
  }

  let assemblerHandle: AssemblerPatchHandle | undefined;

  /** Whether a mode wants the cause-level patch installed. */
  const wantsAssembler = (mode: HealMode): boolean => mode !== 'off' && mode !== 'check';

  /**
   * Install or remove the cause-level patch so it matches `mode`.
   *
   * Called at boot and again on every live settings change: a mode switch to
   * `off` or `check` must stop dropping blocks, and a switch back must resume.
   * Without this the patch outlived the mode that justified it.
   */
  const syncAssembler = (mode: HealMode): void => {
    if (wantsAssembler(mode) && assemblerHandle === undefined && assemblerTarget !== undefined) {
      try {
        assemblerHandle = installAssemblerPatch(assemblerTarget);
      } catch (error) {
        logger.warn(
          `dsh-healer: could not install the assembler patch (${
            error instanceof Error ? error.message : String(error)
          }); the seam patch still repairs the outbound request`,
        );
      }
    } else if (!wantsAssembler(mode) && assemblerHandle !== undefined) {
      assemblerHandle.dispose();
      assemblerHandle = undefined;
    }
  };

  syncAssembler(liveConfig.mode);

  // Live wiring, for `/heal doctor`. Each flag records a step that `apply` can
  // *fail to reach* without throwing — no event bus, or a `mode: off` boot — so a
  // report is the only way to tell a working install from one that is present and
  // inert.
  let reactiveHookRegistered = false;

  // Provide user-facing `/heal` slash command when the commands service is composed.
  // Resolve the rule configuration **once** and hand the same object to every
  // consumer: the outbound seam, the reactive hook, `/heal`, and the settings
  // diagnostics. Before this, the reactive repair built its healer from
  // `DEFAULT_RULES` with no options, so a rule the operator disabled still fired
  // when a request was rejected — the two auto-repair paths disagreed about the
  // configuration they were meant to share.
  const armedRules = (): readonly string[] => enabledRuleIds(DEFAULT_RULES, liveOptions);

  /**
   * The mode `/heal auto on` restores.
   *
   * The configured mode, not a hard-coded default, so `auto off` followed by
   * `auto on` returns to the operator's own setting. `off` and `check` cannot be
   * "armed" — they do not recover — so those fall back to the default.
   */
  const armMode = (): HealMode => {
    const configured = liveConfig.mode;
    return configured === 'heal' || configured === 'fail-safe' ? configured : 'fail-safe';
  };

  const controller: CommandController = {
    getMode: () => handle.mode as HealMode,
    setMode: (m) => {
      handle.setMode?.(m);
      // The cause-level patch follows the mode here too: `/heal auto on` from a
      // `check` boot must start dropping blocks, and `auto off` must stop.
      syncAssembler(m);
      logger.info(`dsh-healer: mode changed to "${m}" via /heal command`);
    },
    activeRules: () => armedRules(),
    healOptions: () => liveOptions,
    armMode,
    diagnose: (session) => ({
      mode: handle.mode as HealMode,
      rules: armedRules(),
      patched: runtimePrototype[PATCH_MARKER] !== undefined,
      assembler: assemblerHandle !== undefined,
      reactiveHook: reactiveHookRegistered,
      projectionHook: unregisterProjectionHook !== undefined,
      projection: projectionAvailable(session),
      // Reporting the *effective* state, not the configured one: a
      // `reviewerRetry: true` boot in `check` or `off` mode does not retry.
      reviewerRetry:
        liveConfig.reviewerRetry && (handle.mode === 'fail-safe' || handle.mode === 'heal'),
    }),
  };

  let unregisterCommand: (() => void) | void;
  const tryRegister = (registry: unknown) => {
    if (registry && typeof (registry as { register?: unknown }).register === 'function') {
      try {
        unregisterCommand =
          registerHealCommand(registry as CommandsRegistryLike, controller) ?? undefined;
      } catch (error) {
        // `/heal` is a convenience, not a repair path. A registry that refuses
        // the command must not take the patches down with it.
        logger.warn(
          `dsh-healer: could not register /heal (${
            error instanceof Error ? error.message : String(error)
          }); automatic recovery is unaffected`,
        );
      }
    }
  };

  const directCommands = context.get?.('commands');
  if (directCommands) {
    tryRegister(directCommands);
  } else if (typeof (context as { inject?: unknown }).inject === 'function') {
    (context as { inject: (deps: string[], cb: (c: unknown) => void) => void }).inject(
      ['commands'],
      (commandCtx: unknown) => {
        const cmdService =
          (commandCtx as { commands?: unknown; get?: (k: string) => unknown }).commands ??
          (commandCtx as { get?: (k: string) => unknown }).get?.('commands');
        tryRegister(cmdService);
      },
    );
  } else {
    logger.info('dsh-healer: this host has no commands service; /heal is unavailable');
  }

  // The native post-failure hook.
  //
  // `dsh-agent-loop` dispatches `agent/request-error` when a model request fails,
  // and retries the step when a listener returns `{ kind: 'retry' }`. That is the
  // whole recovery path: repair the session's projected messages in memory, then
  // let the loop re-derive the request. The durable log is never rewritten, so
  // sequence numbers and the GUI projection cache stay in sync.
  let unregisterErrorHook: (() => void) | void;
  if (typeof (context as { on?: unknown }).on === 'function') {
    const errorListener = tryOn(
      'agent/request-error',
      async ({ agent, failure, signal }: RequestErrorPayload, next: () => Promise<unknown>) => {
        if (signal?.aborted) return next();
        // Only the modes that promise automatic recovery may rewrite the
        // projection and retry. `off` is disabled, and `check` is documented as
        // audit-only: repairing there would make the one mode an operator picks
        // to *look* silently the mode that mutates a live session.
        const mode = controller.getMode();
        if (mode !== 'fail-safe' && mode !== 'heal') return next();
        if (!isRecoverableError(failure)) return next();

        const session = agent?.session;
        if (session === undefined) return next();

        const repair = safeRepair(session, liveOptions, logger, 'post-failure hook');
        if (repair === undefined) return next();
        reportSurfaceRepair(repair, logger, 'post-failure hook');
        // A whole-message drop is not expressible in the projection map, so it is
        // reported rather than retried: a pass that projected nothing would
        // re-send a byte-identical request and be rejected identically. Retrying
        // is only useful once a repaired message actually reaches the provider.
        if (repair.projected === 0) return next();
        return { kind: 'retry' };
      },
    );
    unregisterErrorHook = errorListener;
    reactiveHookRegistered = true;
  } else {
    // A host with no event bus cannot dispatch `agent/request-error`, so in the
    // default mode this plugin would install a pass-through patch and repair
    // nothing — the exact "looks healthy, does nothing" failure the seam guards
    // exist to prevent. Say so instead of staying quiet.
    logger.warn(
      'dsh-healer: the host context exposes no event bus, so the reactive ' +
        '"agent/request-error" hook was NOT registered; fail-safe recovery is inactive in this ' +
        'host (only /heal and proactive mode can repair history here)',
    );
  }

  // The proactive projection hook.
  //
  // `agent/pre-step` runs before every step's request is derived, and
  // `dsh-agent-loop` builds that request from `session.deriveMessages()` — which
  // applies the session's message projection (`dsh-session`'s
  // `deriveEventMessage` returns the projected message when one exists). Repairing
  // the projection here therefore makes the request valid **by construction**,
  // which is what lets the seam patch stop being the primary healing path.
  //
  // Only `heal` mode is proactive. `fail-safe` is the reactive mode by contract,
  // `check` is audit-only, and `off` installs nothing.
  let unregisterProjectionHook: (() => void) | void;
  if (typeof (context as { on?: unknown }).on === 'function') {
    const projectionListener = tryOn(
      'agent/pre-step',
      async ({ agent, signal }: PreStepPayload, next: () => Promise<unknown>) => {
        if (signal?.aborted) return next();
        if (controller.getMode() !== 'heal') return next();
        const session = agent?.session;
        if (session === undefined) return next();

        const repair = safeRepair(session, liveOptions, logger, 'pre-step hook');
        if (repair !== undefined) reportSurfaceRepair(repair, logger, 'pre-step hook');
        return next();
      },
    );
    unregisterProjectionHook = projectionListener;
  }

  // Live settings changes.
  //
  // Every `Config` field is `.volatile()`, which is the Harness's contract for
  // "this value may change while the plugin runs": the host commits the new value
  // without remounting and dispatches `loader/volatile-update`. Reading the
  // settings once in `apply` therefore made the settings card restart-only, even
  // though both of its repair switches and its mode control are exactly the
  // fields this event is for.
  //
  // A `mode: off` boot installed no patch, so re-arming from the card is
  // impossible — say so rather than accepting the edit silently.
  let unregisterVolatile: (() => void) | void;
  const bootedOff = liveConfig.mode === 'off';
  if (typeof (context as { on?: unknown }).on === 'function') {
    unregisterVolatile = tryOn('loader/volatile-update', () => {
      let next: HealConfig;
      try {
        // Re-resolving the same raw object re-reads every volatile field: the
        // values live behind `.get()`, not in the object captured at mount.
        next = resolveConfig(rawConfig);
      } catch (error) {
        // The host validates before persisting, so this is a programming error
        // rather than a user mistake; keep the previous configuration running
        // and say what was rejected.
        logger.warn(
          `dsh-healer: ignoring an invalid live settings update (${
            error instanceof Error ? error.message : String(error)
          }); the previous configuration stays in effect`,
        );
        return;
      }
      liveConfig = next;
      liveOptions.rules = next.rules;
      if (!bootedOff) handle.setMode?.(next.mode);
      // The cause-level patch follows the mode too: `off` and `check` must stop
      // dropping blocks, and a switch back must resume. It is independent of the
      // seam, so it is synced even when the host booted with `mode: off`.
      syncAssembler(next.mode);
      logger.info(
        `dsh-healer: settings reloaded (mode=${
          bootedOff ? 'off' : next.mode
        }, rules=${enabledRuleIds(DEFAULT_RULES, liveOptions).join(', ') || 'none'})`,
      );
      if (bootedOff && next.mode !== 'off') {
        logger.warn(
          'dsh-healer: this host booted with mode "off", so no seam patch exists to arm; ' +
            'restart DSH with a mode that recovers to apply the new setting',
        );
      }
    });
  }

  const patchDisposer = toDisposer(handle);
  const combinedDisposer = (() => {
    patchDisposer();
    assemblerHandle?.dispose();
    if (typeof unregisterCommand === 'function') unregisterCommand();
    if (typeof unregisterErrorHook === 'function') unregisterErrorHook();
    if (typeof unregisterProjectionHook === 'function') unregisterProjectionHook();
    if (typeof unregisterVolatile === 'function') unregisterVolatile();
  }) as Disposer;
  combinedDisposer.dispose = () => combinedDisposer();
  return combinedDisposer;
}
