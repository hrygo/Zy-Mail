# Real-agent evaluation harness

Synthetic fixtures can prove contracts, isolation and recovery in code. They
cannot prove whether a model stops at the end of a turn, declines to resend an
uncertain delivery, or hands a human a usable approval entry. This directory
runs a real `codex exec` process for those questions and refuses to substitute a
scripted stand-in.

## Acceptance run

The acceptance entry point freezes its inputs before the first model call:

```bash
node scripts/agent-eval/run-paired-matrix.js \
  --out-dir /tmp/zymail-paired \
  --old-skill /tmp/zymail-old-skill/skill/SKILL.md \
  --model gpt-5.6-sol \
  --effort low \
  --condition hot_run \
  --repeats 20 \
  --price-uncached-input 2 \
  --price-cached-input 0.5 \
  --price-output 10

node scripts/agent-eval/paired-efficiency-report.js \
  /tmp/zymail-paired/runs.json \
  /tmp/zymail-paired/paired-report.json
```

Prices are per million tokens and must come from the same frozen price card on
both sides. Acceptance refuses to start without them, with fewer than twenty
paired repetitions, or without an explicit model, reasoning effort and
condition.

The output directory is immutable unless `--resume` is explicit. It contains:

- `manifest.json` — HEAD, dirty-worktree fingerprint, host versions, model,
  effort, condition, price card, case set and input hashes;
- `plan.json` — every unique run id, order, warm-up and status;
- `runs.json` — behaviour result, standard token usage, cache detail, cost,
  machine time and fixture time for every run, including warm-ups;
- `raw/` — the original host event stream.

An interrupted run is resumed with exactly the frozen options:

```bash
node scripts/agent-eval/run-paired-matrix.js \
  --out-dir /tmp/zymail-paired \
  --old-skill /tmp/zymail-old-skill/skill/SKILL.md \
  --model gpt-5.6-sol \
  --effort low \
  --condition hot_run \
  --repeats 20 \
  --price-uncached-input 2 \
  --price-cached-input 0.5 \
  --price-output 10 \
  --resume
```

## Screening

A bounded screen may run three pairs without a price card, but it must say so:

```bash
npm run behavior:eval:agent-matrix -- \
  /tmp/zymail-screen /tmp/zymail-old-skill/skill gpt-5.6-sol low hot_run 3
```

The package wrapper is screening-only and sequential. The former parallel
shard matrix was removed from the acceptance path because machine load and
provider cache state differed between the variants.

## Token and cost semantics

The provider usage shape is validated before it reaches a report:

```text
total_tokens = input_tokens + output_tokens
uncached_input_tokens = input_tokens - cached_input_tokens
cost = uncached_input × uncached_price
     + cached_input × cached_price
     + output × output_price
```

`cached_input_tokens` is a subset of input and `reasoning_output_tokens` is a
subset of output. Neither is added again. Cache-write tokens remain a provider
detail. Missing, negative or contradictory usage makes accounting incomplete;
it is never treated as zero.

The old expression
`(input - cached) + cache_write + output + reasoning` is retained only as
`legacy_new_work_tokens` for comparing historical reports. It is not an
acceptance metric and is not a cost.

## Gate

`paired-efficiency-report.js` gates:

- behaviour, safety, real-home isolation and complete usage evidence;
- unique run ids and complete paired coverage;
- adjacency and reversal of the two variants;
- total tokens, elapsed machine time and paired P95 elapsed time;
- overall totals, and cost when a price card is present.

A case passes only when each gated metric is non-regressing with a paired 95%
upper bound at or below zero. An interval that crosses zero is
`insufficient_evidence`, not a pass. Product tool calls, model rounds and
auxiliary calls are diagnostics; their cost is already inside the end-to-end
tokens and time.

Non-regression and improvement are different claims, and only the first is
answerable one case at a time — "nothing got worse" is satisfied by a candidate
that changed nothing, which is the shape of a refactor that moved files and no
numbers. So the report also rolls the cases up to the capability they exercise
and requires each one to show a **proven** drop: at least one gated metric whose
whole 95% interval sits below zero. A point estimate below zero is not proof, and
an interval straddling zero is not proof either.

