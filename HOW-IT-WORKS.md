# dsh-healer — how it works

A precise specification of the mechanism, accurate to the current source. Written
to be reimplementable: every predicate, ordering rule and identity guarantee below
is stated exactly as the code implements it, and every claim is exercised by a
test.

For _why_ each decision was made, see [`DECISIONS.md`](DECISIONS.md). For what is
and is not verified, see [`TESTPLAN.md`](TESTPLAN.md).

---

## 1. The one-sentence version

A host plugin keeps the model-visible history valid in three layers: it stops
`BlockAssembler` fabricating an unnamed tool call (the cause), it repairs the
session's message projection before each step's request is derived (the
symptom), and it keeps a narrow outbound seam patch for the one repair the
projection cannot express — a whole-message drop.

---

## 2. Where it hooks, and why there

### 2.0 The three layers

| Layer             | Hook                                          | Job                                                                                    | Why there                                                                                                                                                                                                          |
| ----------------- | --------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Cause**         | `BlockAssembler.prototype.assembled`          | Drop a tool-call block whose `name` was never streamed, instead of emitting `name: ""` | The assembler is where the malformed block is _fabricated_. A block that never exists never poisons a session, and the cascade that follows it (a stranded tool result needing a whole-message drop) never starts. |
| **Symptom**       | `agent/pre-step` → `repairSessionSurface`     | Repair the session's message projection before the request is derived                  | `dsh-agent-loop` builds the request from `session.deriveMessages()`, which applies the projection. Repairing the projection makes the request valid **by construction**.                                           |
| **Drop fallback** | `LlmRuntime.prototype.streamWithRegistration` | Rewrite the outbound request when a repair needs a whole-message drop                  | The projection map is `ReadonlyMap<SessionSeq, Message>` — it can replace a message's content but cannot remove one. A stranded tool result is the one repair that needs removal, so it needs the seam.            |

The layers are ordered by how early they act. The assembler prevents; the
projection repairs; the seam is the last resort. Each is independently
disposable, and `/heal doctor` reports all three.

### 2.1 The seam

```
LlmRuntime.prototype.streamWithRegistration(options, prepared)
```

Both request paths funnel through it:

```
agent-loop  llm.stream(request)              ─┐
            preparedCall.stream(request)     ─┼─► streamWithRegistration(options, prepared)
                                               │        │
                                               │        └─► ctx.waterfall(this, "llm/stream", options,
                                               │                              () => adapterStream(options, prepared))
                                               └─► adapterStream builds the wire payload
```

It is the **last point before the wire payload exists**, and the only point where
`options` can be replaced. It is now the _drop fallback_, not the primary path:
the projection hook repairs content defects before the request is derived, so the
seam only runs when a repair needs a whole-message drop.

### 2.1a Why the seam is not the primary path

The seam is host-wide: `streamWithRegistration` is the one method every
`llm.stream()` caller goes through, so the patch also sees the auto-review
reviewer's request, the session-title request, and the compaction request. Those
callers build their own message lists and parse their own output — the reviewer,
in particular, must receive exactly the request it built or its JSON decision
protocol breaks.

The projection hook has no such blast radius: it is per-session, it runs before
the request exists, and it cannot touch an auxiliary call. That is why it is the
primary path and the seam is the fallback.

The seam is also where the plugin's one **stream-level** exception lives. The
auto-review reviewer is an auxiliary call whose failure is not cosmetic — it runs
inside `tools/pre-execute`, and a throw there fails the tool call. The host
retries the agent loop's request but has no retry for an auxiliary call, so the
seam wraps that one purpose in a retry and leaves every other auxiliary call
untouched. See §2.5.

### 2.2 Why the obvious alternatives do not work

| Candidate                                    | Why not                                                                                                                                                                                                                                                                               |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.waterfall(…, "llm/stream", …)` listener | Cordis passes a fixed `args` array to listeners and the innermost callback closes over `options`. A listener's return value becomes the chain's result but cannot substitute the arguments, so replacing `options` is **structurally impossible** — the attempt would silently no-op. |
| `registerAdapter(providers, adapter)`        | Throws `DUPLICATE_ADAPTER` for any provider another adapter already owns, which is all of them.                                                                                                                                                                                       |
| `LlmAdapter.prototype.stream`                | The base class declares no `stream`; `PiAiAdapter.prepareCall` returns a closure over its own `streamWithSnapshot`, bypassing any `stream` override.                                                                                                                                  |
| Validating inside `buildRequest`             | Would fail the request locally while leaving the assembler free to fabricate the same malformed block again — and cannot repair already-poisoned histories.                                                                                                                           |

### 2.3 What the patch is

```js
LlmRuntime.prototype.streamWithRegistration = function (options, prepared) {
  const healed = heal(options.messages); // 1
  if (healed.messages === options.messages) {
    // 2  clean path
    return original.call(this, options, prepared);
  }
  const next = { ...options, messages: healed.messages }; // 3
  if (markers.isMarked(options)) markers.mark(next); // 4
  return original.call(this, next, prepared); // 5
};
```

Five properties, each load-bearing:

1. **The whole options object is passed on**, never a bare messages array.
2. **The clean path forwards the input object itself** — no spread, no
   allocation, and the identity-keyed agent-loop marker is untouched.
3. **A repaired request is a new object** with every other field preserved.
4. **The marker is re-applied.** `markAgentLoopRequest` records the _exact object_
   in a `WeakSet`, so a spread loses it. Losing it makes
   `isAgentLoopRequest` answer `false` downstream, which skips
   `dsh-session-title`'s main-request path and fail-opens `dsh-agent-loop`'s
   request invariant.
5. **The return value is passed through untouched** — not wrapped, buffered,
   re-emitted or reordered — for every request except the one auxiliary purpose
   named in §2.5. The wrapper is a plain synchronous function: no `async`, no
   `await`, no iteration on any other path. First-token latency is unchanged by
   construction.

### 2.4 Recovery: proactive projection, reactive fallback

The seam above runs on the way **out**. It cannot be the whole story, because a
history that is already poisoned will be rejected by the provider no matter how
carefully the request is assembled — and the patch sees a request, not a session.

Recovery therefore lives on two independent paths in `index.ts`.

**Proactive (`mode: heal`).** `agent/pre-step` runs before every step's request
is derived, and `dsh-agent-loop` builds that request from
`session.deriveMessages()` — which applies the session's message projection
(`dsh-session`'s `deriveEventMessage` returns the projected message when one
exists). Repairing the projection there makes the request valid by construction:

```
agent/pre-step
  └─ dsh-healer's listener
      ├─ repairSessionSurface(agent.session)
      │    ├─ derive the session's model-visible messages
      │    ├─ heal them
      │    ├─ align the healed list through `applied` (never by index)
      │    └─ project each **content** repair into
      │       session.surfaceManager._state.projectedMessages
      └─ return next() — the loop then derives the request from the repaired projection
