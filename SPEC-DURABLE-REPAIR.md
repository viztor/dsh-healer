# SPEC — Durable repair: what "heal in memory" costs, and what to do about it

Status: **proposal, not implemented.** This document specifies the problem, the
mechanisms the Harness actually offers, the invariants a durable repair would have
to preserve, and a recommendation. Every claim about the Harness carries a
`path:line` citation into the implementation checkout; claims that could not be
verified are labelled **inference**.

Related: [`SPEC.md`](SPEC.md) (the original problem), [`DECISIONS.md`](DECISIONS.md)
§H (what the projection can and cannot express), §J (naming and the consistency
pass), [`HOW-IT-WORKS.md`](HOW-IT-WORKS.md).

---

## 1. The problem, stated precisely

### 1.1 What the plugin does today

On a rejected request the reactive hook repairs the session's **model-visible
messages** by writing into the surface manager's projection map:

```ts
projected.set(seq, healedMessage); // src/command.ts:417
s.surfaceManager._state.contentGeneration += 1; // src/command.ts:421-422
```

No event is appended. The durable log is untouched.

### 1.2 Why that repair does not survive a reload

`projectedMessages` is **derived state**. It is populated by the surface fold, and
only from durable events that a registered `SessionMessageProjection` interprets:

- `foldSurface(events, projections)` → `planSurfaceEvent` → `kind: 'project'`
  (`packages/core/session/src/surface.ts:523-527`, `:556-576`).
- `deriveEventMessage(event, projectedMessages)` returns the projected message
  when the map has one, and otherwise **reads the original event content**
  (`surface.ts:120-126`).

Our `Map.set` is not an event, so a re-fold discards it. Reopening the session or
restarting DSH rebuilds the surface from the log and the malformed block is back.

### 1.3 What that actually costs — and what it does not

It is worth being precise, because the cost is smaller than "the fix is lost"
suggests.

**It does not cost correctness.** The session always recovers: the next request is
rejected, the hook heals it, the loop retries. The plugin's promise — "one
degenerate generation cannot permanently poison a session" — holds for any session
that is used.

**It costs three things:**

| Cost                                                           | Size                  | Notes                                                         |
| -------------------------------------------------------------- | --------------------- | ------------------------------------------------------------- |
| One rejected round-trip per session-open-with-a-defect         | one 400, then a retry | Bounded, but paid every time the session is opened            |
| A poisoned log for consumers that do not run the plugin        | unbounded in time     | CLI tools, forks, exports, another harness without the plugin |
| A session that is opened but never used stays poisoned on disk | —                     | No request, no heal                                           |

**And it buys one thing that durability would spend:** the log keeps a truthful
record of what the model actually produced. A durable repair makes the
model-visible history diverge from what happened. For a fault-tolerance plugin
whose whole premise is "we do not rewrite history", that is a real trade, not a
free win.

---

## 2. What the Harness actually offers

Four mechanisms are relevant. They differ on three axes that decide everything:
**durability**, **uninstall safety**, and **forward compatibility**.

### 2.1 Derived projection (what we use today)

In-memory, per-process. Not durable. No coupling. Already implemented.

### 2.2 Surface replacement — durable, model-only

A surface-eligible event may carry `surfaceOp: { op: 'replace', startSeq, endSeq }`
and **shadow** an existing surface range
(`packages/core/session/src/types.ts:470-473`, `surface.ts:404-410`). The
replacement is appended through the ordinary append path, which accepts a
`SurfaceIntent` for surface-eligible types
(`packages/core/session/src/index.ts:806-816`).

The semantics are exactly the ones this problem wants, and the Harness says so
explicitly:

> The model-visible surface deliberately shadows replaced ranges, so it is the
> wrong source for a human transcript — a landed replacement would erase
> conversation the user already saw. Append-origin events are that transcript's
> durable source material; replacement copies stay model-only.
> — `surface.ts:89-101`

So a replacement changes what the **model** sees while the **transcript** keeps
what the user saw. Constraints that apply:

