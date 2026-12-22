# INF-18 acceptance model

`Inf18.tla` models the changed admission, idle-stop and provider-error retry decisions. Invariants:

- An input uses steering at the next run boundary.
- An idle draft stop produces no reply.
- A retry requires an enabled policy, a supported error and no context overflow.
- Authentication rotation has three retries at 10/20/40 seconds; ordinary transient errors have five at 5/10/20/40/60 seconds.
- A restart preserves the attempt and deadline (the model's stuttering crash).

Run `tlc -workers 1 -config docs/formal/Inf18.cfg docs/formal/Inf18.tla` from the repository root with Java and
tla2tools available. The green configuration has 160 distinct states. For negative checks, replace `Mutant = "none"`
in a copy of the configuration with each of `disabled`, `overflow`, `budget`, `delay`, `followUp`, `idle_reply`;
each must violate an invariant. The model abstracts provider classification and durable storage internals.

Code correspondence: `test/integration/delivery.test.ts` exercises steering during a tool round;
`test/integration/rich.test.ts` covers idle/active draft stop; `test/property/settings.test.ts` checks the upstream
delay calculation; `test/integration/auth-retry.test.ts` checks real generation checkpoints and budgets across
SQLite reopens, successful rotation and stopping a sleeping retry. `test/example/install.test.ts` packs and installs
the package in a clean npm project, checks all four fixes, idempotence and rejection of an unexpected upstream file.

## Private topics

`PdtTopics.tla` explores admission, execution and completion of two ordered turns in each of two topics, with an
optional stop of A. The stop may race with any of those operations. It preserves both queues and the active run in B.
Under fair progress all admitted turns finish or are explicitly stopped. The model assumes a validated stop and
abstracts transport, restarts and steering. See `test/integration/topics.test.ts` for two live queues, draft identity,
restart and callback routing. Routing tests here and in `topic-plugins`, `telegram-topics` and property `topics`
are adapted from @dandreevv's PR #4 (ed120e6).

Run `tlc -workers 1 -config docs/formal/PdtTopics.cfg docs/formal/PdtTopics.tla`. Substitute `PdtTopics-shared.cfg`
for a shared queue (`SeparateQueues`), `PdtTopics-both.cfg` for a chat-wide abort (`OnlyAStops`), or
`PdtTopics-drop.cfg` for losing queued work (`Conserved`).

## Withdrawn inputs

`PdtWithdrawn.tla` separates a conversation abort (`/new`) from a run stop (`/stop`). An input can be admitted
before the command, between its start and the abort commit, or after that commit. The reply enumerates the abort
commit's withdrawals, not a prior snapshot. Inputs submitted with `onAbort: "keep"` remain in the queue. `/stop`
keeps the queue and resubmits an input steered into the stopped turn. Delivery failures, repeated commands and
withdrawals in other conversations are outside this bounded model.

Run `tlc -workers 1 -config docs/formal/PdtWithdrawn.cfg docs/formal/PdtWithdrawn.tla`. The stale snapshot breaks
`ExactReport`; the two stop mutants break `StopPreservesInputs` by dropping the queue or the steer. See
`test/integration/commands.test.ts`, `test/integration/stop-steered.test.ts`, and
`test/integration/compaction-guard.test.ts` for the real abort receipt and resubmission paths.

## Background helpers

`BackgroundHelpers.tla` models two launches, independent completion, parent stop and replay after restart. A parent
can finish with helpers still working. Stopping that parent preserves the helpers. A launch receipt prevents a
duplicate start. Each terminal outcome commits with one report admission.

Run `tlc -workers 1 -config docs/formal/BackgroundHelpers.cfg docs/formal/BackgroundHelpers.tla`. With each of `wait`,
`cascade`, `duplicate` and `lost-report` in place of `none`, TLC should report an invariant violation.
`test/integration/helpers.test.ts` checks the launch and wake path against SQLite and exercises stop, restart, abort and
provider failure using a fake model and Telegram port. The model treats the database commits as atomic and abstracts
the transport from input admission to answer delivery.

## History index

`history/HistoryIndex.tla` models the history plugin's search index: one version at a time, the cursor and watermark
order, and rebuilding without dropping a generation that a running process still reads. `history/check.sh` runs the main
model and every configuration in `history/mutants/` (each `.cfg` names the invariant it must break on its first line);
it takes a shared TLC slot lock, which `history/test-lock.sh` exercises with a stub Java.