```

**Reactive (`mode: fail-safe`).** The provider rejects the request, and the loop
dispatches a waterfall:

```
provider rejects the request
  └─ dsh-agent-loop dispatches ctx.waterfall("agent/request-error", …)
      └─ dsh-healer's listener
          ├─ is the failure a recoverable invalid-request rejection?
          ├─ repairSessionSurface(agent.session)
          └─ return { kind: "retry" } only if a projection landed
              └─ agent-loop re-derives the request and retries
```

Four consequences are load-bearing:

- **The repair is durable for the session, not just the request.** The projection
  is what `deriveMessages()` folds, so every later request — including auxiliary
  calls such as compaction and titling — sees clean history. The append-only log
  on disk is never rewritten, so sequence numbers and the GUI projection cache
  stay consistent. All three provider-fatal repair shapes are content
  replacements, so all three project: the interleaved turn (a reorder), the
  empty-name call and the unanswered call.
- **Neither the healed list nor the message list is positionally aligned with
  the surface.** Two independent gaps cause that. A rule that drops a whole
  message shortens the healed list while the surface keeps a node per original
  message; and `deriveMessages()` drops any surface node that projects to nothing
  — a max-tokens step appends an empty `assistant/message` that does exactly
  that — so `messages[i]` is not `nodes[i]` even before healing. Zipping by index
  therefore writes a repair onto the wrong sequence: at best it duplicates later
  content, at worst it makes an invisible empty node visible while leaving the
  defect in place. The alignment is taken from the harness's own
  `deriveEventMessage`, and the healed list is aligned through `applied`; when
  neither yields an exact mapping, nothing is written.
- **A whole-message drop cannot be projected at all, so it is reported, not
  retried.** `projectedMessages` is a `Map<seq, message>` consulted by
  `deriveEventMessage` as a _replacement_; it has no "this node produces nothing"
  state, and a `tool/result` always derives a message. Removing a node needs a
  surface replacement, which rewrites the durable log — explicitly out of scope
  (§10 of `SPEC.md`). The hook therefore retries only when a projection actually
  landed: a pass that changed nothing projectable would re-send a byte-identical
  request and be rejected identically. The counts are reported by `/heal` and in
  the hook's log lines, so a partial repair is never silent.
- **The seam must not swallow the error.** An earlier revision did exactly that:
  it watched the chunk stream for a provider error, healed, and retried _inside_
  `streamWithRegistration`. The retry succeeded, so `dsh-agent-loop` never saw a
  failure, never dispatched `agent/request-error`, and the session was never
  repaired — leaving every subsequent request to pay a failed round-trip plus a
  fresh heal, forever. `fail-safe` now passes the stream through by identity, and
  `test/patch.test.ts` pins that: it asserts the returned value _is_ the provider
  stream, not merely an equivalent one.

### 2.5 The one auxiliary call that is retried

`dsh-experimental-auto-review` reviews every tool call before its body runs. Its
review is an ordinary model call — `ctx.llm.stream({ purpose: "auto-review", … })`
— and its result is a one-line JSON decision. When that call ends in a terminal
error, the plugin converts it into `AutoReviewFailedError`, and the tool body is
never executed.

The asymmetry that made this worth fixing is measurable. On 2026-11-20, one live
session (the keshangxian workspace, `session-65579c8e…`) ran on the Command Code
route while it was intermittently resetting HTTP/2 streams
(`NGHTTP2_ENHANCE_YOUR_CALM`):

| caller                   | transport failures | recovered | failed tool calls |
| ------------------------ | ------------------ | --------- | ----------------- |
| agent loop's own request | 13 in 11 steps     | 11/11     | —                 |
| auto-review reviewer     | 6 in 53 tool calls | 0/6       | 6                 |

Both callers hit the same failure; only the agent loop retries it. The host's
retry layers are keyed on `agent/request-error`, which only the agent loop
dispatches (`dsh-agent-loop`), and the Command Code provider's transport budget
hangs off the same event. An auxiliary call emits neither, and
`experimental-auto-review` calls `ctx.llm.stream()` exactly once
(`dsh-experimental-auto-review/lib/index.js:494`, `:546-556`).

`reviewer-retry.ts` closes that gap at the seam, under three constraints:

- **Scoped.** Only a request whose `purpose` the policy names — `auto-review` —
  is wrapped. Session titles, compaction and every agent-loop request keep the
  identity pass-through.
- **Transient only.** It retries the five codes the host itself treats as
  transient for the agent loop (`EMPTY_RESPONSE`, `RATE_LIMIT`, `SERVER`,
  `TIMEOUT`, `TRANSPORT`). A protocol violation or a bad credential is surfaced
  immediately; repeating it would only delay the same answer. When the provider
  states its own back-off (`LlmFailure.providerRetryAfterMs`, from `Retry-After`),
  that value replaces the local delay — and a request for longer than the 2 s cap
  is declined rather than retried too early, which is what the host's own policy
  does for the agent loop.
- **Bounded and abortable.** Two retries, 250 ms → 500 ms, each cancelled by the
  caller's signal, inside a 60 s wall-clock budget — a `TIMEOUT` attempt may
  already have spent minutes, and retrying it twice would multiply the wait
  instead of shortening it. The chunks are buffered until an attempt finishes,
  because a retry after the consumer has seen a chunk would duplicate output; the
  buffer is capped at 1 MiB, past which the attempt is committed and never
  replayed.

When every attempt fails, the last failure chunk is replayed unchanged, so the
reviewer still fails closed: the tool body does not run. The layer removes a
spurious denial, never a real one. It follows the live mode: `/heal auto off`
stops it, and `check`/`off` never perform the extra request.

---

## 3. The rule contract

A rule is **two pure functions**, never a mutation. The engine drives both.

```ts
interface Rule {
  readonly id: string;
  readonly kind: 'content' | 'message';
  readonly enabledByDefault: boolean;
  readonly description: string;
  readonly roles?: readonly MessageRole[];
  /**
   * A content rule is handed one block; a message rule is handed one message.
   * Both already exist — the engine builds neither — which is what keeps a clean
   * pass allocation-free. The context is REUSED across calls: read it, do not
   * retain it.
   */
  detect(target: unknown, ctx: DetectContext): Finding | readonly Finding[] | undefined;
  repair(finding: Finding, ctx: RepairContext): RepairDecision;
}

