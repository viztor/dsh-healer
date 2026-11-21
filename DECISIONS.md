# dsh-healer — technical decisions, evidence, and evaluation

This document reviews [`SPEC.md`](SPEC.md) against the **installed** DSH source
(`0.2.0-rc.2`) and the **real** incident session logs, then evaluates every
technical decision point with alternatives and a decision.

Verification was performed by reading the shipped bundles in the pnpm dlx cache
and the session logs under `~/.dsh/sessions/`. Every claim below carries a
`path:line` citation or a log citation. Claims that could not be verified are
labelled **inference**.

Status: **spec reviewed; design amended.** The corrections in §B and the amended
definition of done in §D are requirements, not suggestions — three of the twelve
corrections fix defects that would otherwise ship.

---

## 0. Verification summary

### 0.1 Seam claims — CONFIRMED

| Spec claim                                                         | Verdict                                                           | Evidence                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------ | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `streamWithRegistration` is the single funnel for both call paths  | **CONFIRMED**                                                     | `dsh-agent-loop/lib/index.js:1072` — `preparedCall?.stream(request) ?? this.loopCtx.llm.stream(request)`; both reach `dsh-llm/lib/index.js:2370`                                                                                                                                                                                                              |
| The waterfall's final callback ignores listener return values      | **CONFIRMED**                                                     | `dsh-llm/lib/index.js:2371` — `() => this.adapterStream(options, prepared)` closes over `options`; `cordis/lib/index.js:317-325` — a listener's return value is the chain's result but cannot substitute `args`                                                                                                                                               |
| Messages are deeply frozen before dispatch                         | **PARTIALLY** — true for the loop paths, **false** for compaction | `dsh-agent-loop/lib/index.js:1263-1268` — `deepFreeze(message)`, `Object.freeze(boundaryMessages)`, `markAgentLoopRequest(Object.freeze({...}))`. But `dsh-compaction-basic/lib/index.js:305-322` builds a plain unfrozen object and passes it to `ctx.llm.stream(options)` at `:323` → see D-4a                                                              |
| `registerAdapter` throws `DUPLICATE_ADAPTER` for an owned provider | **CONFIRMED**                                                     | `dsh-llm/lib/index.js:1863` (in `prepareRoutes`), reached from `registerAdapter` at `:1833`                                                                                                                                                                                                                                                                   |
| `LlmRuntime` is exported named and default                         | **CONFIRMED**                                                     | `dsh-llm/lib/index.js:2390` — `LlmRuntime, LlmRuntime as default`                                                                                                                                                                                                                                                                                             |
| The retry policy excludes `INVALID_REQUEST`                        | **CONFIRMED**                                                     | `dsh-llm/lib/types/retry-policy.js:15-21`; live `policyKey` in the incident log reads `["normal",5,["EMPTY_RESPONSE","RATE_LIMIT","SERVER","TIMEOUT","TRANSPORT"],500,10000,0.1]`                                                                                                                                                                             |
| The prototype patch reaches the live class instance                | **CONFIRMED**                                                     | `createRequire` from the `web` profile root resolves `@deepseek-ai/dsh-llm` to the same physical file the base bundle loads. Only the base bundle instantiates the `llm` service; the `LlmRuntime` inlined into `dsh-repeat-tool-reminder/lib/index.js:799` is **dead code** (that module exports only `Config, apply, name` at `:1597`)                      |
| Options replacement is structurally impossible at the waterfall    | **CONFIRMED empirically**                                         | `cordis/lib/index.js:317-325` — `next` declares **no parameters**, so `next(newOptions)` discards its argument and downstream listeners plus the inner callback all receive the original `args`. Verified against real cordis 4.0.4: a listener calling `next({replaced:true})` left both the next listener and the inner callback seeing the original object |
| A listener must be `{ global: true }` to observe all calls         | **CONFIRMED**                                                     | `cordis/lib/index.js:258-264` filters by isolate scope; `LlmRuntime` extends `Service`, which defines the filter symbol (`:1785-1787`) → see D-7a                                                                                                                                                                                                             |

The chosen seam is therefore **correct and necessary**. No alternative seam
exists that can replace `options` before dispatch (§C).

### 0.2 Incident claims — PARTIALLY CONFIRMED, root cause corrected

| Spec claim                                                                              | Verdict                          | Evidence                                                                                                                                                                                                                                                |
| --------------------------------------------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Poison at seq 4810, block `{"type":"tool-call","id":"call-3","name":"","arguments":""}` | **CONFIRMED**                    | `~/.dsh/sessions/<project>/session-a6471351-808c-4722-8307-5db9535ea701/session.v4.jsonl.zstd`, line 4812                                                                                                                                               |
| Last `compaction/end` at seq 4745; nothing removed it                                   | **CONFIRMED**                    | 50 `compaction/end` events, last at seq 4745; zero after 4810                                                                                                                                                                                           |
| Never pruned; still present                                                             | **CONFIRMED**                    | block still on line 4812                                                                                                                                                                                                                                |
| Block at message index 975                                                              | **CONFIRMED**                    | 0-based over `user/message` + `assistant/message`                                                                                                                                                                                                       |
| "153 messages after it"                                                                 | **STALE**                        | the log has since grown to 1218 messages; the block's index is still 975, but 242 messages now follow. Label it a snapshot                                                                                                                              |
| `content.3` matches the block position                                                  | **CONFIRMED**                    | block index 3 in the message                                                                                                                                                                                                                            |
| "Every subsequent request re-sent it and was rejected"                                  | **FALSIFIED**                    | 18 `assistant/attempt` events after seq 4810: 11 errors, **7 successes**. Turns 17–20 succeeded on `opencode/space-bunny-free` with the poison still in history                                                                                         |
| Provider strictness table                                                               | **CONFIRMED**, one route missing | antigravity → `messages.115.content.3.tool_use.name: Field required`; opencode/muse-spark → `` `name` must be non-empty ``; opencode/space-bunny-free → passes. Missing: `opencode-go/space-bunny-free` failed with an unrelated `Model is unavailable` |
| "A model once emitted a degenerate tool call"                                           | **PARTIALLY FALSIFIED**          | see §0.3                                                                                                                                                                                                                                                |

### 0.3 Corrected root cause — this changes the fix strategy

The persisted block was **not** a verbatim model emission. It was **fabricated by
the harness's block assembler** from a bare `block-start` that never received a
name.

`dsh-llm/lib/types/assembler.js:100-105` (duplicated in the bundled
`dsh-llm/lib/index.js:1031-1036`):

```js
case 'tool-call': return {
    type: 'tool-call',
    id: partial.toolCallId ?? brandString(`call-${index}`),
    name: partial.toolCallName ?? '',
    arguments: partial.toolCallArguments,
};
```

In the incident stream, `block-start {index:3, blockType:'tool-call'}` is present
with **no `tool-call-delta` and no `block-end`** for index 3, so
`partial.toolCallId` and `partial.toolCallName` were never set. The block fell
out as id `call-3` — literally `call-${index}` — with `name: ''` and
`arguments: ''`. A second, independent occurrence was confirmed in a different
session (`zesto`), at log line 7363, event seq 7361, id `call-1` — and it is
**not** quite identical, which is instructive: there a **valid** tool call
(`call_1930875`, name `bash`) sits in the same message as the fabricated one, and
`source.replayState.blocks` records two `tool-call` entries with no fields at all.
So the defect can appear alongside a healthy call in one assistant message, and a
rule that dropped the whole message would destroy a real invocation. It is also
why the fixtures carry both occurrences.

> **Methodology note (a real near-miss).** An initial search for the second
> occurrence reported zero hits, because it looked only for files named
> `session.v4.jsonl.zstd` and matched the literal string `"name":""`. Both were
> wrong: the zesto payload is the **v4 event format stored in a file named
> `session.v3.jsonl.zstd`**, and its JSON has spaces after the colons
> (`"id": "call-1", "name": ""`). Only tolerant `JSON.parse` over every session
> file finds it. Literal grep over a guessed filename is not evidence of absence.

The accumulator **deliberately permits** this: `dsh-llm/lib/types/assistant-stream.js:70-73`

```js
if (chunk.id.length === 0 || chunk.name === '') {
  this.records.push({ type: 'chunk', time, chunk });
  return timed;
}
```

The harness already declares a non-empty-name invariant, but only for packed
records, and this branch routes around it —
`assistant-stream.js:404`: `throw new TypeError('tool-call-chunks name must be a non-empty string')`.

**Consequence for the plan.** The durable defect lives in
`BlockAssembler.assemble()` and the accumulator's empty-name escape hatch — **not**
in `buildRequest` validation, which is where SPEC.md §8 proposes landing the
upstream fix. A validation rule in `buildRequest` would convert a malformed
request into a loud local failure while still leaving the assembler free to
fabricate empty-name calls. The upstream fix must be re-targeted (D-11).

### 0.4 What the incident actually implies for the rules

- **The call was not an orphan.** The harness _dispatched_ the fabricated call
  and got a result — `seq 4812`, `toolCallId: "call-3"`, content
  `Error: unknown tool ""`, `isError: true`, code `UNKNOWN_TOOL`. So
  `orphan-tool-result` never fires on the primary defect; it fires **only as a
  cascade** after `tool-call-name` drops the call. This is precisely why the
  content-then-message phase ordering is structurally required (§D-5): without
  the orphan rule, dropping the call would strand a `role:"tool"` message and
  produce a _new_ 400.
- **`arguments: ""` was never the cause of any observed 400.** Every observed
  error names only `name`. Additionally the adapter already normalizes bad
  arguments: `dsh-llm-pi-ai/lib/index.js:27-34` `parseArguments` tolerates
  malformed JSON with `{}`, and `:1547-1556` re-serializes via
  `JSON.stringify(...)`, so the wire can never carry `arguments: ""`. The
  `tool-call-arguments` rule therefore duplicates existing tolerance (§D-8).
- **`tool_use` is never in the internal message list.** `ContentBlockMap`
  (`dsh-llm/lib/types/types.d.ts:114-122`) has no such key; the string occurs 0
  times in the incident session. The spec's §7 fuzz invariant phrased in terms of
  `tool_use` names the wrong vocabulary.
- **No client-side name validation exists anywhere on the request path.** The
  premise holds: the harness relies entirely on the provider. The one existing
  name invariant is bypassed by the very path that produced the poison.

---

## A. Decision register

Legend — **D-n** decision · **Decision** what to do · **Why** the deciding
evidence · **Rejected** the alternative and the reason it lost.

### A.1 Where to repair — layer

**D-1 · Repair the outbound request, never the stream.**
**Decision:** keep SPEC §2. Transform `options.messages` immediately before
dispatch; do not touch the chunk iterator.
**Why:** the defect is a request-shape defect; a 400 is returned before
inference (`inputTokens: 0, outputTokens: 0` at seq 4837), so no response-side
fix can reach it. Chunk filtering cannot repair a rejected request.
**Rejected:** stream-chunk rewriting. It requires buffering, which by
construction impairs first-token latency, and it targets the wrong layer.

**D-1a · History is preserved verbatim — and this is structurally guaranteed,
not merely asserted.**
**Decision:** keep SPEC §3. The repair produces a new message list for the
outbound request only; the session log, its projections, and every persisted
event stay byte-identical.
**Why the guarantee holds — verified:** `session.deriveMessages()`
(`dsh-session/lib/index.js:1554-1567`) returns a **fresh array** (`[...this.derived]`)
whose elements are either the log's own frozen event data or frozen derived
copies; the doc comment states the log cannot be mutated through either form. Its
only caller is `dsh-agent-loop/lib/index.js:1262` — nothing writes a request back
into the log. The patch sits strictly downstream of that derivation, so a healed
list has no path back to persistence. This is why "already-poisoned sessions are
still fixed": the repair re-derives from the untouched log on every request.
**Rejected:** repairing at write time (once, when the assistant message is
recorded). It would destroy the forensic record of the degenerate generation and
would not fix sessions already poisoned — the exact population this plugin exists
to rescue.
**Rejected:** treating the guarantee as a comment. It is asserted by a test that
hashes the fixtures before and after a heal (WORKFLOW N20) and by a live-session
byte-comparison in the release gate (G1).