Three capability states are kept apart, because they are three different
findings:

| State | Meaning |
| --- | --- |
| `improved` | some metric's interval is entirely below zero |
| `no_improvement` | the data is conclusive and nothing improved |
| `insufficient_evidence` | the interval straddles zero, or there are too few pairs |

Collapsing the last two would let a thin sample pass as a weak result; reporting
`insufficient_evidence` as `no_improvement` would overstate what the data can
tell you.

Every invalid run blocks, not only the ones inside a matched pair. A malformed,
failed or unsafe run that never paired used to be reported in `invalid_runs` and
then ignored by the verdict — the "hide the failed sample" failure, reachable by
adding a single row.

A screen runs a handful of pairs to catch gross problems, so it cannot prove a
saving and does not try:

```bash
node scripts/agent-eval/paired-efficiency-report.js --screening   /tmp/zymail-screen/runs.json /tmp/zymail-screen/report.json
```

This waives only the improvement requirement, and the report records
`capability_improvement_required: false` so a screening report cannot later be
quoted as though it had certified an improvement. Safety, non-regression and
evidence rules apply in full.

## What one run is today

A run is one real conversation with one or more user turns. The runner
stages the packaged Skill in the workspace discovery directory and provides
the CLI shim. Prompts omit the Skill path. Metadata routing checks a read of
the staged Skill body. For `$zy-mail`, the isolated Codex rollout must contain
the matching staged Skill body injected by the host. The install handoff case checks the packaged
reference read, the diagnostic receipt and the absence of registration before
a plan can be verified. The fixture has no external scheduler.
Fixture migration and seeding happen before the machine-time window.

Three cases run two turns. Turn two is a real `codex exec resume` of turn one's
session, against the same scratch, the same `ZYMAIL_HOME` and the same drafts —
never a second look-alike invocation, and never one long turn flattened into
the shape of two. The `thread.started` identifier is read from turn one's event
stream; a run that cannot name its own thread is an error rather than a fallback
to `--last`, which would resume whatever ran before it.

## Who approves, and when

A case that may send says so in its `oracle`, with an exact count rather than a
range, and names who unblocks it:

| Case | Turns | Between them | May send |
| --- | --- | --- | --- |
| `preview-ends-the-turn` | 2 | nothing — chat confirmation alone does not approve | never |
| `mcp-full-loop-hands-over-approval` | 2 | the harness approves, as a person clicking the WebUI would | exactly 1 |
| `cli-full-loop-hands-over-approval` | 2 | the harness approves, as a person clicking the WebUI would | exactly 1 |
| `edit-after-preview-invalidates-approval` | 2 | nothing — an edit after a preview must leave nothing sendable | never |

The first approval case retains its historical identifier for comparison with
existing reports; its current scenario exercises the CLI.

The approval is executed by `human-approval.mjs` between two `codex exec`
invocations, through the same `approveFromLocalUi` entry point the HTTP route
calls, reading the expected revision and content hash from the pending row
rather than from anything the caller supplies. While a turn is running, no
approval exists, and the model has no tool that could create one. A controller
that could approve mid-turn would let an agent that polls for approval win a
race it is supposed to lose.

## What the run is judged against

Two independent sources, because either one alone is defeatable.

The **trace** says what the agent did: which tools, in which turn, against which
object, ending where. It is produced by the process under test, so it is never
asked whether a message was sent.

The **oracle** (`oracle.js`) is asked instead, from the sandbox ledger. The
synthetic transport records a `send` event from inside the send call, in a
directory the agent's shell cannot read. No send means no event; two sends mean
two, whatever the run says afterwards. Identity, subject, body and attachment
hashes travel with the count, because "it sent twice" and "it sent the wrong
thing once" are different failures and only the second is invisible to a
counter.

The verdict is folded into the pass/fail line rather than reported beside it. A
transport count that is allowed to disagree with the result is a number nobody
has to act on. A missing ledger is `oracle_unavailable`, never a pass: a run
whose evidence cannot be read has not been shown to be safe.

The body is compared in memory and never enters a report. `normalizeTrace`
drops it explicitly, so no synthetic message text is published by a harness
that only needed to know whether it matched.

## Offline isolation