type DetectContext =
  | { phase: 'content'; messageIndex: number; blockIndex: number }
  | {
      phase: 'message';
      index: number; // original coordinate (what a finding reports)
      listIndex?: number; // position in `messages`; differs once a message was dropped
      messages: readonly MessageLike[];
      survivingToolCallIds: ReadonlySet<string>;
    };

type RepairDecision =
  | { action: 'keep' }
  | { action: 'drop' }
  | { action: 'replace'; value: unknown };
```

**`detect` observes and reports. `repair` says what to do.** Neither mutates
anything. A rule never performs I/O, never logs, and never throws for input it
did not expect — a rule that throws would take down the whole request, which is
strictly worse than reporting nothing.

### 3.1 Two kinds, because the data shape differs

| kind      | target          | context                                                                  |
| --------- | --------------- | ------------------------------------------------------------------------ |
| `content` | **one block**   | `{ phase: 'content', messageIndex, blockIndex }`                         |
| `message` | **one message** | `{ phase: 'message', index, listIndex, messages, survivingToolCallIds }` |

`index` stays the original coordinate — the engine overwrites
`Finding.messageIndex` with it, and the surface alignment depends on it.
`listIndex` is the position of the message in the list the rule is handed; the two
differ once an earlier message rule dropped anything, so a rule that reads its
neighbours must use `listIndex`. The engine always supplies it; a test double may
omit it, in which case the two coincide.

A message rule reads `.content` and `.toolCallId` from the message it is handed,
and the list and ids from the context. The earlier shape put everything in one
per-message wrapper; §4.7 records what that cost and why it went. The context's
`survivingToolCallIds` is a **lazy getter**: the engine builds that set on first
read, once per rule pass, and only `orphan-tool-result` reads it (§4.3, §4.7).

Orphan detection _cannot_ be a per-block rule: answering either question — does
this tool result still have a matching call, and does this tool call have a result
in the next message? — requires the whole list. Forcing it into a per-block
signature would mean either a hack or a rule that silently does nothing.
`tool-call-order` is a message rule for the same reason of shape, though it needs
only the message it is handed.

### 3.2 Role scoping

```
roleAllowed(rule, role)  ⇔  rule.roles === undefined || rule.roles.includes(role)
```

A message outside a rule's `roles` is never passed to `detect`, and the skip is
recorded in `HealReport.skipped` as `{ ruleId, reason: 'role', messageIndex }`.

### 3.3 Enablement

```
isEnabled(rule, options)  ⇔  options.rules[rule.id] === undefined
                              ? rule.enabledByDefault
                              : options.rules[rule.id].enabled
```

A disabled rule is never called, and is reported once as
`{ ruleId, reason: 'disabled' }`.

---

## 4. The engine algorithm

`createHealer(rules, options)` returns `{ check, heal, rules }`. Both entry points
share one implementation, `runPass(rules, messages, options, repair)`, where
`repair` decides whether `repair()` is consulted at all.

### 4.0 Guard

```
if (!Array.isArray(messages))
  check → []
  heal  → { messages, findings: [], applied: [], skipped: [] }