**D-2 · The seam is `LlmRuntime.prototype.streamWithRegistration`.**
**Decision:** keep SPEC §4.
**Why:** verified single funnel (§0.1); the only point where `options` can be
replaced. The `llm/stream` waterfall cannot substitute options — its final
callback closes over the original frozen `options` (`dsh-llm/lib/index.js:2371`)
and cordis `waterfall` passes a fixed `args` array to listeners
(`cordis/lib/index.js:317-325`). A waterfall implementation would **silently
no-op**.
**Rejected:** (a) `ctx.waterfall(..., "llm/stream", ...)` — cannot replace
options, silent no-op; (b) `registerAdapter` — throws `DUPLICATE_ADAPTER`
(`dsh-llm/lib/index.js:1863`); (c) patching `LlmAdapter.prototype.stream` — the
base class **has no `stream` method** (`dsh-llm/lib/index.js:1670-1740`; it is
abstract), and `PiAiAdapter.prepareCall` returns a closure over
`streamWithSnapshot` (`dsh-llm-pi-ai/lib/index.js:1831-1840`) that bypasses any
`stream` override, so the patch would miss the dominant provider.

**D-3 · Patch the prototype, not the instance — and prove identity.**
**Decision:** patch `LlmRuntime.prototype`, and at `apply` time assert that the
live `llm` service actually inherits from the prototype we imported:
`Object.getPrototypeOf(ctx.get("llm")) === LlmRuntime.prototype` (walk the chain
for subclasses). Throw `SEAM_IDENTITY_MISMATCH` if not.
**Why:** module resolution currently yields the same physical
`dsh-llm/lib/index.js` (§0.1), so the patch works. But a duplicated `dsh-llm`
instance is a realistic packaging accident, and it fails **silently** — the
patch applies to an unused class and every poisoned request still 400s. This
guard converts that into a loud startup failure.
**Rejected:** (a) patching the instance's own method — avoids the duplicate-class
risk but loses the "one patch, all instances" property and complicates disposal;
(b) no guard — accepts the worst failure mode the spec itself names.

### A.2 Object identity and the agent-loop marker

**D-4 · The repair must return `{ ...options, messages }`, and MUST preserve the
agent-loop request marker.**
**Decision:** the wrapped method must forward the whole options object, never a
bare messages array, and when the input object is marked as an agent-loop
request it must re-mark the replacement object.

```js
// REQUIRED shape — SPEC §4's snippet is wrong (see below)
const healed = healer(options.messages);
if (healed.messages === options.messages) return original.call(this, options, prepared);
const next = { ...options, messages: healed.messages };
if (isAgentLoopRequest(options)) markAgentLoopRequest(next); // identity is a WeakSet
return original.call(this, next, prepared);
```

**Why — three independent reasons.**

1. **SPEC §4's code example does not run.** It reads
   `original.call(this, result.messages, prepared)` — passing the messages
   _array_ where the runtime expects the whole options object. `adapterStream`
   then reads `options.provider` and `options.messages`
   (`dsh-llm/lib/index.js:2286, 2309`), so this breaks **every** LLM call, not
   just poisoned ones. The surrounding prose ("`{ ...options, messages }` is a
   fresh unfrozen object") contradicts the snippet; the snippet is the defect.
   The spec's own integration test ("clean history → adapter receives the
   identical options object") only passes with the spread form.
2. **`markAgentLoopRequest` is identity-based.** `dsh-llm/lib/index.js:358`
   declares `const AGENT_LOOP_REQUESTS = new WeakSet()`, `:377` adds the exact
   object, `:386` tests `has(request)`. A spread creates a new object, so the
   marker is lost.
3. **Losing the marker is a live, silent regression in this profile — but
   fail-open and partly redundant, so calibrate the severity honestly.**
   `dsh-session-title` is enabled by the base bundle
   (`dsh-base/cordis.patch.yml:55-60`) and its listener runs on every call:
   `dsh-session-title/lib/index.js:262-268` → `onMainRequest(options)` at `:417`,
   which begins `if (!this.serviceActive() || options.sessionId === void 0 || !isAgentLoopRequest(options)) return;`
   (`:418`). With the marker gone, the unchanged-route title start is skipped for
   exactly the requests that were healed. It degrades rather than breaks, for two
   reasons: `session/event` → `onRequestHeader` (`:405-415`) still starts work from
   the appended `request/header` event, and the shipped provider is
   `first-prompt` (`dsh-session-title-first-prompt-llm/lib/index.js:27`), whose
   `onUserMessage` only creates pending work at `count === 1`
   (`dsh-session-title/lib/index.js:386`). So today the marker path is largely
   redundant; the exposure becomes real for an `all-prompts` provider. Note the
   listener still returns `next()` (`:264`), so the stream is untouched either way.
   `dsh-agent-loop/invariant.js:16` is the other consumer and is **not** active in
   the `web` profile — only `dsh-sdk-minimal` mounts `agent-loop-invariant`
   (`dsh-sdk-minimal/cordis.patch.yml:106-119`), and a store-wide grep finds that
   bundle is the sole mount. Its failure mode is the opposite of loud: because the
   whole listener is gated on `isAgentLoopRequest`, a spread object **silently
   disables every one of its checks** (frozen, sessionId, live session, frozen
   messages, log-reconstruction equality at `:28`) — fail-open, no throw. That
   makes the re-mark a correctness requirement rather than a hardening nicety: the
   one guard that would catch an outbound/durable divergence is exactly the guard
   the marker disables.

**Rejected:** plain `{ ...options, messages }` with no re-mark (SPEC as written).
**Rejected:** mutating `options.messages` in place — impossible for the loop path;
the array is `Object.freeze`d (`dsh-agent-loop/lib/index.js:1268`) — and forbidden
outright by D-4a.

**D-4a · Never mutate `options` or `options.messages`, even when mutation is
possible.**
**Decision:** the healer and the wrapper treat every input as immutable and only
ever produce new objects; no code path writes to `options` or to a message.
**Why:** the freeze is **not universal**. It holds for the agent-loop paths
(`dsh-agent-loop/lib/index.js:1261-1268`), `session-title-llm`
(`dsh-session-title-llm/lib/index.js:206`) and `experimental-auto-review`
(`dsh-experimental-auto-review/lib/index.js:401`) — but **not** for
`compaction-basic`, which builds a plain unfrozen object
(`dsh-compaction-basic/lib/index.js:305-322`) and passes it to
`ctx.llm.stream(options)` at `:323`. A plugin that relied on the freeze to keep it
honest would silently mutate the compaction request — a request whose shape has
nothing to do with the incident. Treating immutability as our own contract, not
the host's guarantee, removes that class of bug entirely.
**Rejected:** relying on `Object.isFrozen(options)` as a licence to mutate. It
makes behaviour depend on the caller, which is precisely how a repair plugin
introduces a defect in a path it was never meant to touch.

**D-5 · Preserve the fast path exactly, including object identity.**
**Decision:** when nothing is dropped, forward the **input reference** to
`original.call(this, options, prepared)` — no spread, no re-mark, zero
allocation.
**Why:** the spec's fast-path claim is correct and is the reason a clean session
pays nothing. It also keeps `isAgentLoopRequest` intact for the overwhelmingly
common clean case, narrowing D-4's fix to the case that needs it.
**Rejected:** always spreading. It allocates on every call and silently breaks
the marker for every request, not just healed ones.

### A.3 Streaming guarantee

**D-6 · Assert pass-through, not literal identity against the raw adapter
iterable.**
**Decision:** the streaming test must prove the patched method returns the
waterfall's value **unchanged**, and separately prove no listener was added,
removed, or reordered.
**Why:** SPEC §7 says "returned iterable is **the identical object** the
unpatched runtime produced — assert `===`". That assertion is **wrong as
written**, because `session-checkpoint-policy` is enabled by the base bundle
(`dsh-base/cordis.patch.yml:413-414`) and its listener returns a **wrapper
generator**, not the inner iterable
(`dsh-session-checkpoint-policy/lib/index.js:23-27`):

```js
function afterCheckpoint(ctx, session, next) {
  return (async function* () {
    await ctx.sessions.flush(session);
    yield* next();
  })();
}
```

So in a real profile the object a caller receives is never the adapter's own
iterable, patched or not. A `===` test against the unpatched baseline can still
be written (see below), but a `===` test against the _inner_ iterable would fail
for unrelated reasons and would likely be "fixed" by weakening the assertion.
**How to test it properly, cheaply, without a real cordis runtime:** install a
spy listener on `llm/stream` that returns a sentinel object, then call
`streamWithRegistration` through a stub context whose `waterfall` invokes that
listener. Assert the patched method returns **that same sentinel** (`===`). This
proves pass-through in isolation, with no provider, no adapter, and no network —
and it is the assertion the spec actually wants.
**Rejected:** asserting `===` on the adapter's inner iterable (fails in any
profile with a wrapping listener); asserting deep-equal chunk sequences only
(does not catch a listener being added or a wrapper being introduced).

**D-7 · The patch must add no `await` and no buffering before dispatch.**
**Decision:** the wrapper is a plain synchronous function; it must not be
`async`, must not `await`, and must not consume the iterable.
**Why:** first-token latency is the property the spec is protecting; a
synchronous heal preserves it by construction. This is testable by asserting the
wrapper's return value is the sentinel from D-6 with no microtask in between.
**Rejected:** an `async` wrapper, even one that only awaits once before calling
`original`. It converts a synchronous call into a promise, which changes the
method's return contract and inserts a microtask before dispatch for every call,
clean or not — paying the streaming cost on the common path to fix a rare one.
**Rejected:** consuming the iterable to validate it. Buffering is the exact
impairment SPEC §2 identifies; the repair happens before the stream exists and
must not observe it at all.

**D-7a · Any `llm/stream` listener this plugin adds must be `{ global: true }`,
and must never re-issue a nested call.**
**Decision:** the patch path needs no listener at all. If observation is added
later (e.g. to report findings), it must register with `{ global: true }`, and it
must never repair by calling `ctx.llm.stream(...)` itself.
**Why:** cordis filters listeners by isolate scope —
`cordis/lib/index.js:258-264` returns only hooks where
`hook.global || !filter || filter.call(thisArg, hook.ctx)`, and `LlmRuntime`
extends `Service`, which defines the filter symbol
(`cordis/lib/index.js:1785-1787`). A non-global listener would observe only its
own scope and silently miss most calls; both shipped precedent listeners pass
`{ global: true, prepend: true }` (`dsh-session-title/lib/index.js:266`,
`dsh-agent-loop/lib/invariant.js:31`). Separately, re-issuing the call from a
listener is a trap: it re-enters the same waterfall (so the listener sees its own
nested call and needs a recursion guard), and it loses the agent-loop marker,
because the shipped `dsh-opencode-patch` already does exactly this
(`{ ...options, provider: redirect }`, `lib/index.mjs:4137-4139`).
**Rejected:** repairing from a listener by re-dispatch. It converts a synchronous,
allocation-free repair into a nested request with a lost marker — strictly worse
than D-2's seam on every axis.

### A.4 Rule model, and the detection/repair split