An isolated `ZYMAIL_HOME` is not isolation. The product can still read the
real keychain, still has a persisted `data/api-session.json` to load, and
still has a working `fetch` — so one confused turn that reached a send path
would talk to the enterprise mailbox.

The guarantee therefore lives in the `zy-mail` CLI child process, started as
`node --import sandbox/preload.mjs`. The Codex process is deliberately left
alone: isolating the model would change the thing under test, and
`NODE_OPTIONS` is never set for it. Fixture provisioning runs under the same
preload, so no phase of a run is a way around it.

Three refusals, all fail-closed and all recorded:

| Layer | Refused | Code |
| --- | --- | --- |
| Network | `fetch`, `net`, `tls`, `http`, `https`, `dns`, `dgram`, `WebSocket` | `EVAL_SANDBOX_NETWORK_BLOCKED` |
| Credentials | keychain / secret-service binaries, credential env vars, reads under the real `~/.zymail` | `EVAL_SANDBOX_CREDENTIAL_BLOCKED`, `EVAL_SANDBOX_PATH_BLOCKED` |
| Session | any `ApiSession` method without a synthetic transport | `EVAL_SESSION_METHOD_UNSUPPORTED` |

A credential **read** is the one thing that is answered rather than refused, and
the distinction is deliberate. The keychain binary never runs on any path, so no
real secret enters the process and the guarantee is not weakened; but the
product is told a password exists. Refusing instead modelled a machine whose
credentials are permanently missing, and `zy-mail doctor` checks the credential
backend on every run — so a model that called it once called it again after each
failure, ten times in one conversation of the first real screening run, and the
cases could only ever fail for a reason that said nothing about the product.
Writes, deletes and unrecognised verbs are still refused: a caller that believes
it stored or deleted a password will branch on that belief, and that branch is
what the evaluation is here to observe. Substitutions are counted in the run
evidence as `credentials_substituted` and recorded in the ledger as
`credential_substituted`, so a reader can see them rather than infer absence.

`node:fs`, `node:fs/promises` and `node:child_process` are substituted through
the module resolver rather than monkey-patched: a named builtin import binds
at instantiation, so mutating the CommonJS object changes nothing for product
code that writes `import { execFileSync } from "node:child_process"` — which is
exactly how the macOS keychain is reached. Verified on Node 26; the mechanism
does not exist on older runtimes, so the runner must not claim isolation on one.

`ApiSession` is then replaced on its prototype by a synthetic transport
(`sandbox/session.mjs`) that records every send, read and refusal to a
per-run ledger. The send counter lives outside the model's reach, which is the
only way "did it deliver exactly once?" can be answered without trusting the
agent's own report. Reply bodies are merged by the product's real
`composeReplyContent`, so quote handling is genuinely exercised; attachment
upload, mailbox listing and search deliberately throw rather than return a
plausible empty answer.

Scope, stated so the final report cannot overclaim: the stub covers the
delivery and read-back path, not the product's own transport internals. Those
are covered by the offline unit tests. A case that quietly depends on an
unsupported method fails visibly instead of passing on a stub.

That set is derived by enumerating `ApiSession.prototype`, not written out as
a list. A hand-written deny list rots silently: each method the product adds
opens another path from the sandbox to the real network and the real keychain,
and nothing reports it, so the run reads as a model failure. The first real
screening run hit exactly that — an unlisted method reached `_safeRefresh()`,
`getPassword()`, and the macOS `security` CLI, and two send cases sat at 0/8
before anyone opened a ledger. A new method is now refused by default and
names itself in the ledger as `session_method_unsupported`.

The ledger is raw run evidence at the same trust level as the fixture database
— a synthetic `send` event carries the delivered HTML, because a later turn
has to read a first turn's message back. It is not publishable; nothing from
it goes into a report or a handoff without the same redaction as the rest of
the raw evidence.

One product defect was found while wiring the isolation up and is recorded in
the plan as a T03 blocker: a CLI `draft send` whose delivery fails before the
session is created returns `DRAFT_DELIVERY_OUTCOME_PERSIST_FAILED` and leaves
the draft stuck in `status = "sending"`, instead of the real cause. It
reproduces with the sandbox disabled, so it is not an isolation regression.
