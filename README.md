---
description: 'Prevent and repair malformed tool calls in DSH sessions so a strict provider cannot permanently poison one.'
kind: 'package-bundle'
---

# dsh-healer

English | [中文](README.zh.md)

[npm](https://www.npmjs.com/package/dsh-healer) · [GitHub](https://github.com/viztor/dsh-healer)

## Summary

Heal keeps a session's model-visible history valid in three layers. It stops `BlockAssembler` fabricating a tool call whose name was never streamed (the cause), repairs the session's message projection before each step's request is derived (the symptom), and keeps a narrow outbound seam patch for the one repair the projection cannot express — a whole-message drop. A fourth, stream-level layer keeps the **auto-review reviewer** alive: that auxiliary call is the one model request the host never retries, so one dropped connection there fails a tool call. Heal retries it on the same transient failures the host already retries for the agent loop, and leaves every other auxiliary call and the agent loop's own request untouched. Healthy traffic passes through untouched. In the default `fail-safe` mode the plugin acts only after a provider rejects a request, repairs the session's model-visible history in memory, and lets the agent loop retry. The durable session log is never rewritten.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

---

<a id="use-this-package"></a>

## Use this package

In **Plugins → Add plugin**, enter `dsh-healer`, choose **Install**, then **Enable now**. HMR applies the selection live when enabled; otherwise restart the application. From a shell, `dsh plugin --profile web add dsh-healer` records the dependency and the bundle entry in one step. A profile managed by hand needs the package as a dependency plus `dsh-healer` in `dsh.profile.bundles`; the bundle patch is what mounts the plugin. `dsh-healer` reads its settings from its `cordis.patch.yml` row; a profile patch layer applies later and wins:

```yaml
- id: dsh-healer
  config:
    mode: fail-safe # off | check | heal | fail-safe (default)
    onFindings: log # silent | log (default) | throw
    reviewerRetry: true # retry the auto-review reviewer on a transient failure (default)
    rules: { tool-call-order: { enabled: false } } # every rule is individually toggleable
```

`fail-safe` forwards every request untouched and repairs only a rejected one; `heal` cleans every outbound request before dispatch; `check` runs a proactive audit and reports what it finds, then forwards the request unchanged — no automatic repair and no retry happen in this mode, though an explicit `/heal` still writes its in-memory repair; `off` installs no seam patch and runs nothing automatically, though `/heal` still repairs by hand. `onFindings` decides what a proactive pass does with its findings: `silent`, `log`, or `throw` (useful in CI). `strictRuleIds` (default on) rejects a mistyped rule id instead of silently disabling a protection. `reviewerRetry` (default on) retries the auto-review reviewer's call when it ends on one of the transient failure codes the host already retries for the agent loop; it is armed only in `fail-safe` and `heal`, so `check` and `off` never make the extra request.

`/heal` audits the session and repairs what it finds in memory. It is an explicit request rather than a policy, so it runs in every mode, including `check` and `off`. It never changes the operating mode: the repair lands in the projection, so the next request is already clean; `/heal auto on` restores the mode the host booted with, `fail-safe` or `heal` (a host that booted with `mode: off` has no patch to arm, so it refuses); `/heal auto off` disarms it; `/heal status` shows the mode and rule ids; `/heal doctor` reports the seam, the assembler patch, the `agent/request-error` hook, the `agent/pre-step` projection hook, the session projection, and the reviewer-retry layer as `OK` or `MISSING` (`—` when the invocation carries no session to inspect; the reviewer retry reports `ON`/`OFF` and never counts as broken wiring); `/heal help` lists the commands. Output is bilingual, one line per fact: the host's command invocation carries no locale. In the Web app, a client bundle adds a Heal settings card to the Plugins page: the operating mode, a reviewer-retry switch, and two repair switches, which are aliases for the `tool-call-name` and `orphan-tool-result` rules. Saved changes apply to the running plugin without a restart, except that a host which booted with `mode: off` has no patch to arm.

---

<a id="understand-the-implementation"></a>

## Understand the implementation

<details>
<summary>Implementation details — click to expand</summary>

Three layers, ordered by how early they act. **Cause:** `BlockAssembler.prototype.assembled` is patched to drop a tool-call block whose `name` was never streamed, instead of emitting `name: ""` — the fabricated block is what poisons a session, and a block that never exists never needs a repair. **Symptom:** `agent/pre-step` runs `repairSessionSurface` before each step's request is derived; `dsh-agent-loop` builds the request from `session.deriveMessages()`, which applies the projection, so the request is valid by construction. **Drop fallback:** `streamWithRegistration` on the `LlmRuntime` prototype, the last point before the runtime builds its wire payload, rewrites the request only when a repair needs a whole-message drop — the projection map can replace a message's content but cannot remove one. A clean request forwards the same object and returns the provider's stream by identity, never wrapped, buffered, or re-emitted — with one named exception: the auto-review reviewer's stream is buffered and retried on a transient failure, because a reviewer failure fails the tool call and the host has no retry for an auxiliary request. A rewritten request is re-marked with the harness's `markAgentLoopRequest`, because that marker is keyed by object identity.

Recovery has two paths. The proactive one runs on `agent/pre-step` in `heal` mode. The reactive one listens on the harness's `agent/request-error` waterfall in `fail-safe` and `heal`: it checks that the failure is a recoverable invalid-request rejection, heals the session's model-visible messages, maps each repaired message to its surface sequence through the harness's own `deriveEventMessage`, and writes content repairs into `surfaceManager._state.projectedMessages`. It returns `{ kind: 'retry' }` only when a projection actually landed; a pass that repaired nothing projectable does not resend a byte-identical request.

The rule set runs content rules first, then message rules. On by default: `tool-call-name` (drop a call whose name is missing or blank), `tool-call-order` (move a turn's calls into one contiguous final run, after its text and reasoning, preserving every block), `orphan-tool-call` (drop a call that no result in the next message answers, unless it is still at the end of the history), and `orphan-tool-result` (drop a `role: "tool"` result whose call did not survive the content phase). Off by default: `tool-call-arguments` (normalize arguments that are not a parseable JSON object to `{}`) and `empty-assistant-message` (drop an assistant message left with no content blocks). The durable session log is never rewritten, so event sequences and the GUI projection cache stay consistent. Both repaired shapes come from real failures: a fabricated empty-name call, rejected with `Field required: messages.N.content.M.tool_use.name`, and an interleaved turn, rejected with `tool_use ids were found without tool_result blocks immediately after`. The wire reconstruction and the corpus sweep are in [DECISIONS.md](DECISIONS.md) and [TESTPLAN.md](TESTPLAN.md).

</details>

---

<a id="further-exploration"></a>

## Further Exploration

- [HOW-IT-WORKS.md](HOW-IT-WORKS.md) — the mechanism, predicate by predicate.
- [DECISIONS.md](DECISIONS.md) — evidence, alternatives, and the decision record.
- [SPEC.md](SPEC.md) — the original problem statement and its review corrections.
- [SPEC-DURABLE-REPAIR.md](SPEC-DURABLE-REPAIR.md) — why a repair does not survive a reload, and the options for making it durable.
- [TESTPLAN.md](TESTPLAN.md) — coverage audit and the limits of the evidence.
- [WORKFLOW.md](WORKFLOW.md) — the implementation plan and its node gates.
- [upstream/REPORT.md](upstream/REPORT.md) — the root cause in `@deepseek-ai/dsh-llm` and the proposed fix.

---

<a id="model-experience"></a>

## Model Experience

None, as the package adds no system prompt, tool, or model-visible text of its own; it only removes, reorders, or normalises blocks that are already in the request.

#### KV Cache effect

A repair changes only the repaired message and later positions; every message before it is byte-identical, so a provider that caches by prefix can still reuse that prefix. Once the repair is projected, later requests are built from the fixed history, so the prefix stays stable from then on. `fail-safe` sends the original request first, so a healthy session never pays for a changed prefix, and `check` forwards requests byte-identically. Provider cache availability and eviction remain outside the package contract.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **A whole-message drop cannot be projected.** The projection store can replace a node's message but cannot remove a node, so dropping an orphaned result is reported, not applied; when nothing else in the pass projected, the reactive path does not retry a byte-identical request. Block-level repairs can be projected; whole-message drops cannot.
- **No event bus, no reactive recovery.** A host context without `on()` gets no `agent/request-error` listener; the plugin warns, and only `heal` or `/heal` can repair history there.
- **The marker bridge is copy-sensitive.** With two copies of `@deepseek-ai/dsh-llm` installed, a request rewritten in `heal` mode may lose its agent-loop marker; the plugin warns instead of refusing, and reactive recovery and `/heal` are unaffected.
- **Session-surface repair depends on host internals.** The reactive path needs `surfaceManager._state.projectedMessages` and a surface it can walk; without either it projects nothing and does not retry.
- **A repair lives only as long as the process.** It is written into the loaded session's projection store, not into the log. Reopening the session re-folds the record, so the defect returns and is healed again on the next rejection — the plugin repairs each recurrence rather than the file.
- **The settings card shows the switch, not the effective rule.** Turning a rule off through `rules.<id>.enabled: false` is honoured by the plugin, but the card's own switch still reads the legacy boolean and shows it as on. The effect is correct; the display is not.

---

<a id="dev-note"></a>

### Dev Note

<details>
<summary>Maintainer context — click to expand</summary>

The package has no runtime dependencies, and Node ≥24 runs the TypeScript sources directly; only the published entry point is bundled, because DSH loads it through `package.json`. The settings card is the exception: `lib/client.js` is hand-written and ships as-is, `src/client.ts` mirrors its data, and `test/client.test.ts` loads the shipped bundle and asserts the two agree. Releases run through release-please and npm trusted publishing, configured in `.github/workflows/`; commits follow Conventional Commits, enforced by commitlint from a `commit-msg` hook.

- `./node_modules/.bin/vp run ci` — `vp check`, all three typechecks, the suite, and the upstream sandbox check.
- `./node_modules/.bin/vp run test:upstream` — runs `scripts/verify-upstream-fix.ts`, so the tracked upstream fix cannot drift from what was tested.
- `./node_modules/.bin/vp run test:mutation` — the mutation gate; 82/82 mutants must be caught.
- `./node_modules/.bin/vp test` — the suite alone. `vp` is not on `PATH`; use the local binary.

</details>

---

## License

MIT. See [LICENSE](LICENSE).