| Constraint                                                                                           | Source               |
| ---------------------------------------------------------------------------------------------------- | -------------------- |
| `startSeq`/`endSeq` must reference earlier events                                                    | `surface.ts:404-410` |
| A `tool/result` replacement must rewrite exactly one current node and target a current `tool/result` | `surface.ts:455-470` |
| Node 0 (system prompt) may be rewritten only by `system/message` over exactly that node              | `surface.ts:500-508` |
| `assistant/message` may not carry `sourceEventSeqs`                                                  | `surface.ts:335-337` |
| A message is dropped durably only if it derives to `null`; `tool/result` always derives a message    | `surface.ts:137-148` |

That last row is decisive for scope: **an orphaned tool result cannot be dropped
durably by any mechanism**, because `tool/result` always derives a message. This
matches the limitation the plugin already documents.

### 2.3 Plugin record + registered projection — durable, plugin-coupled

A plugin may append its own record (`plugin:<name>/<segment>`, `ignorable: true`)
via `appendPluginRecord` (`index.ts:495-508`) and register a pure interpreter with
`SessionStore.registerMessageProjection` (`index.ts:1078-1088`). The fold then
applies the projection on every load, so the repair is durable and append-only.

Two properties make this dangerous:

1. **Removing a used projection makes the session refuse to derive.**
   `_assertProjections` throws `session message projection "X" was removed or
   replaced; restore the session with its owning plugin` (`surface.ts:699-711`).
   A plugin that is disabled mid-process takes every session containing its
   records down with it.
2. **Boot ordering decides whether the repair applies at all.** Projections are
   captured when a session is created or restored (`index.ts:1178`, `:1203`). A
   session restored before the plugin registers folds with the record treated as
   inert — no error, no repair, silently. No public re-fold API exists to recover:
   `SurfaceManager` exposes only `validateNext` and `deriveEventMessage`
   (`surface.ts:637`, `:667`).

The record itself is forward-compatible: an unknown `ignorable` type with no
projection is inert rather than fatal (`surface.ts:302-313`), and
`MESSAGE_PROJECTION_EVENT_TYPES` is a hard-coded set containing only
`image/offload` (`known-event-types.ts:88-91`), so a third-party type never
triggers the "requires a message projection" throw.

### 2.4 Session load hook — the cheap option

`SessionStore.announce` emits `session/created` exactly once per entered session
and passes the `Session` (`index.ts:1278-1300`). A restored session reaches it
through the agent loop, which enters and announces the prepared session before
setup runs (`packages/core/agent-loop/src/index.ts:626-627`), so the hook fires on
reopen as well as on creation. A listener may therefore repair a session **before
its first request**, using the same in-memory projection as today.

Two constraints:

- The session is **read-only during synchronous dispatch**, and a synchronous
  throw from a listener **vetoes publication** (`index.ts:1290-1305`). A heal
  listener must be defensive and must not append.
- It is a **behaviour change for `fail-safe`**, whose documented contract is
  "acts only after a provider rejects a request". Healing at load acts before any
  rejection. This is a product decision, not an implementation detail — see §7.

### 2.5 Offline file rewrite — not available