**D-8 · Split detection from repair, as two independently callable functions per
rule, injected systematically by the engine.**
**Decision:** every rule exposes **two** pure functions — `detect` (observe,
never decide-and-mutate) and `repair` (produce the fix) — and the engine drives
both. Rules never mutate, never drop, never log; they only answer questions. The
engine owns phase ordering, role scoping (D-8a), application, accounting, and the
invariants.
**Why:** the user's requirement is that checking and fixing are separate
functions, injected systematically for different rulesets. This shape makes
"check only" a first-class operation rather than a debug flag: `check()` calls
`detect` and stops; `heal()` calls `detect` then `repair`. It also makes the
premise auditable — you can run detection over a live session and see what
_would_ be dropped before enabling repair, which is the only safe way to adopt a
rule set on a real history.
**Rejected:** the spec's split signature (`ContentRule: (block) => string |
undefined`, `MessageRule.repair(messages) => RuleResult`). It fuses detection and
repair into one call, so a checks-only mode must either re-implement every rule
or run the real repair and throw the result away. It also forces message rules to
return a whole new list, which duplicates engine work (index bookkeeping,
identity preservation) inside every rule and invites each rule to weaken the
engine's invariants.
**Rejected:** a single `rule(block) => Finding | undefined` with the engine
inferring the fix. It cannot express "replace with `{}`" (D-12) and it hides the
decision from the rule that understands it.

```ts
/** One observed defect. Pure data; carries no fix. */
export interface Finding {
  readonly ruleId: string;
  readonly reason: string;
  readonly messageIndex: number;
  readonly blockIndex?: number;
  /** Rule-owned, opaque to the engine. `repair` receives it back verbatim. */
  readonly detail?: unknown;
}

export interface DetectContext {
  readonly phase: 'content' | 'message';
}

export interface RepairContext extends DetectContext {
  /** The exact message list `detect` ran against. Never mutated. */
  readonly messages: readonly Message[];
}

/** A content rule judges ONE block; a message rule judges the WHOLE list. */
export interface Rule {
  readonly id: string;
  readonly kind: 'content' | 'message';
  /** Default enablement. A disabled rule is never called. */
  readonly enabledByDefault: boolean;
  /** Human-facing description, surfaced by the settings UI. */
  readonly description: string;
  /**
   * Roles this rule may inspect. The engine skips a message outside this set
   * before calling `detect`, so a rule cannot act on a role it does not
   * understand. `undefined` means every role.
   */
  readonly roles?: readonly MessageRole[];
  detect(target: unknown, ctx: DetectContext): Finding | readonly Finding[] | undefined;
  /** Drop the block/message, or return a replacement for it. */
  repair(finding: Finding, ctx: RepairContext): RepairDecision;
}

export type RepairDecision =
  | { readonly action: 'keep' }
  | { readonly action: 'drop' }
  | { readonly action: 'replace'; readonly value: unknown };
```

**D-8a · Content rules are role-scoped, and `tool-call-name` is scoped to
`assistant`.**
**Decision:** `tool-call-name` declares `roles: ['assistant']`; the engine skips
messages outside that set. `orphan-tool-result` declares `roles: ['tool']`.
**Why:** nothing structurally prevents a `tool-call` block from sitting in a
`user`, `tool`, or `developer` message — every role shares the same unconstrained
`content: readonly ContentBlock[]` (`dsh-llm/lib/types/message.d.ts:124-133`), and
the only role↔block enforcement on the path is
`assertSupportedHistory` (`dsh-llm-pi-ai/lib/index.js:1180-1187`), which never
mentions `tool-call`. Session-side, tool calls are scanned **only** on assistant
messages (`dsh-session/lib/index.js:824-829`). So an unscoped rule would drop a
block no provider ever treated as a tool call — editing history for no reason,
the exact over-sanitization risk SPEC §8 names. Scoping also makes the intent
readable: a rule that judges tool calls says so.
**Rejected:** leaving it to each rule to check `message.role` internally. Every
rule would repeat the check, and the engine could not report _why_ a message was
skipped. Making it declarative keeps the engine in charge of traversal.
**Rejected:** no role scope at all. It is simpler, but it silently couples the
rule to an assumption about role/block affinity that the type system does not
enforce.

**Boundary found by fuzzing, and why it stays where it is.** A generated
`tool-call` block can sit in a `developer` message, and `tool-call-name` will
not touch it. That is correct rather than a gap: the pi-ai adapter rejects a
developer message outright — `assertSupportedHistory` throws
`UNSUPPORTED_CONTENT` (`dsh-llm-pi-ai/lib/index.js:1180-1187`) before any block
is projected — so a malformed name in that role cannot be what breaks a request.
Widening the scope would edit a message for no reason, which is exactly the
over-sanitization risk SPEC §8 names. The boundary is pinned by
`test/fuzz.test.ts` I1b, and the invariant in I1 is scoped to assistant messages
to match the contract rather than overstating it.

**D-9 · Two engine entry points: `check` and `heal`, sharing one detection
implementation.**
**Decision:**

```ts
export interface HealReport {
  readonly messages: readonly Message[]; // input reference when nothing dropped
  readonly findings: readonly Finding[]; // every detection, enabled rules only
  readonly applied: readonly AppliedFix[]; // what repair actually changed
  /** Rules the engine declined to run, and why: 'disabled' | 'role'. */
  readonly skipped: readonly SkippedRule[];
}

export interface SkippedRule {
  readonly ruleId: string;
  readonly reason: 'disabled' | 'role';
  readonly messageIndex?: number; // present for 'role'
}

