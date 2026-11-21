![Two requests: attempt 1 is sent unchanged and rejected with 400; the session's messages are healed in memory, the durable log is not rewritten, and attempt 2 with its tool calls fused into one contiguous run is accepted with 200 OK](preview.svg)

The default mode sends the first request untouched. When a provider rejects it, Heal repairs the session's model-visible messages in memory, and the agent loop retries: a second request carries the repaired turn. Healthy traffic is never rewritten.

## What it repairs

| defect                                         | rule                      | on by default | repairable in memory                                   |
| ---------------------------------------------- | ------------------------- | ------------- | ------------------------------------------------------ |
| a tool call with a missing or blank name       | `tool-call-name`          | yes           | yes — the block is dropped                             |
| text or reasoning between a turn's tool calls  | `tool-call-order`         | yes           | yes — the turn is reordered                            |
| a tool call the next message never answers     | `orphan-tool-call`        | yes           | yes — the turn is rewritten without that call          |
| a tool result whose call was dropped           | `orphan-tool-result`      | yes           | **no** — a whole-message drop is reported, not retried |
| arguments that are not a parseable JSON object | `tool-call-arguments`     | no            | yes — normalised to `{}`                               |
| an assistant message left with no content      | `empty-assistant-message` | no            | **no** — a whole-message drop                          |

## Good to know

- The durable `.zstd` session log is never rewritten. A repair lands in the session's in-memory view of its messages, so later requests — including compaction and session titling — see the repaired turn.
- When nothing could be projected, the hook reports the defect instead of resending a request that is byte-identical to the one just rejected.
- **New poison is prevented, not repaired.** `BlockAssembler` is patched to drop a tool call whose name was never streamed, so the fabricated block is never written in the first place. That is the cause fix; the projection repair handles histories that were poisoned before it.
- **The repair is not saved.** It is written into the loaded session's message projection, which is the only thing the Harness reads while the process lives. Reopening the session re-folds the durable log, and a block that was already persisted is back — the next step repairs it again in `heal` mode, or the next rejected request in `fail-safe`. The plugin repairs every occurrence; it never repairs the record.
- **The auto-reviewer is retried, not failed.** The auto-review reviewer is the one model call the host never retries, so a single dropped connection used to fail the tool call it was authorizing. Heal retries that call on the same transient failures the host already retries for the main request — up to twice, 250 ms → 500 ms, abortable, inside a 60 s budget — and leaves every other auxiliary call untouched. `reviewerRetry: false` turns it off; `check` and `off` never perform it.
- `/heal` audits and repairs the current session by hand; `/heal auto on` and `/heal auto off` switch reactive recovery; `/heal status` shows the active mode and rule set.