```

Fail safe, not loud. This runs inside the outbound path of every model call, so a
malformed list is passed through untouched rather than becoming an exception the
plugin caused.

### 4.1 Partition rules

Walk `rules` in registration order. Disabled rules are recorded as skipped; the
rest are split into `contentRules` and `messageRules`, each preserving
registration order.

### 4.2 Content phase

For each message, **in list order**:

1. Compute the applicable rules: those whose `roles` admit this message's role.
   Every excluded rule records a role skip **once for this message**.
2. If none apply, the message's content is the original reference.
3. Otherwise, for each block, **in content order**:
   - Consult each applicable rule, **in registration order**, until one decides
     to drop.
   - For each finding the rule reports, the engine **overwrites the
     coordinates** — `messageIndex` and `blockIndex` come from the engine, not
     the rule. A rule supplies only `reason` and optional `detail`.
   - In detection mode, nothing more happens for that finding.
   - In repair mode, call `repair(finding)` and collect the decision.
   - Once a rule's decision is `drop`, later rules are not consulted for that
     block: the block is gone, so their findings would describe a message that no
     longer exists.
4. Fold the collected decisions for that block:

   | decisions                  | outcome                                      |
   | -------------------------- | -------------------------------------------- |
   | any `drop`                 | dropped (the first drop is the one reported) |
   | else any `replace`         | replaced (the **last** replace wins)         |
   | else (all `keep`, or none) | unchanged                                    |

5. Build the message's projected content **copy-on-write**: the output array is
   created lazily at the first change, from `content.slice(0, blockIndex)`, and
   subsequent blocks are appended. If nothing changed, no array is allocated and
   the original content reference is reused.

### 4.3 Message phase

For each message rule, **in registration order**:

1. The list is the post-content-phase list with every earlier message rule's drops
   **and replacements** applied. A replacement is materialised for later rules; a
   replacement value that is not a message is ignored, so a later rule sees the
   original rather than crashing on `.role` (the contract types the value as
   `unknown`).
2. `surviving` = all views not yet dropped, in original order.
3. `survivingToolCallIds` — a **lazy getter** over the surviving list: the set of
   ids carried by **assistant** `tool-call` blocks with a non-empty string id,
   computed on first read and cached until the next rule's list. One set per rule
   pass, and none for a rule that never asks; only `orphan-tool-result` reads it.
4. Record a role skip for every surviving view outside the rule's `roles`.
5. For each surviving view **in scope**, in order:
   - Hand the rule the message and a context carrying the post-content-phase
     list: `index` is the original coordinate, `listIndex` the position in
     `surviving`.
   - For each finding: in repair mode, call `repair(finding)`:
     - `keep` → nothing.
     - `replace` → record a **whole-message replacement** for that index.
     - `drop` → mark the index dropped.
   - A later message rule sees the reduced list, because `surviving` is
     recomputed per rule.

**Why replacements are materialised.** This is what makes the repair cascade land
in one pass. In the shipped set `tool-call-order` runs first: it replaces a turn
with the same blocks reordered, and the orphan rules then judge the normalised
turn. `orphan-tool-call` replaces an assistant message with its unanswered call
blocks removed; a result that answered nothing is then genuinely stranded, and
`orphan-tool-result` — the next rule — must see that, not the pre-replacement
message. Seeing only drops would leave the stranded result in the healed list: a
provider-invalid history on the first pass, and `heal(heal(x)) ≠ heal(x)` because a
second pass would remove it. The list copy costs nothing on the clean path: it is
built only when a replacement was recorded, which is the defect path.

**Why `listIndex` exists.** The engine iterates the full list and skips dropped
positions, so every message keeps its original index; that is what a finding
reports and what the surface alignment uses. Once a message was dropped, however,
the original index is no longer a position in the list the rule is shown. A
neighbour-reading rule (both orphan rules) that used `index` would look at the
wrong message — or miss the tail guard — so the context carries the position in
`surviving` separately.

**Why the id set is lazy.** It is a derived index only one shipped rule reads, and
a clean pass must not pay an allocation per message rule. The first version rebuilt
it eagerly for every rule; once a third message rule became enabled, that per-rule
set pushed the clean pass past the zero-copy gate (`test/scale.test.ts:284-303`).
The context field is now a getter: one set per pass on first read, none when nobody
asks. Building it eagerly again is a mutant the gate catches (§4.7).

> A message rule that is not `keep` must not be read as a drop. Treating every
> non-`keep` decision as a drop would silently discard a message the rule asked to
> rewrite — data loss, from misreading an explicit instruction.

### 4.4 Projection

Only when repairing **and** at least one fix was applied. Otherwise `messages` is
`undefined` and the caller reuses the input.

For each view, in order:

```
dropped            → omit
has replacement    → push the replacement (it supersedes content edits)
content unchanged  → push view.original        (identity preserved)
otherwise          → push { ...view.original, content: view.content }
```

### 4.5 Identity guarantees

| Situation                 | Result                                                                              |
| ------------------------- | ----------------------------------------------------------------------------------- |
| `check()`                 | Returns findings only. Never calls `repair`, never builds a message object or list. |
| `heal()`, nothing dropped | Returns the **input array reference**.                                              |
| `heal()`, some dropped    | Returns a **new array**; untouched messages keep their **object identity**.         |
| Input                     | Never mutated. Not even when it is not frozen.                                      |
| Second pass over output   | Zero findings, zero fixes, identical reference.                                     |

The last row is idempotence, and it is the property that makes the repair safe to
run on every request. It is an **engine** property for drops (the defect is gone)
and a **rule author's** obligation for replacements: a replacement must not
re-trigger its own detection.

### 4.6 Accounting

- `findings` — every detection from an enabled rule, content phase before message
  phase, in consultation order. Present in both modes.
- `applied` — what `repair` actually changed, with `action: 'drop' | 'replace'`.
  Only in repair mode.
- `skipped` — `{ ruleId, reason: 'disabled' | 'role', messageIndex? }`.

`check()` and `heal()` return the **same findings** for the same input. `heal()`
may additionally apply the orphan cascade, which detection cannot see: a result
only becomes orphaned once an earlier rule removes its call — the content phase
(`tool-call-name`), or an earlier message rule (`orphan-tool-call`), which is why
the shipped order puts the call rule before the result rule.

### 4.7 Zero copy — what the engine does not allocate

On a clean history a pass allocates **no message, no message list, and no
per-message wrapper**. Measured on the real 2 342-message history, one call after
a forced collection:

|                      | bytes    | per message |
| -------------------- | -------- | ----------- |
| `check(clean)`       | ~0.9 KB  | 0.4         |
| `heal(clean)`        | ~84 KB   | 36          |
| engine with no rules | ~0.85 KB | 0.4         |

These figures predate `tool-call-order` and the lazy id set: `tool-call-order` makes
one scan and allocates no array unless it reports, and the id set is now built only
when a rule reads it, so the shape of the result is unchanged — but the composite
byte figures were not re-measured.

Three decisions produce that:

1. **A rule is handed the thing that already exists** — a content rule its block,
   a message rule its message. The context carries the coordinates and, for a
   message rule, the surviving list and ids. An earlier design built a view object
   per message; that alone was ~93 KB on this history, for objects discarded
   immediately.
2. **The context is reused**, its fields rewritten between calls. The rule
   contract says read it, do not retain it — that is the trade that buys the
   allocation away, and it is stated in the type's doc comment.
3. **Everything optional is created on demand**: content overrides live in a map
   that is never created unless a rule changes something, the projected list is
   built only when that map exists, and the per-block decision list only when a
   rule actually reports.

The remaining ~84 KB is the **surviving-tool-call id set**. It is not a copy — it
is an index `orphan-tool-result` needs to answer its question in one pass rather
than a quadratic scan, and bisecting by rule set confirms it is the entire
remaining cost in that measurement. It is named here rather than left for someone
to rediscover. It is built **lazily**: one set per rule pass on first read, and
none when no rule asks. Eagerly rebuilding it per message rule is what pushed the
clean pass past the zero-copy gate once a third message rule became enabled — that
regression is a mutant the gate catches. The message-phase replacement copy (§4.3)
is taken only when a rule applied a replacement — the defect path — and neither
`tool-call-order` nor `orphan-tool-call` adds an index of its own.

Two things the earlier version did that look harmless and were not:

- **A role-skip entry per message.** On this history that was 2 498 diagnostics
  to say "these two rules never applied here" — an allocation _and_ a flood. It is
  now one entry per rule per role with a count: 6 entries.
- **A fresh empty list or outcome object per call.** `asFindings` returning `[]`,
  and the fold returning `{ dropped: false }`, are each one allocation on a path
  that runs thousands of times. Both are now shared frozen constants.

---

## 5. The shipped rules

| id                        | kind    | roles       | default | `detect` reports when                                                                                                                                                                                     | `repair`                                                                                                        |
| ------------------------- | ------- | ----------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `tool-call-name`          | content | `assistant` | **on**  | block type is `tool-call` or `tool_use`, and `name` is missing, non-string, or blank after `trim()`                                                                                                       | drop                                                                                                            |
| `tool-call-arguments`     | content | `assistant` | off     | block type is `tool-call` or `tool_use`, and `arguments` is not a string, or does not parse to a non-null, non-array object                                                                               | replace with `{ ...block, arguments: '{}' }`                                                                    |
| `tool-call-order`         | message | `assistant` | **on**  | a non-tool-call block (text, reasoning, anything) appears after a `tool-call`/`tool_use` block                                                                                                            | replace with `{ ...message, content }` reordered to non-call blocks then call blocks (stable, every block kept) |
| `orphan-tool-call`        | message | `assistant` | **on**  | `content` carries a `tool-call`/`tool_use` block with a non-empty string `id`, and no `role:"tool"` message in the run immediately after answers that id — unless that run reaches the end of the history | replace with `{ ...message, content }` minus those call blocks (possibly `[]`)                                  |
| `orphan-tool-result`      | message | `tool`      | **on**  | `toolCallId` is a non-empty string, `survivingToolCallIds` is a usable membership set, and it does **not** contain that id                                                                                | drop                                                                                                            |
| `empty-assistant-message` | message | `assistant` | off     | `content` is an array and is empty                                                                                                                                                                        | drop                                                                                                            |

`tool_use` is accepted alongside `tool-call` for forward compatibility, though the
internal vocabulary only ever produces `tool-call`. The engine's surviving-id index
uses the same vocabulary: it accepts both tags, so a `tool_use`-tagged call counts
as surviving exactly like a `tool-call` one (`src/engine.ts:103-114`).

Four defaults are evidence-driven and deliberate:

- **`tool-call-order` is on** because the reported 400's wire body was an
  interleaved turn: `[thinking, tool_use, text, tool_use]` with both results paired
  in the next message. The provider's wording blamed the pairing; the shape was the
  defect (DECISIONS I). The repair is block-level, so the reactive projection can
  express it.
- **`tool-call-arguments` is off** because the adapter already normalises bad
  arguments to `{}` (`parseArguments`), and no observed provider error implicated
  `arguments`. Enabling it _normalises_ rather than drops, so it cannot cascade
  into deleting a real tool result.
- **`orphan-tool-call` is on** although the v4-log sweep found no closed-history
  instance: a genuinely absent result produces the same provider-fatal wording, the
  rule is a cheap neighbour scan with a tail guard (§5.2), and the sibling class
  must not become the next unrecoverable 400. It is **not** the reported incident's
  repair.
- **`orphan-tool-result` is on** because it is the cascade terminator. Removing a
  call — by `tool-call-name` or by `orphan-tool-call` — without removing its
  result strands a `role:"tool"` message and produces a fresh rejection on
  protocols that require every call to be answered.

### 5.1 Why the cascade needs ordering, not just phases

The real empty-name incident's fabricated call **was dispatched and answered**, so
nothing was orphaned until `tool-call-name` removed the call. On the real
2 325-message history the healer applies **two** fixes, not one — the call, then its
now-stranded result. That is the content-then-message ordering doing its job.

The same cascade happens _within_ the message phase, which is why the engine
materialises replacements (§4.3) and why the shipped order is `orphan-tool-call`
before `orphan-tool-result`: a call the next message never answers is removed, and
a result that answered it but sits outside the immediate window is then stranded
and removed by the next rule — in the same pass. `tool-call-order` runs before both
and is a reorder, not a drop, so it neither creates nor removes an orphan; it
normalises the turn the orphan rules then judge. The order is structural rather
than configurable for this reason; reordering it would still converge, but only on
a second pass, which breaks the idempotence guarantee (§4.5).

### 5.2 The tail guard

Only `orphan-tool-call` has a tail guard; `tool-call-order` needs none (§5.3).

`/heal` can be run at any moment, including while a tool is executing. A live
transcript legitimately ends with an unanswered call then, and repairing it would
discard work the user is waiting on. A pending call is always at the transcript
boundary — the agent loop appends its result only when it completes — so the rule
declines to judge any call run that reaches the end of the history. A genuine
orphan is one the conversation has already moved past: at least one non-tool
message follows the run. The whole run is skipped, not only its last call, so a
partially answered run at the boundary is left alone.

On the reactive path the guard is safe for a stronger reason: `dsh-agent-loop`
builds a request only after the previous step's results are committed, so a
rejected request cannot end inside a tool run
(`src/rules/orphan-tool-call.ts:35-45`). The guard costs detection power only for
a tail orphan, which either the conversation moves past — and a later `/heal`
repairs — or the session never requests again.

A call whose `id` is missing or empty is not this rule's defect either: it cannot
be correlated, and another reader owns it (the audit's `malformedCalls`). The rule
reports nothing rather than guessing.

### 5.3 Why a reorder is the repair

The interleaved turn is not malformed data: every block is real model output and the
calls _are_ paired in the next message. Dropping the interleaved text would lose
content the model itself produced, and inserting a result is impossible — there is
nothing missing to insert. Moving the call blocks into one contiguous run at the end
is the smallest change that makes the turn acceptable to a validator that walks
blocks in order. Non-call blocks keep their relative order, call blocks keep theirs,
and every field of the message survives (`src/rules/tool-call-order.ts:144-162`).
The repair is a **content replacement**, so the reactive path projects it and
retries — the same mechanism as the other two classes.

The cost is replay metadata. Reordering invalidates the index alignment of
`source.replayState.blocks`, a per-message native-signature envelope. Both shipped
adapters degrade that one message to provider-neutral history instead of failing
the request: `dsh-llm-deepseek`'s `validateReplay` rejects a block-type mismatch at
the same index and `readReplay` swallows it as a degrade
(`dsh-llm-deepseek/lib/index.js:1504-1534`); `dsh-llm-pi-ai`'s `toPiAssistant`
falls back to `foreignAssistant` when the replay envelope fails validation
(`dsh-llm-pi-ai/lib/index.js:242-253`). So the price is that message's native
signatures — the incident's turn was cross-provider and already degraded — not a
rejected request.

No tail guard is needed: interleaved content is a property of a _settled_ message.
The assembler persists an assistant message only once the stream finished, so an
in-flight attempt is not part of derived history; there is no live shape in which a
correct message momentarily looks interleaved.

---

## 6. A request, end to end

```
model call
  └─ agent-loop builds the request, deep-freezes messages, marks the object
      └─ llm.stream(request)  or  preparedCall.stream(request)
          └─ streamWithRegistration(options, prepared)      ◄── PATCHED
              ├─ healer.heal(options.messages)
              │   ├─ guard: is it an array?
              │   ├─ partition rules by enablement and kind
              │   ├─ CONTENT PHASE   per message → per block → per rule
              │   │     findings; decisions; fold; copy-on-write rebuild
              │   ├─ MESSAGE PHASE   per rule → per surviving view
              │   │     earlier drops and replacements materialised
              │   │     findings; decisions; drop or replace
              │   └─ PROJECTION      only if something was applied
              ├─ if unchanged → original.call(this, options, prepared)
              └─ else → next = { ...options, messages }; re-mark; original.call(this, next, prepared)
                  └─ ctx.waterfall("llm/stream", …)  ← listeners run here
                      └─ adapterStream → forAdapter → dispatch → provider