export function createHealer(rules: readonly Rule[]): {
  /** Detection only. Never calls repair. Never allocates a new list. */
  check(messages: readonly Message[]): readonly Finding[];
  /** Detection + repair. Returns the input reference when nothing changed. */
  heal(messages: readonly Message[]): HealReport;
};
```

**Why:** `check` is the "checks without healing" the user asked for, and it is
guaranteed to be side-effect-free and allocation-free, so it can run on every
request even in production. `heal` is the repair path. Both share one detection
implementation, so they cannot drift. `skipped` distinguishes "this rule is off"
from "this rule does not apply to that role", so a rule that appears not to fire
can be explained without reading its source (D-8a).
**Rejected:** a `mode: "check" | "heal"` boolean on a single entry point. It
works, but it makes the caller's intent a runtime value instead of a
compile-time one and tempts implementations to "check and stash" the findings.
Keep the mode in the **plugin config** (D-15) while keeping two distinct
functions in the engine.

**D-10 · Keep the two rule kinds; the phase order is structural.**
**Decision:** keep SPEC §5's content/message split and the content-then-message
ordering.
**Why:** the incident _proves_ the cascade is required (§0.4). Dropping the
empty-name `tool-call` strands its matching `role:"tool"` result, and a stranded
result is itself a 400 on strict providers. The orphan rule must observe the
**post-content-phase** list. Expressing that as a per-block rule is impossible:
answering "does this result still have a call?" needs the whole list.
**Rejected:** one uniform per-block rule kind with a hack (e.g. rules receiving a
shared mutable context) — it would make each rule responsible for engine-level
ordering and break the "rule never mutates" invariant.

### A.5 Rule content — evidence-driven

**D-11 · Ship `tool-call-name` enabled; make it the primary rule.**
**Decision:** drop a `tool-call` block whose `name` is not a non-empty string
after trimming. Keep accepting a legacy `tool_use` tag for
merge-extensibility, but name tests after `tool-call` (§0.4).
**Why:** it is the only defect implicated by every observed 400
(`messages.115.content.3.tool_use.name: Field required`; `` `name` must be non-empty ``).
**Note:** the durable fix belongs upstream in `BlockAssembler.assemble()`
(`assembler.js:100-105`) and the accumulator's empty-name branch
(`assistant-stream.js:70-73`), **not** in `buildRequest` as SPEC §8 proposes
(§0.3).
**Rejected:** repairing the name instead of dropping the block (e.g. substituting
a placeholder like `unknown_tool`). A fabricated name would be sent to the
provider as a real tool invocation the model never requested; the call would
either be rejected or — worse — resolve to an unrelated tool if the placeholder
collided with a real name. Dropping is the only repair that cannot cause an
unintended side effect.
**Rejected:** leaving the rule disabled until the upstream fix lands. The whole
point is to rescue histories that are already poisoned, and no upstream change
can reach them retroactively (D-1a).

**D-12 · `tool-call-arguments` ships DISABLED by default; prefer normalize over
drop when enabled.**
**Decision:** default `enabledByDefault: false`. When enabled, the repair action
is `replace` with `arguments: '{}'`, not `drop`.
**Why:** the adapter already implements exactly this tolerance —
`dsh-llm-pi-ai/lib/index.js:27-34` `parseArguments` returns `{}` for anything
that is not a JSON object, applied on both history-reconstruction paths
(`:159-165`, `:204-209`). The wire therefore never carries `arguments: ""`. So
the rule is **redundant for the pi-ai routes** and dropping the block would be a
behaviour change with no incident behind it — and worse, dropping the call
cascades through the orphan rule and deletes a real result message. Normalizing
to `{}` reproduces the adapter's existing semantics with no cascade.
**Rejected:** SPEC's drop. It is not evidence-backed and it destroys more history
than the adapter would have.

**D-13 · `orphan-tool-result` ships enabled.**
**Decision:** drop a `role:"tool"` message whose `toolCallId` matches no
surviving `tool-call`. Run it in the message phase, after content rules.
**Why:** it is the **required cascade terminator** for D-11 (§0.4). It is not a
primary detector for this incident — the fabricated call was dispatched and
answered (`UNKNOWN_TOOL`) — but without it the fix is incomplete and produces a
new malformed request.
**Caveat to encode as a test:** because ids can be **harness-synthesized**
(`assembler.js:101` — `call-3` is literally `call-${index}`), the rule must key
strictly on id equality and must not assume provider-issued ids. A synthesized
id that happens to collide with a live call would keep an unrelated result
alive; this is acceptable and must be documented, not "fixed" with heuristics.
**Rejected:** dropping a `role:"tool"` message by position instead of by id
(e.g. "a tool message that follows a removed call"). Position is not the
contract; the correlation is by `toolCallId`, and positional inference would
mis-fire on the legitimate case of several tool results in one turn.
**Rejected:** converting the stranded result into a `user`-role text message
rather than dropping it. That invents a turn the model never produced and
changes the conversation's role structure — a larger perturbation than removing
a result whose call no longer exists.

**D-14 · Keep the empty-assistant-message rule out of the default set.**
**Decision:** keep SPEC §5's stance — a separate, opt-in rule, shipped disabled.
**Why:** removing every block of an assistant message yields `content: []`, whose
validity is provider-dependent. SPEC §7 already requires gating it on real
provider shapes. Note it becomes _reachable_ once D-11 is enabled, so it must be
listed and tested even while disabled.
**Rejected:** enabling it by default as an "automatic consequence" of the content
phase. The spec is right that this is a separate decision — `content: []` is a
validation risk on some providers and harmless on others, and silently dropping
a whole assistant message is a much larger edit than the defect warrants.
**Rejected:** omitting the rule entirely because it ships disabled. It becomes
reachable the moment D-11 is enabled, so leaving it out would leave a real
post-condition untested.

### A.6 Configuration and injection

**D-15 · Every rule is individually toggleable, and the toggle is validated.**
**Decision:** expose a real settings schema, with a global mode plus a per-rule
map. Unknown rule ids are a **configuration error**, not a silent no-op.

```ts
export const Config = z.object({
  /** off = never called; check = detect and report only; heal = detect + repair. */
  mode: z.union([z.const('off'), z.const('check'), z.const('heal')]).default('heal'),
  /** Per-rule override. Absent = the rule's own enabledByDefault. */
  rules: z
    .dict(
      z.object({
        enabled: z.boolean().required(),
        /**
         * Rule-owned options, validated by the rule itself at apply time.
         * The engine never reads this — it only hands the value to `detect`/`repair`
         * through the rule context, so a rule can take parameters (e.g. a byte
         * ceiling) without any engine or schema change.
         */
        options: z.any(),
      }),
    )
    .default({}),
  /** What to do with findings. */
  onFindings: z.union([z.const('silent'), z.const('log'), z.const('throw')]).default('log'),
  /** Also fail when a configured rule id matches no registered rule. */
  strictRuleIds: z.boolean().default(true),
});
```

**Why:** the user's explicit requirement ("per-rule enable and disable to prevent
errors"). Two failure modes drive the validation: a typo'd rule id
(`tool_call_name`) would otherwise silently disable a protection the operator
believes is on; and a rule removed in a later version would leave a stale config
key. `strictRuleIds` makes both loud at `apply` time, before any request is
touched.
**Rejected:** a flat boolean per rule (`enableToolCallName`) — every new rule
becomes a schema change, which breaks the spec's own "adding a rule touches no
engine code" property. `z.dict` keeps the schema stable as rules are added.

**Verified:** the factory is `z.dict(inner, keySchema?)`, not `z.dictionary` —
`schemastery/lib/types/index.d.ts:75`. The 3.18.x public package has no
`dictionary` member, so the first draft of this schema would not have compiled.

**D-16 · Injection is via `inject: ["llm"]` plus a bundle row; the patch installs
once and disposes cleanly.**
**Decision:** `export const name`, `export const inject = ["llm"]`,
`export function apply(ctx, config)`. `apply` installs the patch once, returns a
disposer that restores the original method, and is guarded by a
`Symbol.for('dsh-healer.patched')` marker on the prototype.
**Why:** cordis may call `apply` more than once across HMR/reload
(`patchReload: "live"` is set in the `web` profile's `package.json`), and an
unguarded patch stacks — every request would be healed N times. `Symbol.for`
survives module duplication, so it is strictly safer than a module-local symbol.
Disposal-restores is what makes disabling the plugin a true revert.
**Rejected:** a module-local `let installed = false` — a second module instance
(two copies of dsh-healer) would patch twice.
**Rejected:** installing the patch at module import time — it would run before
the `llm` service exists and could not be disposed by cordis.

**D-17 · Package shape and resolution.**
**Decision:** follow the house local-plugin shape (`dsh-tinyfish` is the
in-repo precedent): `main: lib/index.mjs`, `exports` with a `./src/*` passthrough,
`dsh.bundle.patch: ./cordis.patch.yml`, and a `dsh.compatibility` manifest
naming the DSH versions. Declare `@deepseek-ai/dsh-llm` and
`@deepseek-ai/cordis` as **peerDependencies**, never as regular dependencies.
**Why:** resolution from the profile root currently reaches the same physical
`dsh-llm` the base bundle loads (§0.1), which is what makes D-3's prototype patch
work. A regular dependency invites pnpm to install a second copy under the
plugin, which would make the patch target an unused class — silently. D-3's
identity guard catches it, but the peer declaration is what prevents it.
**Rejected:** bundling dsh-llm, or relying on `--experimental-strip-types` at
runtime for a plugin the profile loads through the normal loader (keep the
`./src/*` passthrough for tests, but ship compiled `lib/`).

### A.7 Strategy

**D-18 · Ship the plugin as a session-repair tool, and pursue the upstream fix in
parallel — with a corrected target.**
**Decision:** keep SPEC §8's "prefer landing upstream" intent, but re-target it:
the upstream fix is in `BlockAssembler.assemble()` and the accumulator's
empty-name branch, **not** in `buildRequest` validation. The plugin's unique
value is repairing histories that are **already poisoned** — which an upstream
fix cannot do retroactively, since the poison is durable and never pruned.
**Why:** §0.3 shows the assembler fabricates the malformed block; a
`buildRequest` validator would fail the request locally while leaving the
fabrication in place. The plugin and the upstream fix address different halves of
the problem, so this is not either/or.
**Rejected:** plugin only — it treats the symptom and pays a permanent
prototype-patch cost. **Rejected:** upstream only — it cannot heal existing
sessions, which is the observed damage.

**D-19 · Accept the known, documented divergences rather than hiding them.**
**Decision:** document, in the plugin's README and in a code comment at the
patch site, that (a) the outbound request may deliberately diverge from the
durable session derivation, and (b) `dsh-agent-loop/invariant.js:28` asserts the
opposite and will fail if that companion is ever enabled alongside this plugin.
**Why:** the invariant's assertion
(`JSON.stringify(options.messages) !== JSON.stringify(expected)` → fail) is a
deliberate, correct guard against log-reconstruction desync. This plugin
intentionally violates it. Today it is latent (the invariant is only enabled by
`dsh-sdk-minimal`), but a future profile that enables both would break loudly
with a confusing message. Naming the conflict now is what keeps it from being
misdiagnosed later.
**Rejected:** disabling or weakening the invariant from this plugin — it belongs
to `dsh-agent-loop`, and a plugin must not edit another package's invariants.

### A.8 Plan hygiene

**D-20 · `SPEC.md` is annotated, not rewritten.**
**Decision:** leave the original spec text intact and add a short status header
that points at the corrections and names the two defects a worker must not copy.
The full corrections live in §B.
**Why:** the spec is the problem statement and the record of what was believed
before verification; silently rewriting it would erase the reasoning trail that
makes §B auditable. But a worker who opens `SPEC.md` alone would copy a code
sample that breaks every LLM call (correction 1) and a test assertion that cannot
pass (correction 3), so the file cannot be left unmarked either. A pointer
resolves both: the history stays, the trap is flagged at the point of use.
**Rejected:** rewriting `SPEC.md` in place — loses the before/after record and
makes it impossible to see which claims were wrong. **Rejected:** leaving it
unmarked — invites the two shipping defects above into the implementation.

### A.9 Seam scope

**D-21 · The seam heals the agent loop's request only; auxiliary calls are
forwarded untouched.**
**Decision:** `wrapStreamWithRegistration` forwards any request whose `purpose`
is a non-empty string without consulting the healer, in every mode. The agent
loop's request carries no `purpose` — it is identified by the identity-keyed
marker — so it is unaffected.
**Why:** `streamWithRegistration` is the one method every `llm.stream()` caller
goes through, so the patch also sees the auto-review reviewer's request
(`experimental-auto-review/lib/index.js:415`, `purpose: 'auto-review'`), the
session-title request, and the compaction request. Those callers build their own
message lists and parse their own output. The reviewer's request is all
`role: "user"` and its output must be exactly one JSON decision object; the
healer's rules are role-scoped, so today they return it unchanged — but the seam
still _ran_ on it, and any future rule that widened its role scope would silently
corrupt the reviewer's protocol. The blast radius is now "the agent loop's
request", which is what the plugin was always meant to repair.
**Rejected:** relying on the rules' role scoping to keep auxiliary calls safe —
that is a property of the current rule set, not of the seam, and it is exactly
the kind of invariant a later rule change breaks without noticing.
**Rejected:** gating on `isAgentLoopRequest(options)` instead of `purpose` — the
marker is identity-keyed and a host may legitimately wrap the `llm` service, so a
missing marker would silently disable healing for the agent loop too. `purpose`
is the harness's own positive signal for "not the agent loop".

**D-22 · Heal in three layers: prevent at the assembler, repair at the
projection, drop at the seam.**
**Decision:** the plugin installs three independent layers, ordered by how early
they act:

1. **Cause — `BlockAssembler.prototype.assembled`.** Drop a tool-call block whose
   `name` was never streamed, instead of emitting `name: ""`.
2. **Symptom — `agent/pre-step` → `repairSessionSurface`.** Repair the session's
   message projection before each step's request is derived.
3. **Drop fallback — `LlmRuntime.prototype.streamWithRegistration`.** Rewrite the
   outbound request only when a repair needs a whole-message drop.

**Why:** the seam patch was the plugin's only healing path, and it is host-wide:
`streamWithRegistration` is the one method every `llm.stream()` caller goes
through, so it also sees the auto-review reviewer's request, the session-title
request, and the compaction request (D-21). Two facts make a cleaner layering
possible.

First, the defect is _fabricated_, not merely observed. `BlockAssembler.assemble`
substitutes `name: ""` when no name delta arrived, and the fabricated block is
persisted, so the rejection repeats on every later request. Dropping the block at
assembly means the malformed call never exists — and the cascade that follows it
(a stranded tool result needing a whole-message drop) never starts.

Second, the request is **derived from the session**, not assembled independently:
`dsh-agent-loop` builds it from `session.deriveMessages()`, and
`dsh-session`'s `deriveEventMessage` returns the projected message when one
exists. Repairing the projection therefore makes the request valid by
construction, and the projection hook is per-session — it cannot touch an
auxiliary call.

The seam survives for exactly one reason: the projection map is
`ReadonlyMap<SessionSeq, Message>`, so it can replace a message's content but
cannot remove one. A stranded tool result is the one repair that needs removal.
With the assembler patch in place that repair is rare, which is why the seam is
now the fallback rather than the primary path.

**Rejected:** deleting the seam patch entirely. The projection cannot express a
whole-message drop, so a pre-existing poisoned session (an empty-name call plus
its stranded result) would be only half-repaired and the retry would be rejected
identically. The seam is the only type-safe way to remove a message without
rewriting the durable log.
**Rejected:** writing `null` into `projectedMessages` to express a drop. It works
at runtime — `deriveEventMessage` returns `null` and `deriveMessages` skips it —
but the map is typed `ReadonlyMap<SessionSeq, Message>`, so it is a contract
violation that a later harness change could turn into a crash.
**Rejected:** appending a `surfaceOp: "replace"` event for drops. It is durable
and replayable, but it rewrites the visible transcript, which this plugin
deliberately does not do.
**Rejected:** patching `BlockAssembler.prototype.assemble` instead of
`assembled`. `assemble` returns one block and has no way to express "no block";
the keep/drop decision lives in `assembled`, which already filters for max-token
truncation and prunes the replay envelope in step. Extending that one decision
keeps emitted blocks and replay metadata aligned.

**D-23 · Retry the auto-review reviewer's call at the seam; leave every other
auxiliary call alone.**
**Decision:** `reviewerRetry` (default `true`) wraps the one auxiliary purpose
`auto-review`. When that stream ends in a terminal `finish` whose failure code is
one the host itself retries for the agent loop (`EMPTY_RESPONSE`, `RATE_LIMIT`,
`SERVER`, `TIMEOUT`, `TRANSPORT`), the seam discards the attempt and reopens it —
twice, with a 250 ms → 500 ms backoff, cancelled by the caller's signal, inside a
60 s wall-clock budget, and only while the mode is `fail-safe` or `heal`. A provider-stated back-off (`providerRetryAfterMs`, from `Retry-After`) replaces
the local delay, and a request for longer than the cap is declined instead of
retried too early — the same rule the host's agent-loop policy applies. Chunks
are buffered until an attempt finishes (capped at 1 MiB) so a retry can never
duplicate output the consumer has already seen. Every other auxiliary purpose — session titles, compaction — and
every agent-loop request keep the identity pass-through.

**Why:** the reviewer is the one auxiliary call whose failure fails a tool call.
It runs inside `tools/pre-execute`, and `experimental-auto-review` converts any
terminal error into `AutoReviewFailedError`, so the body never runs
(`dsh-experimental-auto-review/lib/index.js:494`, `:546-556`). The host has no
retry for it: `dsh-llm-retry` listens on `agent/request-error`, which only the
agent loop dispatches (`dsh-agent-loop/lib/index.js:929`), and the Command Code
provider's transport budget hangs off the same event.

The asymmetry was measured on 2026-11-20 in one live session (keshangxian
workspace, `session-65579c8e…`) on a route that was resetting HTTP/2 streams
(`NGHTTP2_ENHANCE_YOUR_CALM`):

- the agent loop's own request hit the failure **13 times across 11 steps**, and
  every step still produced a message — the harness retried each one;
- the reviewer hit it **6 times in 53 tool calls**, and all six became failed
  tool calls.

The same class of failure is not provider-specific: on the same day an
`opencode-go` session recorded four reviewer failures with
`other side closed (UND_ERR_SOCKET)` between 22:47 and 23:04. A fix tied to one
provider would have missed that.

**Why buffer instead of pass through:** a retry is only sound before the consumer
has received a chunk. The reviewer's answer is one small JSON object, so holding
it until the attempt finishes is cheap and invisible to the reviewer's own
`BlockAssembler`; the cap keeps a caller that streams a large answer from growing
without bound, and past the cap the attempt is committed and never replayed.

**Why fail closed:** when every attempt fails, the last failure chunk is replayed
unchanged, so the reviewer still denies and the tool body does not run. The layer
removes a spurious denial; it never turns a denial into an execution.

**Why the mode gate:** `check` and `off` must not perform network work — the same
rule that keeps the proactive and reactive paths out of those modes — and
`/heal auto off` must stop every automatic path, this one included.

**Rejected:** retrying every auxiliary call. Titling failures are cosmetic, and
compaction streams an answer large enough that the buffer cap would commit to the
first attempt anyway; widening the blast radius buys nothing the evidence
supports.
**Rejected:** patching `experimental-auto-review` itself. It is a host package;
the healer already owns the seam and the live mode switch, and a host upgrade
would silently drop an external patch.
**Rejected:** retrying on `agent/request-error`. The reviewer never dispatches
that event, which is the entire reason it has no retry today.
**Rejected:** unbounded retries. The agent loop's policy allows five attempts
with exponential backoff because a turn can wait; an auxiliary call sits in front
of a tool call, so three attempts bounded to about a second of waiting is the
right cost, and it keeps the original failure prompt when the route is truly down.
The wall-clock budget exists because a `TIMEOUT` is not a blip: the pi-ai adapter
idles for 300 s, so retrying it twice would turn one tool call into a
quarter-hour wait. A slow attempt consumes the budget and the failure is replayed.

---

## B. Corrections required in SPEC.md

| #   | Location           | Problem                                                                                                                       | Correction                                                                   |
| --- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| 1   | §4 code block      | `original.call(this, result.messages, prepared)` passes an array where the options object is required — breaks **every** call | Use `{ ...options, messages: healed.messages }` (D-4)                        |
| 2   | §4 prose           | Spread loses the `markAgentLoopRequest` WeakSet identity, silently skipping `session-title`'s main-request path               | Re-mark when the input was marked (D-4)                                      |
| 3   | §7 streaming test  | `===` against the unpatched runtime's iterable cannot hold once `session-checkpoint-policy` wraps the stream                  | Assert pass-through of the waterfall's value via a sentinel listener (D-6)   |
| 4   | §5 rule signatures | Fused detect+repair prevents a real checks-only mode and pushes engine invariants into rules                                  | Split into `detect`/`repair` (D-8, D-9)                                      |
| 5   | §5 table           | `tool-call-arguments` duplicates `parseArguments`; drop is not evidence-backed and cascades                                   | Default disabled; normalize to `{}` when enabled (D-12)                      |
| 6   | §1                 | "Every subsequent request … was rejected" is false — 7 of 18 later attempts succeeded                                         | Restate as provider-dependent; keep the strictness table                     |
| 7   | §1                 | "153 messages after it" is a stale snapshot (now 242)                                                                         | Label the figures as of the snapshot seq                                     |
| 8   | §1, §8             | Root cause is the assembler's fabricated empty-name block, not a raw model emission; the upstream fix target is wrong         | Re-target upstream to `BlockAssembler.assemble()` + accumulator (D-18)       |
| 9   | §7 fuzz            | "no surviving `tool_use` has an empty `name`" names a vocabulary that never appears internally                                | Phrase in terms of `tool-call`                                               |
| 10  | §5                 | No role guard on content rules; a `tool-call` block in a non-assistant message would be dropped                               | **Pinned** — content rules are role-scoped (D-8a); test it                   |
| 11  | §6                 | No settings schema, so "per-rule enable/disable" is unimplementable                                                           | Add `Config` (D-15)                                                          |
| 12  | §7                 | No `check`-only test path                                                                                                     | Add: `check()` reports the same findings as `heal()` without changing output |

---

## C. Why no better seam exists

Recorded so this is not re-litigated:

| Candidate                                     | Can replace `options` before dispatch? | Why it loses                                                                                                                                                                                                                                     |
| --------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ctx.waterfall(..., 'llm/stream', ...)`       | **No**                                 | Final callback closes over frozen `options` (`dsh-llm/lib/index.js:2371`); cordis passes a fixed `args` array (`cordis/lib/index.js:317-325`). A listener's return value becomes the chain result but cannot substitute arguments → silent no-op |
| `registerAdapter` for affected providers      | **No**                                 | `DUPLICATE_ADAPTER` for every provider another adapter owns (`dsh-llm/lib/index.js:1863`)                                                                                                                                                        |
| `LlmAdapter.prototype.stream`                 | **No**                                 | Base class declares no `stream` (`dsh-llm/lib/index.js:1670-1740`); `PiAiAdapter.prepareCall` closes over `streamWithSnapshot` (`dsh-llm-pi-ai/lib/index.js:1831-1840`)                                                                          |
| Patch the `llm` service instance's own method | Yes                                    | Works, but loses one-patch-covers-all and complicates disposal; rejected in D-3 in favour of prototype + identity guard                                                                                                                          |
| Upstream validation in `buildRequest`         | N/A                                    | Would fail the request locally while leaving the assembler free to fabricate; re-targeted in D-18                                                                                                                                                |

**One more consequence worth stating:** the patch is host-wide. It affects every
`llm.stream()` caller in the process — including the auxiliary calls that share
the seam (`compaction-basic/lib/index.js:323`, `session-title-llm/lib/index.js:226`,
`experimental-auto-review/lib/index.js:415`). Those callers build their own
message lists, so healing them is harmless _and_ arguably desirable, but it means
the plugin's blast radius is "every model call in the host", not "the agent
loop". This is an argument for narrow rules and for `mode: 'check'` being the
safe first deployment (D-9, D-15).

**Amended 2026-11-13 — the seam is now scoped to the agent loop.** The paragraph
above was wrong about "harmless". The auto-review reviewer builds a request whose
messages are all `role: "user"` and whose output must be one JSON decision
object; the healer's rules are role-scoped, so they did not rewrite it, but the
seam still _ran_ on it, and any future rule that widened its role scope would
have silently corrupted the reviewer's protocol. The wrapper now forwards any
request carrying a non-empty `purpose` untouched, in every mode
(`isAuxiliaryRequest` in `src/patch.ts`). The agent loop's request carries no
`purpose` — it is identified by the identity-keyed marker — so the agent loop is
unaffected. The blast radius is now "the agent loop's request", which is what the
plugin was always meant to repair.

---

## D. Amended definition of done

Supersedes SPEC §9. Each item is a gate in [`WORKFLOW.md`](WORKFLOW.md).

1. Each rule exports **both** `detect` and `repair` as pure functions; each
   rule's test imports only that rule file.
2. `check(messages)` returns findings and **does not** allocate a new message
   list and **never** calls `repair`.
3. `heal(messages)` returns the **input reference** when nothing is dropped
   (assert `===`).
4. Every enabled rule is individually disableable through `Config.rules`, and an
   unknown rule id fails `apply` when `strictRuleIds` is on.
5. The wrapped `streamWithRegistration` forwards the **whole options object** and
   re-marks agent-loop requests; a test asserts
   `isAgentLoopRequest(forwardedOptions) === true` after a repair.
6. Streaming pass-through: the patched method returns the waterfall's value
   unchanged (`===` on a sentinel listener), with no added `await`.
7. `apply` is idempotent under repeated invocation and its disposer restores the
   original method (assert identity of the restored function).
8. A missing or mismatched seam (`LlmRuntime` absent, or the live service not
   inheriting from the imported prototype) fails loudly at `apply`.
9. Adding a fourth rule requires editing **no** engine or patch file — only the
   default rule list and its own test.
10. The incident fixture (the real `seq 4810` block **and** its matching
    `UNKNOWN_TOOL` result) heals to a provider-valid request: no empty `name`,
    and no stranded `role:"tool"` message.
11. Cross-model: the same fixture heals to one identical result for the
    anthropic-messages, openai-completions, and opencode-responses shapes.
12. `mode: 'check'` reports the incident fixture's finding while leaving the
    outbound request **byte-identical** to the unhealed request.

---

## E. Coverage matrix

Every section of `SPEC.md`, mapped to its verification verdict, the decision that
governs it, and the workflow node that proves it. No spec section is left without
a verdict.

| SPEC § | Subject                                           | Verdict                                                                                                                                         | Decision         | Nodes         |
| ------ | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | ------------- |
| §1     | Problem statement, strictness table, retry policy | **PARTIALLY** — block, compaction seq, index and strictness confirmed; "every subsequent request rejected" **falsified**; "153 after" **stale** | —                | N2            |
| §1     | Root cause ("a model emitted")                    | **PARTIALLY FALSIFIED** — assembler-fabricated                                                                                                  | D-18             | N2, N21       |
| §2     | Repair the request, never the stream              | **CONFIRMED**                                                                                                                                   | D-1              | N14, N16      |
| §2     | Streaming guarantee                               | **CONFIRMED as a property; the stated test is wrong**                                                                                           | D-6, D-7         | N16           |
| §3     | History preserved verbatim                        | **CONFIRMED and structurally guaranteed**                                                                                                       | D-1a             | N20, G1       |
| §4     | Candidate seams / waterfall unusable              | **CONFIRMED**, strengthened empirically                                                                                                         | D-2              | N14           |
| §4     | `registerAdapter` unusable                        | **CONFIRMED** (`DUPLICATE_ADAPTER`)                                                                                                             | D-2              | —             |
| §4     | Chosen seam `streamWithRegistration`              | **CONFIRMED** as the only workable seam                                                                                                         | D-2, D-3         | N14, N17      |
| §4     | Code sample + "fresh unfrozen object"             | **BROKEN** — array passed where options required; spread loses the marker                                                                       | D-4, D-4a        | N14, N19      |
| §5     | Two rule kinds / phase order                      | **CONFIRMED**, and required by the cascade                                                                                                      | D-10             | N3, N6        |
| §5     | `tool-call-name`                                  | **CONFIRMED** as the primary rule                                                                                                               | D-11             | N4            |
| §5     | `tool-call-arguments`                             | **DUPLICATES** adapter tolerance; drop not evidence-backed                                                                                      | D-12             | N5            |
| §5     | `orphan-tool-result`                              | **CONFIRMED** as the cascade terminator                                                                                                         | D-13             | N6            |
| §5     | Empty assistant message, ship disabled            | **CONFIRMED**                                                                                                                                   | D-14             | N7            |
| §5     | Engine invariants, fast path, pluggability        | **CONFIRMED**, redesigned around `detect`/`repair`                                                                                              | D-5, D-8, D-9    | N3, N9, N10   |
| §5     | "No rule may log, throw, or perform I/O"          | **CONFIRMED**, extended to "never mutate"                                                                                                       | D-4a, D-8        | N11           |
| §6     | Package shape, plugin contract                    | **CONFIRMED**, extended with settings and peers                                                                                                 | D-15, D-16, D-17 | N13, N15, N18 |
| §6     | Idempotence guard, disposal restores              | **CONFIRMED**, `Symbol.for` chosen                                                                                                              | D-16             | N18           |
| §7     | Per-rule isolation                                | **CONFIRMED**                                                                                                                                   | D-8              | N11           |
| §7     | Engine invariants with fake rules                 | **CONFIRMED**                                                                                                                                   | D-9              | N9            |
| §7     | Streaming identity test                           | **WRONG as written**                                                                                                                            | D-6              | N16           |
| §7     | Cross-model fixtures                              | **CONFIRMED**                                                                                                                                   | —                | N12           |
| §7     | Integration on both call paths                    | **CONFIRMED**                                                                                                                                   | D-2              | N19           |
| §7     | Fuzz invariant phrased in `tool_use`              | **MISNAMED** — that tag never appears internally                                                                                                | D-11             | N11           |
| §8     | Prototype patch lost on upgrade                   | **CONFIRMED**, two guards added                                                                                                                 | D-3, D-17        | N17           |
| §8     | Double-patching on HMR                            | **CONFIRMED**                                                                                                                                   | D-16             | N18           |
| §8     | Over-sanitizing                                   | **CONFIRMED**, mitigated by per-rule defaults                                                                                                   | D-12, D-15       | N13, N18      |
| §8     | Prefer landing upstream in `buildRequest`         | **WRONG TARGET**                                                                                                                                | D-18             | N21           |
| §9     | Definition of done                                | **AMENDED** — §D supersedes                                                                                                                     | §D               | G1            |
| §10    | Out of scope                                      | **CONFIRMED**, unchanged                                                                                                                        | —                | —             |

### Objective → deliverable

| Objective element                              | Where                                                                     |
| ---------------------------------------------- | ------------------------------------------------------------------------- |
| Verify every falsifiable claim                 | §0.1–§0.4, and this matrix                                                |
| Evaluate each decision point with alternatives | §A.1–§A.8 (20 decisions, each with **Decision** / **Why** / **Rejected**) |
| Redesign around separated detection and repair | D-8, D-9 (`detect`/`repair`, `check`/`heal`)                              |
| Per-rule enable/disable and settings           | D-15 (`Config`, `z.dict`, `strictRuleIds`)                                |
| Node-based workflow with gates and acceptance  | `WORKFLOW.md` — 21 nodes, 2 gates, write-scope map, §4 traceability       |

---

## F. Where to heal — the four candidate seams, re-examined

Prompted by the question "can we sanitize the log on save, or what is the most
efficient and least intrusive way to auto-heal?" Every option below was located
in the installed source and, where it matters, measured.

### F.1 The save path, exactly

```
live.blocks()                                  ← the fabricated block exists here
  └─ createAssistantMessage({ content, source })
      └─ session.append("assistant/message", { turn, step, message, usage, stream })
```

`dsh-agent-loop/lib/index.js:1131-1148`. There **is** a clean seam before the
append, so sanitize-on-save is technically possible.

### F.2 Why sanitize-on-save is the wrong choice — and it is not a style objection

The durable event carries the assembled `message` **and** the raw `stream`.
Verified on the real incident event (`seq 4810`):

```
event keys      : ['message', 'step', 'stream', 'turn', 'usage']
message content : ["reasoning", "text", "text", "tool-call"]
the block       : [{"type":"tool-call","id":"call-3","name":"","arguments":""}]
stream present  : True | records: 12
stream has bare block-start idx3: True
stream has tool-call-delta      : False
```

So sanitizing `message` on the way in produces an event that **contradicts
itself**: the assembled message says the model emitted a valid call, while the raw
chunks beside it show a bare `block-start` that produced nothing.

Nothing reads `stream` today — a repository-wide search finds no consumer, and the
harness says so itself (`dsh-session/lib/types/index.d.ts:159-160`):

> Embedded Assistant streams remain opaque until a stream consumer or storage
> verifier reads them.

That phrasing is the argument, not a reassurance. The field is _waiting_ for a
consumer or a verifier; the day one lands, every session whose `message` was
sanitized on save becomes internally inconsistent, and a replay from `stream`
regenerates the very block the sanitizer removed. Writing a contradiction into a
durable record and relying on nobody reading it yet is a trap set for a future
maintainer.

To sanitize on save _consistently_ you would have to rewrite `stream` too, at
which point the log is no longer a record of what happened, and the forensic
evidence of the degenerate generation is gone. That is the outcome SPEC §3 exists
to prevent, and the reason has not changed.

It also does not fix the actual damage: sessions **already** poisoned, which is
the entire population the repair is for.

### F.3 The four options, ranked

| #   | Where                                             | Fixes existing poison? | Touches the log?                  | Cost             | Verdict                                                 |
| --- | ------------------------------------------------- | ---------------------- | --------------------------------- | ---------------- | ------------------------------------------------------- |
| 1   | `BlockAssembler.assemble()` — prevent fabrication | no                     | no                                | zero at dispatch | **Do it** — upstream, written and verified              |
| 2   | `streamWithRegistration` — repair at dispatch     | **yes**                | no                                | 0.72 ms p50      | **Do it** — this plugin                                 |
| 3   | `session.append` — sanitize on save               | no                     | **yes, and self-contradictorily** | ~0               | No, per F.2                                             |
| 4   | `createAssistantMessage`                          | no                     | yes                               | low              | No — broadest blast radius of all, and same F.2 problem |

Options 1 and 2 are complementary, not alternatives: 1 stops new poison, 2
recovers from existing poison. Both are built. Neither is a substitute for the
other, because only 2 reaches backwards in time and only 1 stops the cause.

### F.4 "Most efficient" is already satisfied — measured, not assumed

Real 2 343-message incident history, after the zero-copy pass (§3j):

| operation                                   | p50         |
| ------------------------------------------- | ----------- |
| `heal(clean, 2 342 msgs)` — the common case | **0.28 ms** |
| `heal(poisoned, 2 343 msgs)`                | **0.34 ms** |

The clean path returns the **input array reference**, and every message in it is
the input object — so it copies no list and no message. It does still allocate the
surviving-tool-call id set, ~84 KB, which is the orphan rule's index rather than a
copy; §3j bisects the cost by rule set and attributes all of it there.

Sub-millisecond, on the largest real history available, against a model call
measured in seconds. There is no efficiency problem to solve.

The figures here were 0.72 / 0.86 ms before the zero-copy pass. They are recorded
as the same measurement taken twice rather than as two different claims, because
the first set was taken with a projection that silently dropped ten system
messages (TESTPLAN §3m).

**The one optimisation that would help is not worth taking.** Memoising per
session — "verified clean at N messages, only check the delta" — would cut
0.28 ms to roughly nothing, at the cost of making the engine stateful. That state
would have to be keyed by session, invalidated when a message is replaced rather
than appended, and made safe under the concurrent requests the engine is currently
free of. Trading a tested statelessness property for an invisible saving is a bad
trade, so it is declined rather than deferred.

### F.5 Least intrusive, precisely

The current patch touches **one method**, at the last point before dispatch, and
changes only the value of one argument. It does not wrap the stream, does not run
on the response path, does not touch persistence, and adds no `await`. On a clean
request it forwards the identical object.

For comparison: option 4 would intercept every assistant message the harness ever
constructs, including ones unrelated to any tool call; option 3 would sit on the
persistence boundary that every event type crosses.

### F.6 If prevention lands upstream

Then the dispatch repair stops firing on newly-produced poison but stays correct
for two cases that remain: model-emitted empty names (which no assembler fix can
prevent), and histories poisoned before the fix. The plugin's own audit tooling —
`pnpm run audit:session` — tells you which sessions still need it, without a
provider call.

---

## G. The rule interface, after the zero-copy pass

The zero-copy work (TESTPLAN §3j) required changing what a rule is handed. This
records why, and what was rejected.

**Decision.** A rule's `detect(target, ctx)` receives:

- **target** — a content rule gets its **block**; a message rule gets its
  **message**. Both already exist; the engine builds neither.
- **ctx** — a discriminated context. For content: `messageIndex` and `blockIndex`.
  For a message rule: `index`, `messages` (the surviving list), and
  `survivingToolCallIds`. The object is **reused** across calls in a pass.

**Why.** The previous shape passed one freshly built object per message, holding
the message, its role, its content, its tool-call id, and the whole list. Every
field a rule read was copied out of the message into a wrapper that was discarded
immediately. On the real 2 342-message history that was ~219 KB per call — for a
plugin whose clean path is supposed to cost nothing.

**Rejected: a per-message view object, kept for ergonomics.** It is the shape that
reads best in a rule and it is what the first design used. It is also the single
largest allocation in the pass, and "the clean path allocates nothing" is a
property worth more than the ergonomics.

**Rejected: passing a mutable, reused _input_ object** (message plus coordinates
in one reused bag). It saves the same allocation but hands a rule a value that
changes underneath it — a rule that stashed `detail: input` would silently keep
the last message it saw. Reusing only the **context** keeps the target a real,
stable object, so the footgun is confined to the field the contract explicitly
names as non-retainable.

**Rejected: memoising per session** so the surviving-id set is built once. It
would remove the remaining 84 KB, at the cost of making the engine stateful —
keyed by session, invalidated when a message is replaced rather than appended, and
made safe under concurrent requests. The engine's statelessness is a tested
property (TESTPLAN §2.4); trading it for 84 KB of short-lived garbage is not worth
it.

---

## H. Session-surface projection: what it can and cannot express

Added after a review of `@deepseek-ai/dsh-session@0.2.1-alpha.5`. The reactive
path writes `surfaceManager._state.projectedMessages`, and reading the fold shows
two constraints the first implementation did not honour.

**H-1 · The projection replaces a message; it cannot remove one.**

**Decision:** the reactive path projects **content** repairs only. It counts
whole-message drops as `unprojectable` and reports them, and the hook retries
only when `projected > 0`.

**Why:** `projectedMessages` is a `Map<SessionSeq, Message>`. The fold consults
it as a replacement — `deriveEventMessage` returns the mapped message when the
seq is present (`dsh-session/lib/types/surface.js:75-77`) — and a `tool/result`
otherwise always derives a message (`:98`). The **projection** has no "absent"
state: a missing entry means "use the durable event". (An event can itself derive
nothing — an empty `system`/`developer`/`assistant` message does — but that is a
property of the event, not something a projection entry can request.)
Removing a node from `state.nodes` needs a surface **replacement**
(`applySurfacePlan`, `:442` commits the projected map; replacements splice
`state.nodes`), which rewrites the durable log. That is §10 of `SPEC.md`, and it
stays out of scope.

**Consequence:** the empty-name incident's primary repair (dropping the fabricated
call block) projects, and the reported interleaved-turn 400 is a content
replacement too, so it projects and retries (§I). The cascade repair (dropping the
`role:"tool"` result whose call was dropped) does not project. Previously the hook
retried on **any** repair count, which for a message-only pass re-sent a
byte-identical request. It now declines that retry and says why.

**Rejected: fabricating an empty replacement message** to neutralise a dropped
tool result. Every provider treats an empty user/assistant turn differently, and
some reject it; inventing content is a worse failure than a stranded result that
the protocol may accept.

**Rejected: a one-shot seam repair for the retry request only.** It would make the
retry clean while leaving every later request poisoned — the exact failure the
reactive path was designed to avoid (§4.2 above).

**H-2 · Neither list may be zipped by index: the surface has its own alignment.**

**Decision:** `repairSessionSurface` maps messages to surface sequences through
the harness's `surfaceManager.deriveEventMessage` (the same function
`deriveMessages()` folds with), aligns the healed list through `heal.applied`
drops, checks that the drop count equals the healed list's shrinkage, and writes
**nothing** when no exact mapping exists.

**Why:** two independent gaps break positional pairing.

1. A whole-message drop shortens `healed.messages` while `surface.nodes` keeps a
   node per original message. The first implementation zipped
   `nodes[i] ↔ healed.messages[i]`: for `[user, assistant(bad call), tool(result),
   assistant, user]` it projected the later assistant message onto the tool
   result's seq and the following user message onto the assistant's seq —
   duplicated content under the wrong sequences.
2. Independently, `messages[i]` is not `nodes[i]` even before healing:
   `Session.deriveMessages` (`dsh-session/lib/index.js:1672-1687`) walks
   `surface.nodes`, calls `deriveEventMessage` on each, and **pushes only the
   non-null results**. A max-tokens step appends an empty `assistant/message`
   event, which derives to `null` (`lib/types/surface.js:88-96`); the node stays
   in the surface. With `nodes = [empty, bad, result]` and
   `messages = [bad, result]`, index pairing wrote the repair onto the _empty_
   node — making an invisible turn visible as a duplicate assistant message —
   while the defect stayed in place, and the hook then retried.

So the sequence for each message comes from the harness's projection, the healed
list is aligned through `applied`, and any disagreement (drop count vs. shrinkage,
projection count vs. message count) is a refusal, not a guess.
`test/command.test.ts` pins both shapes, the unprojectable count, the unaligned
refusal, and that nothing is ever written to the empty node's sequence.

**Rejected: dropping the projection entirely when any message rule fires.** The
content repair is still worth projecting, and refusing it would leave the session
rejected over a defect the plugin can fix.

---

## I. Interleaved tool calls: the reported 400 and its repair

Added after the reported failure was traced to its durable log and reconstructed
wire body, correcting an earlier reading of the same error text (§I.5 records the
sibling class that reading actually described). The plugin's subject up to this
point was one defect — an empty tool name. This section records the second
provider-fatal shape, the rule that repairs it, and the engine changes it forced.

### I.1 The failure, traced

The reported provider error was:

```text
messages.615.2: `tool_use` ids were found without `tool_result` blocks
immediately after: call_c0ab… Each `tool_use` block must have a corresponding
`tool_result` block in the next message.
```

Read literally, it says a result is missing. It is not. The failing session — cwd
`axisnomad`, session id `946848c8-eac5-488b-8f26-34ec9239a70b` — persisted the
failure itself: three `assistant/attempt` events (seq 9036, 9051, 9063 — turns 87,
88, 89) carry the same 400 text, each with its own request id; the reported one is
`2bcd91b1-6b63-4497-bcdb-9e504b09246a` at seq 9051, and the matching `turn/end`
(seq 9053) carries it too. The provider was the native DeepSeek Messages adapter
(`deepseek-account`, base `https://api.deepseek.com/anthropic`). The pi-ai routes
synthesise a "No result provided" tool result for an orphaned call
(`@earendil-works/pi-ai/dist/api/transform-messages.js:155`); this route's own
serialiser rejects an unmatched `tool_result` outright
(`dsh-llm-deepseek/lib/index.js:1701-1702`), and it accepted the reconstructed
body — so every result really did have a matching call.

Reconstructing the failing request from the log prefix (cutoff = that attempt) by
applying the runtime's `projectToolUpdates` developer-message projection and then
the adapter's own `serialize()`, and healing with the shipped rules before
serialising again:

- The faithful body has **968** wire messages, and the identified assistant turn
  sits at **0-based wire index 615 — exactly the server's `messages.615`** — with
  `call_c0ab73a25a4a4ac696633759` at content block `.2` in the server's 1-based
  numbering (0-based block 1). Its content types are
  `["thinking", "tool_use", "text", "tool_use"]`; the second call is
  `call_a2ec05782c8549308755f35f`.
- The next wire message is a user turn with **two** `tool_result` blocks, pairing
  exactly those two ids. Nothing is unanswered.
- Healing applies exactly **one** fix: `tool-call-order:replace` at derived message
  687, block index 2 — "tool calls are not a contiguous final run: content block 2
  follows a call …". No message is dropped and the healed wire body has the same
  count (968). The healed turn's types are
  `["thinking", "text", "tool_use", "tool_use"]`; both tool ids and both results
  are untouched.

The ordinal match is exact once the reconstruction uses the runtime's own
developer-message projection; the call id plus the block index remain the stable
identifiers, since the ordinal only lines up under that projection.

A sweep of every `session.v4.jsonl.zstd` log on the machine (695 at scan time,
using the installed harness's own `foldSurface`/`deriveEventMessage`) found **24**
assistant messages with non-call content after a call, spread over **6** sessions,
and **0** closed-history unanswered calls. The reported session's turn is the only
one ever routed through the native DeepSeek route.

`node scripts/audit-session.ts` on that session reproduces the repair offline:
derived 2 460 messages (naive fold: surface replacements not applied),
`interleavedMessages: 1` before and `0` after, `applied: 1`, input unmutated,
idempotent, `PASS`.

**Status:** the diagnosis is measured, not speculative — the error text is
persisted and the wire body is reconstructed with the runtime's developer-message
projection and the adapter's own serialiser. One
step is inferred: the validator's block-order walk (that it expects each `tool_use`
to lead directly to its result) follows from the error text and from the canonical
`[thinking?, text?, tool_use…]` shape the replay paths produce; it is not read from
provider source. The acceptance remains offline: no live provider 400→200 was run
for this class (the route/credentials were not exercised). TESTPLAN §5 C10 records
the gap.

### I.2 Why the repair is a reorder, not a deletion or an insertion

**Decision:** `tool-call-order` replaces the assistant message with its content
reordered to `[...nonCalls, ...calls]`, stable within both groups. Every block
survives.

**Why:** the turn is not malformed data. Every block is real model output, and the
calls are correctly paired in the next message; the validator walks the turn's
blocks in order and expects each `tool_use` to lead directly to its result, so text
between calls is read as a missing result. Dropping the interleaved text would
silently delete assistant output; inserting a result is impossible twice over —
there is nothing missing to insert, and `RepairDecision` is keep/drop/replace with
no request-level path that could add a message (§H-1). Moving the calls into one
contiguous final run is the smallest change that makes the turn acceptable to that
walk; the unit matrix pins the invariant (`test/rules/tool-call-order.test.ts:159-233`).

**Rejected: drop the interleaved block.** It "fixes" the validator at the cost of
losing content the model saw itself write, and it is a bigger change than the
defect requires.

**Rejected: rewrite the durable turn.** Out of scope by design (§H-1, §10 of
`SPEC.md`), and unnecessary: a content replacement expresses the reorder, and the
reactive projection of §H-1 can write it.

### I.3 Why there is no tail guard

**Decision:** `tool-call-order` judges every assistant message it is shown; unlike
`orphan-tool-call`, it has no boundary exemption.

**Why:** interleaved content is a property of a **settled** message. The assembler
persists an assistant message only once the stream finished, so an in-flight
attempt is not part of derived history; there is no live shape in which a correct
message momentarily looks interleaved. The tail guard exists for the orphan class
because a pending call legitimately ends a live transcript — a partially written
turn cannot be shown to the rules at all (`src/rules/tool-call-order.ts:36-42`).

**Measured vs inferred:** "an in-flight attempt is not in derived history" is
inferred from the assembler's commit point and exercised through the replay path
(`test/replay.test.ts:265-311`); no live mid-stream dump was captured.

### I.4 The cost: replay metadata degrades for that one message

**Decision:** accept the reorder's cost — native replay signatures for the
reordered message — instead of preserving metadata that no longer index-aligns.

**Why:** `source.replayState.blocks` is index-aligned native-signature metadata, and
a reorder invalidates that alignment. Both shipped adapters degrade exactly that
message to provider-neutral history rather than failing the request:
`dsh-llm-deepseek`'s `validateReplay` rejects a block-type mismatch at the same
index, and `readReplay` catches `INVALID_REPLAY_STATE` as a degrade
(`dsh-llm-deepseek/lib/index.js:1504-1534`); `dsh-llm-pi-ai`'s `toPiAssistant`
falls back to `foreignAssistant` when the replay envelope fails validation
(`dsh-llm-pi-ai/lib/index.js:242-253`). So the price is that one message's native
signatures, not a rejected request — and the incident's message was cross-provider
(`qoder-cn` → the DeepSeek route) and already degraded.

**Rejected: repair at the adapter level.** The provider's requirement is about the
wire shape; an adapter-side reorder would be a second patched seam, and it would
lose the same signatures anyway.

**Measured vs inferred:** the adapter fallbacks are code facts read from the
installed 0.2.1-alpha.5 packages, not provider probes.

### I.5 The sibling class: a genuinely unanswered call

**Decision:** keep `orphan-tool-call` enabled by default, with its tail guard, while
documenting that the reported incident is **not** its shape.

**Why:** the same provider wording is emitted when a result really is absent, and
that state is unrecoverable for a repair — nothing can insert the missing result.
The rule drops the call and keeps the rest of the turn; it is a cheap neighbour
scan and a block-level repair, so it projects and retries like the others. The
v4-log sweep found **zero** closed-history instances: the harness's own recovery
currently prevents the shape in normal flow. Unobserved is not impossible — the
class is one adapter regression away — and a disabled rule would make the next such
400 a manual recovery.

**Corrected belief:** this section previously presented the orphan class as the
reported failure. That was a plausible reading of the error text, and it was wrong:
the reconstructed body paired both ids. The rule keeps its tests and its place in
the set; the claim about the incident was corrected, not the repair. The sibling is
why the error wording is misleading in the first place.

**Empty content.** A turn left with no blocks becomes `content: []`. That is safe
before the wire on every adapter path the harness ships, read from the installed
0.2.1-alpha.5 packages: pi-ai's Anthropic conversion skips an assistant whose block
list is empty (`@earendil-works/pi-ai/dist/api/anthropic-messages.js:1177-1178`),
its OpenAI-compatible conversion skips an assistant with no content and no
`tool_calls` (`dist/api/openai-completions.js:1061-1069`), and `dsh-llm-deepseek`
skips an empty user/assistant turn
(`@deepseek-ai/dsh-llm-deepseek/lib/index.js:1684`). These are code facts, not a
provider probe; they say no provider ever sees the empty turn on these paths. That
is why the disabled `empty-assistant-message` rule is not required for this repair.

### I.6 The engine changes

**Decision:** three engine properties, each forced by the shipped rule set.

1. **Later message rules see earlier message replacements** (materialised list).
   The message rules form a cascade — `tool-call-order` normalises the turn, then
   `orphan-tool-call` removes an unanswered call, then `orphan-tool-result` removes
   the result that lost its call — and it must land in one pass. Seeing only drops
   would leave the stranded result in the healed list: a provider-invalid history on
   the first pass, and `heal(heal(x)) ≠ heal(x)` on the second. The list copy is paid
   only when a replacement happened (`src/engine.ts:391-413`), and a non-message
   replacement is ignored for later rules rather than crashing them (`:404-413`).
2. **`listIndex`** — the position in the surviving list, next to `index`, the
   original coordinate a finding reports and the surface alignment needs. Once an
   earlier rule dropped a message the two differ, and both orphan rules read their
   neighbours (`src/types.ts:74-89`, `src/engine.ts:419-443`,
   `src/rules/orphan-tool-call.ts:104-111,133`).
3. **The surviving-id set is lazy** (`src/engine.ts:362-384`). Only
   `orphan-tool-result` reads it. Building it eagerly for every message rule turned
   a derived index into one allocation per rule, and once a third message rule
   became enabled that pushed a clean pass over a tool-call history past the
   zero-copy gate (`test/scale.test.ts:284-303`). The context field is now a getter:
   one set per rule pass on first read, none when no rule asks.

**Rejected: make `heal()` run twice internally.** It hides the cascade defect, and
`check()` would still not describe the cascade.

**Rejected: keep the id index eager and relax the gate.** The gate is the property
("the only per-message allocation left is the surviving-id index"); relaxing it
would trade a measured invariant for a few lines of engine convenience.

**Evidence:** the one-pass cascade and replacement visibility
(`test/engine-replace.test.ts:401-575`), the reported incident through the shipped
rules (`:577-646`), the reactive projection and retry
(`test/reactive.test.ts:306-334`), the replay fixture
(`test/replay.test.ts:265-311`), the independent audit
(`test/session-invariants.test.ts:202-235`, `test/command.test.ts:690-786`), the
zero-copy gate (`test/scale.test.ts:284-303`), and the four new mutants
(`scripts/mutate.ts:119-127,336-356`) — the eager rebuild is caught by the scale
gate, the three `tool-call-order` mutants by the rule's unit matrix.

## J. Naming: the plugin is `dsh-healer`, and the product is called _Heal_

The rename from `dsh-heal` to `dsh-healer` was half a rename. The package, the
Cordis `name` export, the patch row and the GitHub repository all moved; what did
not move was the publishing surface around them — no detail document, no feature
preview, a settings card with two switches nothing read, and a 450-line README
standing in for all of it. So the question "is `heal` better than `healer`?" was
asked at the wrong layer. The package name is settled by the registry; the
display name is settled by the command; the drift was in between.

### J.1 What the registry says — queried 2026-11-06

`npm view` was not usable from this machine (EPERM on the npm cache), so the
answers come from `https://registry.npmjs.org/<name>` directly. `TAKEN` means the
registry returns a manifest, not that the name is similar.

| Name                                                                                                                  | State                       | Who holds it                                                                                                     |
| --------------------------------------------------------------------------------------------------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `dsh-healer`                                                                                                          | **TAKEN — by this project** | `viztor`, `0.1.0`, published 2026-10-16                                                                          |
| `dsh-heal`                                                                                                            | **TAKEN — by someone else** | `dushaobindoudou`, `0.0.1`, _"Heal - the four-letter fix - name reserved; first release in development"_         |
| `heal`                                                                                                                | TAKEN                       | `1.0.6`, _"generate node.js project automatically"_                                                              |
| `healer`                                                                                                              | TAKEN                       | `0.0.0`, a reserved placeholder                                                                                  |
| `autoheal`                                                                                                            | TAKEN                       | `0.0.22`, _"GPT Test driven development. Automatically fix tests and guide GPT…"_ — a different auto-fix product |
| `sessionkit`                                                                                                          | TAKEN                       | `1.0.0`, _"Session memory management SDK for any AI tool"_ — a neighbouring concept                              |
| `sessionfix`, `dsh-autoheal`, `dsh-sessionfix`, `dsh-sessionkit`, `session-heal`, `session-healer`, `dsh-session-fix` | free                        | —                                                                                                                |

The decisive row is the second one. Another DSH plugin author already publishes a
package called `dsh-heal`. Moving this project back to `dsh-heal` is therefore not
a rename but a name collision inside the same host ecosystem, and it is not
available at all. Every bare word (`heal`, `healer`, `autoheal`, `sessionkit`) is
taken by an unrelated package, which means the only naming freedom left is the
`dsh-` prefix — the part that is already correct.

### J.2 The candidates, and why three of them are wrong

| Candidate           | Verdict    | Reason                                                                                                                                                                                                                                                                                                          |
| ------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dsh-healer` (keep) | **chosen** | Published and owned; the `dsh-` prefix is the only namespace left; "healer" is the agent noun for the thing that heals a request.                                                                                                                                                                               |
| `dsh-heal`          | reject     | Held by another DSH plugin author. Also reads as a verb where the plugin list expects a capability.                                                                                                                                                                                                             |
| `dsh-autoheal`      | reject     | Free, but redundant twice over: the plugin is automatic by construction (nothing in it is ever invoked by hand before a failure), and `autoheal` is an existing auto-fix product on npm. A name that needs "auto" in front of "auto" is a name that undersells the mechanism.                                   |
| `dsh-sessionfix`    | reject     | Free, but **wrong**: this plugin never fixes a session. The durable log is explicitly out of scope — `repairSessionSurface` writes an in-memory projection and `src/index.ts` never rewrites history. A name promising session fixes invites the misunderstanding that the README spends its length correcting. |
| `dsh-sessionkit`    | reject     | Free, but a category error: a kit is a toolbox of tools, and this is one seam in one request path. `-kit` also collides with `sessionkit` on npm.                                                                                                                                                               |

### J.3 The display name is not the package name

`Heal` stays as the title in `locale/en.json`, `locale/zh.json`, the settings card
and `/heal`. This is not a compromise; it is the only spelling that matches what
the user types. A plugin list card that says "Request repair" beside a command
called `/heal` would create the drift it was meant to remove.

That does depart from the built-in plugins, whose titles are all capability noun
phrases — _Session search_, _Voice input_, _Git worktrees_, _Auto authorization
review_. The departure is deliberate and is recorded here rather than fixed: the
package name is immutable, so the choice is between an inconsistent card and an
inconsistent command. The card loses.

The name rules this leaves behind, enforced by `test/naming.test.ts`:

| Layer                                                   | Spelling                                                                                                                   | Enforced by           |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| npm name, Cordis `name`, patch `id`/`name`, GitHub repo | `dsh-healer`                                                                                                               | `test/naming.test.ts` |
| Display title, settings card, `/heal`                   | `Heal` / `heal`                                                                                                            | `test/naming.test.ts` |
| Type and config prefix                                  | `Heal*` (`HealConfig`, `HealMode`, `HealReport`, `HealableSession`, `HealDiagnostics`)                                     | review                |
| The engine noun (the thing that runs rules)             | `Healer`, `createHealer`                                                                                                   | review                |
| Development environment knobs                           | `DSH_HEAL_*` (`DSH_HEAL_LLM_MODULE`, `DSH_HEAL_ASSEMBLER_MODULE`, `DSH_HEAL_ASSEMBLER_FIXED`, `DSH_HEAL_ALLOW_NO_HARNESS`) | `scripts/`, `test/`   |
| The retired token `dsh-heal`                            | never appears                                                                                                              | `test/naming.test.ts` |

The env prefix keeps `HEAL` rather than `HEALER` on purpose: these are read by
`scripts/` and `test/` only, none is public API, and `DSH_HEAL_*` is shorter
without being ambiguous.

### J.4 What the audit actually found

The identifier layer was already consistent — the drift was in the publishing
surface, which is what a reader meets first:

1. **No detail document.** `locale/*.json` had no `meta.detail`, so the plugin
   page showed the one-line description and nothing else. Every built-in plugin
   ships `docs/DETAIL.md` + `docs/DETAIL.zh.md`.
2. **No feature preview.** No `docs/preview.svg` / `preview.zh.svg`, and the
   detail-image convention (640×300, self-contained, outlined lettering) was not
   met anywhere.
3. **`docs` was missing from `package.json` `files`.** Even with the two above
   fixed, the published tarball would not have carried them.
4. **Two settings switches read by nothing.** `dropEmptyToolNames` and
   `dropOrphanedResults` were declared in the schemastery `Config` and rendered
   by `src/client.ts`, and `resolveConfig` never looked at either. Flipping them
   changed no behaviour, and — because unknown top-level keys were also silently
   accepted, contrary to the module's own doc comment — the operator got no
   signal that the switch was inert.
5. **The reactive repair ignored `config.rules`.** The outbound seam honoured the
   resolved configuration; `repairSessionSurface` built its healer from
   `DEFAULT_RULES` with no options. A rule disabled in `cordis.patch.yml` still
   fired after a 400.
6. **`check` mode recovered.** Documented as audit-only, and it was the one mode
   that silently rewrote a live session's projection and asked the loop to retry.
7. **`/heal` silently changed the operating mode** to `heal` after a repair,
   which undid an explicit `/heal auto off` the moment someone audited a session.
8. **`/heal auto on` hard-coded `fail-safe`**, downgrading a `mode: heal` boot.

Items 4–8 are the "works consistently for auto fix sessions" half of the same
problem: three paths (the seam, the reactive hook, `/heal`) each resolved the rule
set themselves, and only one of them read the configuration. They now share a
single `healerOptions(config)` resolved once in `apply` — see §J.5.

### J.5 One resolved configuration, three consumers

`apply` resolves the configuration once and hands the seam, the
`agent/request-error` hook, `/heal` and the diagnostics **the same mutable options
object**. `applyWith` can also be called on its own (the tests and the `off` path
do), so it still resolves a config when none is supplied — but on the entry path
there is exactly one resolution and one object, and no consumer can hold a
different rule set from another. `engine.enabledRuleIds` is the single spelling of "which rules are
armed", replacing the three hand-written filters that had already drifted apart.

The legacy toggles from item 4 are folded into `rules` during resolution rather
than deleted, because `0.1.0` published them and the settings card still renders
them: `dropEmptyToolNames` is an alias for `tool-call-name`, `dropOrphanedResults`
for `orphan-tool-result`, and an explicit `rules.<id>.enabled` always wins. The
alternatives — remove the switches, or leave them inert and document it — were
both worse: the first breaks a published surface for no behavioural gain, and the
second ships a UI that lies.

Unknown top-level keys are now rejected, as the module always claimed. The
failure that motivates it is the quietest one in the plugin: a typo like
`modee: 'check'` used to leave `fail-safe` silently in force while the operator
believed audit mode was armed.

### J.6 Evidence

- `test/naming.test.ts` — the identity table above, including a scan for the
  retired token.
- `test/config.test.ts` — legacy-alias folding, explicit-`rules` precedence, and
  unknown-key rejection.
- `test/reactive.test.ts` — audit-only mode does not repair; a rule disabled by
  `rules` or by the legacy toggle does not fire on a rejected request.
- `test/command.test.ts` — `/heal` reports a defect it was configured not to
  repair and names the disabled rule; `/heal` never changes the mode;
  `/heal auto on` restores the configured mode; a second repair pass is a no-op.

### J.7 What the adversarial review caught

An independent review pass was run against the finished tree, and it found four
things this document would otherwise have claimed falsely. They are recorded here
because each one is a _class_ of defect, not a typo.

**1. `/heal auto on` and `/heal auto off` were decorative (fixed).** `install`
is handed a mode **getter**, and its `setMode` wrote a `dynamicMode` field that
getter never reads. The real value was `applyWith`'s `currentMode`, which nothing
ever reassigned on the installed path. So both commands printed success and
changed nothing: the seam kept rewriting in `heal` mode after `auto off`, and the
reactive hook kept retrying. Every `/heal` test used a mock controller with a
working `setMode`, and every reactive test used a boot mode, so nothing exercised
the join. Fixed by pointing the handle's setter at `currentMode`, and pinned by
four tests that drive the real `apply` and then call the seam and the hook
(`test/reactive.test.ts` → "a runtime mode change reaches the seam"), each of
which fails when the one-line fix is reverted.

**2. The settings card was restart-only (fixed).** Every `Config` field is
`.volatile()`, which is the Harness's contract for "this value may change while
the plugin runs"; the host commits the change without remounting and dispatches
`loader/volatile-update`. `apply` read the settings once and never subscribed, so
the two switches this session made real — and the mode control — would only have
taken effect after a restart. Fixed by subscribing, re-resolving the same raw
config (the volatile values live behind `.get()`), and rewriting the shared
options object in place, which the engine observes because it reads
`options.rules[id]` per pass. An invalid update keeps the previous configuration
and says so; a `mode: off` boot cannot be armed from the card and says that too.

**3. `check` mode contradicted `/heal` (fixed in the document).** The automatic
paths were gated on `check` — that was the defect §J.4 item 6 records — but the
manual command still wrote the projection, and the README claimed "no repair
happens in this mode". The resolution is a distinction worth stating: modes govern
**automatic** behaviour, and `/heal` is an explicit request, so it runs in every
mode including `check` and `off`. The README now says exactly that instead of
claiming a read-only mode while shipping a command that writes.

**4. The privacy guard was hiding a real leak (fixed).** `test/no-machine-paths.ts`
carried this author's real home directory — a username and an internal project
name — in its own doc comment, from the first commit of a public repository, and
could never report it because the guard excludes itself. The literal is not
repeated here: writing it down again would re-leak it, which is the whole point. The example is now a
neutral placeholder, and the guard also scans `.svg` and `.py`, which this session
added and which it previously did not read at all.

One finding was deliberately **not** fixed: the settings card renders the raw
legacy boolean, so a profile that disables `tool-call-name` through
`rules.<id>.enabled: false` still shows the switch as on (the effect is correct;
the card is what lies). Making the card resolve rule state means giving
`lib/client.js` the config schema, which is a redesign of the hand-written bundle
rather than a fix; it is recorded as a known limitation instead.