The shipped backend stores each session as an append-only JSONL log, **checksummed
Zstandard frames by default** (`packages/session/session-persistence-jsonl/README.md`).
No API to rewrite a committed event was found in the session or persistence
packages (**inference** from an exhaustive search of both), and a raw edit would
have to reproduce the frame checksums (**inference** from "checksummed Zstandard
frames"). A durable content repair therefore cannot be done out of band without
forking the backend. **Rejected on feasibility.**

### 2.6 Upstream fix — complementary, not a substitute

`scripts/verify-upstream-fix.ts` and `upstream/REPORT.md` track the assembler
defect that fabricates the placeholder block. Fixing it prevents _new_ poison; it
does not repair existing logs. It is the real fix; this plugin is the safety net.

### 2.7 Summary

| Mechanism               | Durable | Survives uninstall        | Forward-compatible                           | Rewrites history   |
| ----------------------- | ------- | ------------------------- | -------------------------------------------- | ------------------ |
| 2.1 derived projection  | no      | yes                       | yes                                          | no                 |
| 2.2 surface replacement | **yes** | **yes**                   | risk: a malformed replacement fails the fold | model-visible only |
| 2.3 record + projection | yes     | **no** — throws on unload | yes                                          | no                 |
| 2.4 load hook           | no      | yes                       | yes                                          | no                 |
| 2.5 offline rewrite     | —       | —                         | —                                            | — (infeasible)     |

---

## 3. Invariants a durable repair must preserve

Any implementation must satisfy all of these; a design that violates one is
disqualified regardless of how convenient it is.

- **I1 — Append-only.** No committed event is edited or deleted. The log remains a
  faithful record of what the Harness did.
- **I2 — Transcript fidelity.** What the user saw stays visible. The Harness
  already guarantees this for replacements (`surface.ts:89-101`); a design that
  erases conversation violates it.
- **I3 — Fold validity.** Every appended event must fold on a future Harness
  version without throwing. A repair that makes a session unloadable is worse than
  the defect it fixes.
- **I4 — Uninstall safety.** Removing the plugin must not make any session
  unreadable. This is the property §2.3 breaks.
- **I5 — Idempotence.** Repairing twice must equal repairing once. A second pass
  must append nothing.
- **I6 — Consent.** A durable change to model-visible history is a decision the
  operator makes, not a side effect of a retry.
- **I7 — Boundedness.** The repair must not grow without limit: one record per
  defective turn, not per retry.

---

## 4. Options

### A. Status quo — in-memory only

- **Mechanism:** §2.1.
- **Cost:** the three costs in §1.3.
- **Risk:** none beyond today's.
- **Verdict:** correct as a _default_. It is the only option that keeps the log
  truthful and the plugin disposable.

### G. Heal on load — in-memory, but before the first request

- **Mechanism:** §2.4. On `session/created`, run the same repair the reactive hook
  runs, so the first request is already clean.
- **Effect:** removes the dominant cost — the rejected round-trip per session-open.
  A session that is opened and used never pays a 400.
- **Does not** make the log clean for other consumers, and does not survive a
  consumer that does not run the plugin.
- **Risk:** low, but not zero. It changes `fail-safe`'s contract (§2.4), it runs on
  every session load (cost is a full message scan; the healer is zero-copy and the
  repo's scale gate covers a 2 000-message history, `test/scale.test.ts:113`), and
  a throwing listener vetoes session publication, so it must be wrapped.
- **Verdict:** **recommended**, gated behind its own switch so the `fail-safe`
  contract stays honest.

### B. Explicit durable persist — surface replacement

- **Mechanism:** §2.2. Append one `assistant/message` replacement per defective
  turn, shadowing that turn's range.
- **Effect:** durable, uninstall-safe, transcript-preserving. The log stays
  append-only.
- **Scope limit:** cannot drop an orphaned tool result (§2.2, last row). Those
  remain report-only, exactly as today.
- **Risk:** medium. It writes a message the model never produced into the
  model-visible history; a wrong repair is durable. It must only target **closed**
  turns — replacing the in-flight turn during the error waterfall would race the
  agent loop (**inference**: the loop holds the step open across the waterfall, so
  a replacement of the current turn is not obviously safe). It must be idempotent (I5) and must refuse when the range no longer
  matches.
- **Verdict:** **optional, explicit, opt-in.** Implement as `/heal persist` with a
  dry-run and a report, never as an automatic side effect of a retry (I6).

### C. Plugin record + registered projection

- **Mechanism:** §2.3.
- **Verdict:** **rejected.** It violates I4 outright (unload throws), and its
  boot-ordering hazard produces silent non-repair. The append-only property is
  attractive, but a session that cannot be read without a third-party plugin is a
  worse failure than a session that heals on every open.

### E. Offline file rewrite

- **Verdict:** **rejected on feasibility** (§2.5).

### D. Upstream fix

- **Verdict:** **complementary and highest priority.** It is the only change that
  stops the defect at the source. Everything here is mitigation.

---

## 5. Recommendation

1. **Keep A as the default.** The log stays truthful; the plugin stays disposable.
2. **Implement G**, behind a config switch (`healOnLoad`), never for `check`/`off`.
   This removes the cost that actually recurs — the 400 on every session open —
   without touching the log. Its default is a product decision, not a technical
   one, and the two honest choices are:
   - **default on**, which requires rewriting the `fail-safe` contract from "acts
     only after a rejection" to "never rewrites the outbound request; repairs the
     session view when a defect is found, at load or after a rejection", and
     updating the README, `locale/*.json` and `src/config.ts` to match; or
   - **default off**, which keeps the documented contract pure and leaves the
     400-per-open cost in place for anyone who does not opt in.

   The first is better for users and worse for the contract's simplicity. It
   should be chosen deliberately, not by default.

3. **Offer B as `/heal persist`**, explicit and dry-run-first, for the narrow case
   where the log itself must be clean (handing a session to a consumer that does
   not run the plugin). Refuse the cases it cannot express, and say why.
4. **Do not implement C or E.**
5. **Keep D as the tracked real fix.**

The ordering matters: G is cheap, reversible, and removes most of the pain; B is
expensive, irreversible, and should be a deliberate act.

---

## 6. Acceptance criteria

For **G**:

- A session restored with a defective turn issues its first request with the
  repaired messages and **no** rejected round-trip. Assert on the seam input, not
  on a log line.
- `check` and `off` never write a projection at load.
- A listener that throws does not veto session publication: the session is still
  created and usable, and the failure is logged.
- A clean session allocates no projection entry and no new message list.
- Load cost is measured on the repo's 2 300-message fixture and recorded in
  `TESTPLAN.md`.

For **B**:

- `/heal persist` on a session with an interleaved turn appends exactly one
  replacement; a second invocation appends nothing (I5).
- The replacement folds on reload: the model sees the repaired turn, the
  transcript still shows the original (I2).
- A session with only an orphaned tool result reports "cannot be expressed" and
  appends nothing.
- The replacement is refused when the target range is no longer in the surface.
- Removing the plugin leaves every session loadable (I4) — assert by folding the
  log with an empty projection list.

---

## 7. Open questions

1. **Does G belong in `fail-safe`?** Its contract is "acts only after a provider
   rejects a request". Healing at load is proactive. Either the contract changes
   (and the README, locale strings and `config.ts` descriptions change with it), or
   G is a separate mode. This is a product decision, not a technical one.
2. **Is B worth building at all?** Its only unique benefit is a log that is clean
   for consumers that do not run the plugin. If no such consumer exists in
   practice, B is complexity without a customer.
3. **What should the transcript show after B?** The Harness keeps the original
   visible by design. A user who runs `/heal persist` may expect the GUI to change
   too; it will not.
4. **Should the plugin ever repair a session it did not see fail?** G does exactly
   that. It is the difference between "recover from a failure" and "sanitise on
   open", and it is worth stating in the README either way.

---

## 8. Evidence index

| Claim                                                         | Source                                                           |
| ------------------------------------------------------------- | ---------------------------------------------------------------- |
| The repair writes derived state, not events                   | `src/command.ts:381-422`                                         |
| Projections are rebuilt by the fold from durable events       | `packages/core/session/src/surface.ts:523-527`, `:556-576`       |
| Without the map, derivation reads original content            | `surface.ts:120-126`                                             |
| Replacement shadows a range and is model-only                 | `surface.ts:89-101`, `:404-410`                                  |
| Replacement constraints                                       | `surface.ts:335-337`, `:455-470`, `:500-508`                     |
| `tool/result` always derives a message                        | `surface.ts:146-148`                                             |
| `append` accepts a `SurfaceIntent`                            | `packages/core/session/src/index.ts:806-816`, `types.ts:470-486` |
| Removing a used projection throws                             | `surface.ts:699-711`                                             |
| Projections are captured at session creation/restore          | `index.ts:1178`, `:1203`                                         |
| Unknown ignorable records are inert                           | `surface.ts:302-313`, `known-event-types.ts:88-91`               |
| `session/created` fires once per entered session              | `index.ts:1278-1300`                                             |
| A restored session is entered and announced by the agent loop | `packages/core/agent-loop/src/index.ts:626-627`                  |
| A throwing creation listener vetoes publication               | `index.ts:1290-1305`                                             |
| The log is checksummed zstd JSONL by default                  | `packages/session/session-persistence-jsonl/README.md`           |
| The upstream fix is verified against the real package         | `scripts/verify-upstream-fix.ts`                                 |