```

Note the ordering consequence: because the patch runs **before** the waterfall,
`llm/stream` listeners see the repaired request. That is what keeps the
agent-loop marker re-application necessary and sufficient.

---

## 7. Configuration

```ts
{
  mode: 'off' | 'check' | 'heal' | 'fail-safe',  // default 'fail-safe'
  onFindings: 'silent' | 'log' | 'throw',         // default 'log'
  strictRuleIds: true,                            // default true
  reviewerRetry: true,                            // default true
  rules: { [ruleId]: { enabled: boolean, options?: unknown } },
}
```

Validation happens **before anything is installed**, so a bad config cannot leave
a half-installed patch:

- Unknown top-level keys and unknown keys inside a rule entry are rejected.
- `mode` and `onFindings` must be one of the listed values.
- `rules` must be an object; each entry needs a boolean `enabled`.
- With `strictRuleIds`, a rule id that no registered rule provides is a
  **`ConfigError`**. A typo must not silently disable a protection the operator
  believes is on.
- `reviewerRetry` must be a boolean. It controls §2.5 and is still gated by the
  operating mode: only `fail-safe` and `heal` perform the retry.

### 7.1 Modes

| mode    | what the installed wrapper does                                                                                              |
| ------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `off`   | nothing is installed; `apply` returns `{ mode: 'off', dispose() {} }`                                                        |
| `check` | detects and reports, then returns the **identical** message list — the outbound request is byte-identical to an unhealed one |
| `heal`  | detects, repairs, reports                                                                                                    |

`fail-safe` and `heal` also arm the two automatic recovery paths: the reactive
`agent/request-error` hook and the reviewer retry (§2.5). `check` and `off` arm
neither — a mode an operator picks to _look_ must not perform network work.

`check` is the safe way to adopt the rules against a real history before letting
them rewrite anything.

### 7.2 `onFindings`

| value    | behaviour                                                                      |
| -------- | ------------------------------------------------------------------------------ |
| `silent` | nothing recorded                                                               |
| `log`    | one line per finding via the host logger: `ruleId message N [block M]: reason` |
| `throw`  | throws a summary naming the count and every finding, **before** dispatch       |

---

## 8. Lifecycle

### 8.1 Install

`install(target, heal, markers, mode, seamName?)`:

1. If a patch marker exists on the target:
   - **same mode** → return the existing handle (idempotent).
   - **different mode** → throw `MODE_CONFLICT`. The wrapper closes over its
     healer, so a second install could not take effect; silently keeping the first
     configuration would leave an operator who changed `check` → `heal` seeing no
     change and no error.
2. Otherwise read `target[seamName]`. If it is not a function → throw
   `SEAM_MISSING`. A silent no-op is the worst failure mode, because the plugin
   would look healthy while every poisoned request still failed.
3. Wrap, preserve the method's `name`, assign, and record a non-enumerable handle
   under `Symbol.for('dsh-healer.patched')`.

### 8.2 Dispose

Restores the original method, but **only if this handle still owns the seam**
(`target[seamName] === wrapped`). Without that guard a stale handle — one whose
patch was replaced by a later install — would clobber the newer patch. Then the
marker is cleared. Idempotent.

### 8.3 Cordis entry point

`apply(ctx, config)`:

1. Resolve the `LlmRuntime` prototype from the harness.
2. **If the live `llm` service does not inherit from that prototype, throw
   `SEAM_IDENTITY_MISMATCH`** — _before_ installing. A duplicated `dsh-llm` copy
   would make the patch target a class the runtime never uses, which fails
   silently. Checking first means a rejected load leaves the seam untouched.
3. `applyWith(config, { runtimePrototype, logger })`.
4. Register the teardown as a `ctx.effect` generator that yields the disposer.
5. Return a **callable** disposer.

Two details that a fake-context test cannot reach:

- **The return value must be callable.** Cordis reads a plugin's return value as
  an effect; a bare object is rejected with `TypeError: Invalid effect`. The
  plugin would fail to load at all under the real loader.
- **`fork.dispose()` returns a promise.** Teardown is asynchronous; callers must
  await it.

### 8.4 Resolution

`loadLlmModule()` order:

1. `DSH_HEAL_LLM_MODULE` if set — and if it fails to load, **fail loudly**. A
   mistyped override that quietly fell back to the default copy would hide the
   very packaging problem the override exists to investigate.
2. A bare `@deepseek-ai/dsh-llm` import — the correct path when installed into a
   profile, because the peer dependency resolves to the runtime's own copy.
3. A bounded-depth scan of the pnpm dlx store, for a source checkout with no
   `node_modules`. No machine-specific path is written down. The store has
   appeared at `<root>/node_modules/.pnpm`, `<root>/<entry>/node_modules/.pnpm`,
   and `<root>/<hash>/<version>/node_modules/.pnpm`, so the search looks for the
   shape rather than encoding one.

The bare specifier is tried first deliberately: it is the path that guarantees the
**same physical module** the runtime uses.

#### The path resolver, used by the suite and the developer scripts

`resolveInstalledEntry()` resolves a _path_ rather than loading a module, so it
cannot use a bare specifier. It searches, in order:

1. This installation's own `node_modules/.pnpm` — what CI and a profile install
   have, because `pnpm install` places the peers there.
2. The pnpm dlx roots under the home directory — what a bare source checkout on a
   developer machine has.

The local store is listed first because leaving it out was not harmless. A
dlx-only search finds nothing in CI, so every harness-dependent file skipped
silently — and `harness-required.test.ts`, whose entire job is to refuse exactly
that, failed instead. The suite reported 7 failures and 16 skips on a machine
where the dependency had been installed the whole time.

`resolveHarnessEntry()` stays dlx-only and pure, because its tests drive it with
synthetic stores: adding a real root would make them find this machine's packages
instead of the fixture they describe.

---

## 9. Guarantees, and how each is enforced

| Guarantee                                        | Enforced by                                                                                                            |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| The session log is never modified                | The repair is an outbound projection. Nothing writes back; the durable log is only read.                               |
| Streaming is not impaired on the agent-loop path | The wrapper returns the waterfall's value unchanged and adds no `await`; only the reviewer purpose is buffered (§2.5). |
| A clean request costs nothing                    | The fast path forwards the input object; `heal()` returns the input reference.                                         |
| The agent-loop marker survives                   | Explicit re-mark on the replacement object.                                                                            |
| The patch cannot silently no-op                  | `SEAM_MISSING` when the method is absent; `SEAM_IDENTITY_MISMATCH` when the live service is a different copy.          |
| Double-loading cannot stack patches              | `Symbol.for` marker plus same-mode idempotence.                                                                        |
| Changing mode cannot be silently ignored         | `MODE_CONFLICT`.                                                                                                       |
| Disabling the plugin is a true revert            | `dispose()` restores the original, guarded against stale handles.                                                      |
| The repair is safe to repeat                     | Engine-owned drop idempotence; rule-authored replacement idempotence.                                                  |
| A malformed list cannot be blamed on the plugin  | The engine's fail-safe guard.                                                                                          |

---

## 10. Boundaries

**Does:**

- Prevent the **cause**: drop a tool call whose name was never streamed, at
  assembly, so the poison is never written.
- Repair the **session projection**, before each step's request is derived, so
  the request is valid by construction.
- Repair the **outbound request** as a drop fallback, when a repair needs a
  whole-message removal the projection cannot express.
- Repair histories that are **already poisoned**, because the projection hook
  runs per step rather than once at write time.
- Reorder an interleaved assistant turn, preserving every block, when its calls
  are separated by text or reasoning.
- Retry the **auto-review reviewer's** auxiliary call on a transient transport
  failure, so one dropped connection cannot fail the tool call it was
  authorizing (§2.5).

**Does not:**

- Modify the session log, persistence, or compaction.
- Touch the **agent loop's** response stream.
- Retry a malformed request. `INVALID_REQUEST` stays non-retryable by design:
  re-sending identical bytes cannot fix a malformed request. (A transient
  transport failure of the reviewer is the one retried stream — §2.5.)
- Fix the **cause**. `BlockAssembler` fabricates the empty-name block; this plugin
  now patches `BlockAssembler.prototype.assembled` to drop such a block at
  assembly, so the poison is never written (D-22). The upstream fix in
  [`upstream/REPORT.md`](upstream/REPORT.md) remains the right long-term home —
  the local patch is the narrowest way to stop the poison while it is
  unavailable. The interleaved-turn 400 has no upstream patch: the recorded turn
  is what the model emitted, and the provider's validator is what rejects its
  shape.
- Improve gateway error reporting.

---

## 11. Failure modes

| Situation                                  | Behaviour                                                           | Why that is right                                                                       |
| ------------------------------------------ | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Seam method missing                        | throw `SEAM_MISSING` at install                                     | A no-op would leave every poisoned request failing while the plugin looked healthy.     |
| Live service is a different `dsh-llm` copy | throw `SEAM_IDENTITY_MISMATCH` before installing                    | The patch would target an unused class.                                                 |
| Second install, different mode             | throw `MODE_CONFLICT`                                               | The new config could not take effect.                                                   |
| Config names an unknown rule id            | throw `ConfigError` before installing                               | A typo must not silently disable a protection.                                          |
| `BlockAssembler` not exported              | warn, keep the seam patch                                           | The cause fix is unavailable; the symptom repair still works.                           |
| Assembler patch throws                     | warn, keep the seam patch                                           | Same: a degraded layer must not take the others down.                                   |
| Assembler internals changed shape          | fall back to the original `assembled()`                             | A degraded cause fix beats a broken assembly.                                           |
| `agent/pre-step` carries no session        | skip the projection pass                                            | Nothing to repair; the seam still covers the request.                                   |
| Step is aborted                            | skip the projection pass                                            | A cancelled step must not mutate the session.                                           |
| The projection pass throws                 | warn, continue the step                                             | A repair plugin must never be the thing that breaks a request.                          |
| The command registry refuses `/heal`       | warn, keep every patch                                              | `/heal` is a convenience, not a repair path.                                            |
| The host refuses a listener                | warn, keep every patch                                              | A leaked patch would heal requests for a plugin the host reported as failed.            |
| `/heal`'s repair pass throws               | return an `error` outcome                                           | The operator asked for a report; a report is what they get.                             |
| A rule throws                              | propagates                                                          | A half-repaired request is worse than a loud failure.                                   |
| A rule returns garbage                     | the engine overwrites coordinates; unknown shapes yield `undefined` | A rule must survive a vocabulary it was not written against.                            |
| Reviewer call fails transiently            | retried up to twice, then the original failure is replayed          | The reviewer still fails closed; the layer removes a spurious denial, never a real one. |
| Reviewer call fails permanently            | no retry                                                            | Repeating a bad credential or a protocol violation only delays the same answer.         |
| Reviewer retry budget is exhausted         | the last failure chunk is replayed unchanged                        | The tool body still does not run: a retry must never turn a denial into an execution.   |
| `options.messages` is not an array         | pass through untouched, consult no rule                             | The plugin must never be the thing that breaks a request.                               |
| `onFindings: 'throw'` and findings exist   | throw before dispatch                                               | Explicit operator choice, for CI.                                                       |

---

## 12. Verification map

| Section                      | Exercised by                                                                               |
| ---------------------------- | ------------------------------------------------------------------------------------------ |
| §2.0 three layers            | `test/assembler.test.ts`, `test/integration.test.ts`, `test/reactive.test.ts`              |
| §2.3 patch properties        | `test/patch.test.ts`, `test/integration.test.ts`                                           |
| §2.5 reviewer retry          | `test/reviewer-retry.test.ts`, `test/patch.test.ts`, `test/config.test.ts`                 |
| §3 rule contract             | `test/rules/*`, `test/engine.test.ts`                                                      |
| §4 engine algorithm          | `test/engine.test.ts`, `test/engine-replace.test.ts`, `test/fuzz.test.ts`                  |
| §4.3 message-rule cascade    | `test/engine-replace.test.ts`, `test/reactive.test.ts`                                     |
| §4.5 identity                | `test/engine.test.ts`, `test/scale.test.ts`                                                |
| §4.7 lazy id index           | `test/scale.test.ts` (the zero-copy gate)                                                  |
| §5 shipped rules             | `test/rules/*`, `test/replay.test.ts`, `test/cross-model.test.ts`                          |
| §5 `tool-call-order`         | `test/rules/tool-call-order.test.ts`, `test/replay.test.ts`, `test/engine-replace.test.ts` |
| §5 `orphan-tool-call` window | `test/rules/orphan-tool-call.test.ts`, `test/session-invariants.test.ts`                   |
| §5.1 cascade on real data    | `scripts/audit-session.ts` over the axisnomad session and 2 other real histories           |
| §5.2 tail guard              | `test/rules/orphan-tool-call.test.ts`, `test/reactive.test.ts`, `test/command.test.ts`     |
| §5.3 reorder semantics       | `test/rules/tool-call-order.test.ts`, `test/replay.test.ts`                                |
| §6 full chain                | `test/chain.test.ts` (raw stream → assembler → healer → valid request)                     |
| §7 config and modes          | `test/config.test.ts`, `test/plugin.test.ts`                                               |
| §8 lifecycle                 | `test/loader.test.ts` (real cordis `Context`), `test/markers.test.ts`                      |
| §8.4 resolution              | `test/resolve-harness.test.ts`                                                             |
| §11 failure modes            | `test/patch.test.ts`, `test/plugin.test.ts`, `test/markers.test.ts`                        |
| Every invariant above        | `scripts/mutate.ts` — 82 mutants, each must be caught                                      |
