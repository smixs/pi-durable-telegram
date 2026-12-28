# Changelog

## Unreleased

- Add the built-in `model` plugin: `/model` shows the choices in `PI_MODEL_CHOICES`, switches the model of the
  current chat or topic without a service restart, and stores the choice durably across restarts and `/new`.
- Add channel hooks for plugin commands and per-chat model selection. Plugin commands appear in Telegram's command
  list and `/help`; command buttons can run only under command replies, never under buttons drawn by the agent.
- Long `/help`, `/start` and plugin command replies are sent as several messages instead of being rejected by
  Telegram; a button row is never cut in two.
- A tap on a command button that arrives while its menu is still being recorded now runs the command instead of
  reaching the model.
- The staff lane is created with the service's model, not with the model the pi chat chose through `/model`.
- A chat's selected model is tried before the configured fallback chain; without a selection the fallback behavior is
  unchanged.

## 0.4.3 (2026-12-22)

- Separate conversations and queues for private topics on the main bot, with the old chat and history unchanged.
  Replies, commands, callbacks, drafts, files, helper reports, approvals and reminders follow the originating topic.
- Ignore inaccessible taps after acknowledgement. A draft stop targets its active submission. Machine lanes keep
  using the ordinary chat and the optional staff bot does not accept topic inputs.
- Thanks to @dandreevv for the routing design and the transport, integration and property tests adapted from
  [PR #4](https://github.com/smixs/pi-durable-telegram/pull/4) for [issue #3](https://github.com/smixs/pi-durable-telegram/issues/3).
  Topic naming stays manual.

## 0.4.2 (2026-12-22)

- Use the pi 1.11.0 stack, including `pi-mcp`. Claude Opus 5.6 and Sonnet 5.6 are in the standard Anthropic catalog.
- `/new` lists the queued messages the stop actually withdrew, including messages admitted while the stop was
  starting. Helper stops use the same withdrawal result. `/stop` and the draft stop button still keep queued messages
  and resume messages steered into the stopped turn.
- Add optional `PI_FALLBACK_MODELS` for ordinary chats and bounds on provider stream silence. When a provider goes
  silent and a fallback is available, the existing turn retries on that model without creating a duplicate input.
- Back up the data directory before upgrading from a release on pi 1.7.0. The first open upgrades SQLite to schema v3;
  to roll back, restore the snapshot alongside the previous package.

## 0.4.1 (2026-12-10)

- An owner's message that arrives while a machine run is busy now steers into that run by default. The run's answer is
  delivered once, as a reply to the owner's message; the machine input's delivery shares it instead of sending a second
  answer. Set `PI_OWNER_WHEN_BUSY=followUp` to keep the 0.4.0 behavior, where the message waits for a run of its own.
- A machine run's answer that explicitly asks the owner to choose (callback buttons or a non-rhetorical ❓ question)
  is no longer erased by a machine-quiet rewrite: the original question is delivered instead.

## 0.4.0 (2026-12-10)

Publishes the engine that runs with lanes, with everything specific to one installation moved into settings.

- Sources: the engine registers only its own lane sources. List every producer and the classes it may claim in
  `lanes.json: sources`; an unlisted source or class goes to pi. **Upgrade:** add `sources` before you upgrade a
  lanes installation, or its machine inputs move to pi.
- Texts: the staff lane's name, `/stop sh` replies, the activity card heading, the `bot_note` and `escalate` tool texts,
  the stuck-lane notice and the failed-compaction notice have neutral English defaults and can be replaced with
  `PI_TEXTS` (a JSON file, see docs/configuration.md#texts).
- Indicator: typing and a labeled draft on runs without an owner's message and while a compaction runs; preview and
  typing failures are logged at info, a 429 pauses typing; settings `PI_INDICATOR_*`.
- Answer check: a follow-up rewrite that another answer overtook is kept unsent (`answer_check_rewrite_stale`).
- Compaction: the postinstall patch adds a summary size guard, `PI_COMPACT_*` settings and a retry with a smaller
  target when the summary hits the token limit; a failed blocking compaction names its task, and a channel hook
  `compactionFailure` decides what the chat sees.
- Lanes: book `factory.*` classes are routed by `lanes.json: factory_routes`; a book escalation names who decides;
  `PI_MORNING_RELEASE_BIN` (off by default) receives the morning summary input.
- `tla/check.sh`: the TLC host is `TLC_HOST` (any host when unset).

## 0.3.9-lanes.10 (2026-12-06)

- Helpers can advance through compactions while reading new paths or receiving new tool output. Repeating the same results still trips the compaction guard, and the separate density limit remains in force.
- After compaction, the helper prompt shows the task, the existing `SCRATCH.md` path, and the next step from that draft when available.

## 0.3.9-lanes.9 (2026-12-05)

- Restored the lanes.5 admission contract while retaining the lanes.8 helper compaction guard.
- Factory notices can require the intended lane at admission. A route mismatch refuses the input before delivery.
- Factory activity uses the existing bot notes. Escalation names who must decide.

## 0.3.9-lanes.7 (2026-12-05)

- Fixed the helper compaction guard's bash evidence: a filename or quoted text containing `git commit` no longer counts as a commit, while a real commit still resets the run. Bash observation now follows `cd`/`pushd`/`popd` into sibling git worktrees and compares the first and final stamp of every entered tree, so writes outside the original cwd count as productive.

## 0.3.9-lanes.6 (2026-12-05)

- Helper compaction guard now counts compactions without a productive write: successful `write`/`edit`, `git commit`, or a bash call that changes the git working tree resets the run, while read-only `bash` and `history_*` calls do not.
- Added an independent helper compaction-density stop: by default, at least 10 compactions over more than 30% of the latest 30 helper answers stop the helper with the measured numbers.

## 0.3.8-lanes.0 (2026-12-04)

- the staff lane can queue a short activity line after work on a machine input. Activity sending is independent of polling. The existing SQLite store records deduplication and delivery results.
- Lane polling logs separate Telegram batches from durable owner admissions without logging message contents.

## 0.3.7-lanes.0 (2026-12-04)

- Optionally connect a separate Telegram bot to the staff lane through `lanes.json`. Private allow-listed messages and callback buttons use the existing the staff-lane conversation and reply through its bot. Polling offsets and admissions persist in `durable.sqlite`. Machine turns keep their existing quiet path.

## 0.3.6-lanes.0 (2026-12-04)

- New `pi-intake` messages in `pi` and `sh` start with `[src · cls · id]` on a separate line. Retries still compare the producer's body and recognize messages recorded before the upgrade.

## 0.3.5-lanes.0 (2026-12-04)

- Fixed the installed `pi-intake` command so invoking it through `node_modules/.bin/pi-intake` reaches the Unix socket and returns the engine reply or a temporary failure when the engine is unavailable.

## 0.3.4-lanes.0 (2026-12-04)

- Legacy 0.3.0/0.3.1 positioned (`client`) ledger records now backfill `stream`/`from`/`pos` alongside `bodySha256` on verified retry, so repeated identical retries return `known` instead of `stream passport differs` while mutated `pos` after backfill still raises `conflict`.
- `/stop sh` now withdraws queued helper reports before waiting for slow helpers (and again after waiting), so a new input arriving during the stop wait never wakes the staff lane with a stopped helper's report.
- `PI_LANES_STOP_TIMEOUT_MS` now enforces a 10-minute upper bound (`600000` ms) to prevent Node 32-bit timer overflow to 1 ms, and logs a `warn` (`lanes_stop_timeout_invalid`) whenever an out-of-range or invalid value falls back to the 30 s default.
- `/stop sh` now starts the `PI_LANES_STOP_TIMEOUT_MS` progress timer before aborting the staff lane's own run (`abortActiveRun`) and names the staff-lane run (and any pending helpers) in the intermediate notice before sending the final confirmation once everything terminates.

## 0.3.3-lanes.0 (2026-12-04)

- `/stop sh` cancels all live staff-lane helpers (including background helpers launched by earlier inputs while another input is running) and withdraws their queued reports before sending confirmation; independent queued inputs stay in the queue.
- Added `PI_LANES_STOP_TIMEOUT_MS` (default `30000` ms) with an intermediate progress notice before final `/stop sh` confirmation.
- Legacy 0.3.0/0.3.1 ledger records without `bodySha256` compare against the saved transcript/inbox body when available (`conflict` on mismatch, `bodySha256` backfill on match). Upgrades directly from `0.2.0` have no such records.
- Action-intent binding in the staff lane pins `followUpMode: "one-at-a-time"` and fails closed if a run binds multiple distinct input scopes.
- Note (0.3.2+ internal key format): the stuck-lane notice deduplication key changed from `stuck:sh:<task>` to `internal:lanes:stuck:sh:<task>` (not applicable when upgrading from `0.2.0`).

## 0.3.2-lanes.0 (2026-12-04)

- Bound the staff lane external action intent durably to input scope (`lanes.action-intent`) with startup metrics and retention pruning (`PI_LANES_INTENT_RETENTION_DAYS`) for provably completed inputs only.
- Scoped `pi-intake` ledger keys to `src`, added body/passport conflict detection (`LaneConflictError` / exit `65`), and migrated legacy 0.3.0/0.3.1 keys.
- Hardened socket input handling (`PI_LANES_MAX_LINE_BYTES`, `PI_LANES_SOCKET_TIMEOUT_MS`, JSON shape validation, socket tracking on stop) and token-file reads (`O_NOFOLLOW` + `fstat` ownership/mode checks in server and CLI).
- Bound the staff-lane helper ownership durably by owner conversation (terminating stale helpers on `PI_LANES_SH_WORKDIR` change) and cancelled bound helpers on `/stop sh`.

## 0.3.1-lanes.0 (2026-12-03)

- Added producer token authentication (`producers` map in `lanes.json` or `PI_LANES_PRODUCERS`) for `pi-intake`.
- Made `PI_LANES_SH_WORKDIR` fail-closed at startup (must exist and differ from `PI_WORKDIR`).
- Added initial the staff-lane action-intent guard and silent helper execution for the staff lane.

## 0.3.0-lanes.0 (2026-12-03)

- Added `PI_LANES=1`: local `pi-intake` Unix socket and CLI (`pi-intake`), quiet the staff lane (`sh`) lane alongside `pi`, `/stop sh`, `escalate` tool (`esc:<id>`), positioned streams (`client`), and the stuck-lane notice watchdog (`PI_LANES_STUCK_MIN`).

## 0.2.0 (2026-11-30)

- Built on pi 1.7.0: every Earendil package moves from 1.5.0 to exactly 1.7.0. The first start migrates the
  database (tool and generation task records); an older release cannot open it again, so stop the service and back
  up the data directory first. The OAuth rotation retry patch (INF-18) is retargeted to pi-durable 1.7.0.
- Channel hooks: a plugin registers the owner's own answer rules with `ctx.channel(hooks)`, kept outside this package
  so an upgrade never erases them: `choicesGuide` (replaces the buttons guidance in the prompt), `checkAnswer` (one
  rewrite request before anything is sent), `keepQuiet` (keep an answer unsent), `prepareAnswer` (rewrite rich
  Markdown; a line `===PART===` starts a new message), `previewText: false`, `voiceFallback`. See docs/hooks.md.
- Voice: OpenAI transcription (`OPENAI_STT_API_KEY` or `OPENAI_STT_API_KEY_FILE`, `OPENAI_STT_MODEL`,
  `PI_STT_LANGUAGE`) first, Deepgram as the fallback; `DEEPGRAM_MODEL` picks the Deepgram model. A failed download
  is retried once, then the `voiceFallback` hooks are asked.
- A tap on a button outside any row disables only its group of button lines, so a message may ask several questions
  with loose buttons.
- New built-in plugin `history` (`history_search`, `history_open`) over the durable store, with its own index file.
  Dates follow `PI_TIMEZONE` (default UTC); the owner's own messages are labelled with `PI_HISTORY_OWNER` (default
  `owner`).

- `helper` starts a background job and returns its ID. Each result, error or interruption arrives as a new input in the calling chat. `/stop` and the draft stop button end only the active turn.
- The helper task (`tg.helper`, now version 2) admits its job and sleeps on pi-durable's `SubmissionSettled` signal in one commit: it holds no invocation while the helper works and needs no waiter after a restart. A version-1 helper caught mid-flight by the upgrade finishes the old way (phase `legacy`). A version-2 task cannot be run by an older release.
- New built-in plugin `approval`: an `ask_approval` tool sends a question with two buttons and parks (pi-durable tool park on the `tg.approval` signal, no worker held) until a tap, a typed reply or `PI_APPROVAL_TIMEOUT_MINUTES` (default 60). Plugins get `ctx.telegram` (the channel's port and rich mode). New document `tg.approval-pending`.
- Images over the model's limits are fitted instead of refused: `read` of a large photo or screenshot attaches a downscaled copy made by pi-durable's Photon processor (WebAssembly, in a worker thread; no native dependency), cached per file; the file is not changed. pi-durable's `fit-images` extension fits images in every other tool result (MCP tools, plugins) before they are stored. Without the processor the old error stays.
- `/stop` no longer drops a message that was steered into the run it stops: the message is submitted again and answered after the stop (`tg.stop-resume` document). Queued messages already stayed.

## 0.1.10 (2026-11-03)

- Messages received while busy steer the current run at its next boundary, including tool rounds.
- Provider rate limits retry five times with 5/10/20/40/60 second backoffs.
- A stale draft stop button is silent while idle and logs `draft_stop_idle_ignored`.
- Install a version- and checksum-pinned pi-durable 1.5.0 patch automatically: OAuth rotation failures retry up to three times at 10/20/40 seconds. The external credential owner still performs refresh; the gateway waits and reads credentials again on the next request.

## 0.1.9 (2026-11-03)

- Upgrade all Earendil packages to exactly 1.5.0, including the new pi-schema tool builders.
- Adapt document checkpoints, live watches and failure reports to the new durable API.
- Persist Telegram retry backoffs and reminder waits as durable sleeps; cancelling a reminder ends its sleeping task immediately.
- SQLite storage upgrades automatically to schema v2. Before deployment, stop the service and back up the data directory; rolling back to pi 1.3.0 or earlier requires restoring that backup.

## 0.1.8 (2026-10-24)

- Replies carry the original message text or media caption as context; selected Telegram quotes take priority.

## 0.1.7 (2026-10-21)

- Fixed: a tap disables only its own button row, other questions in the same message stay answerable. A button
  outside any `<tg-button-row>` still disables every choice of the message.

## 0.1.6 (2026-10-19)

- Fix: after the bot (its token) changed, new messages were dropped as duplicates: Telegram starts message ids again,
  and the intake ring still held the old ids. The intake key is now `tg:<chat>:<message>:<date>`; a redelivered update
  keeps its date and is still dropped once. Keys written by earlier versions stay in the ring and match no new key.
- `update_duplicate` logs its reason: `redelivered` (info) when the same update was seen, `other_update` (warn) when
  only the message key was known, which means a message may have been lost.
- `/new` no longer drops queued messages silently: its reply says that the running request was stopped and lists the
  first words of each message dropped without an answer.

## 0.1.5 (2026-10-14)

- `helpers`: the `helper` tool hands a self-contained task to a helper agent with the same tools (without `helper`
  itself) and returns its final answer. Several calls in one answer run at once, up to `PI_HELPERS_MAX` (default 4)
  per chat; `PI_HELPER_MODEL` and `PI_HELPER_THINKING` pick the helpers' model. `/stop` and the draft's stop button
  stop helpers with the answer; after a restart a helper goes on where it was without getting its task twice.
- `reminders`: the `remind` tool adds (at a local time in `PI_TIMEZONE` or in minutes, once or `daily`, `weekdays`,
  `weekly` or every N minutes), lists and cancels reminders. A due reminder wakes the agent with its text in the chat,
  once per due time even across restarts; one missed while the service was down fires once after start, marked late.
  Reminders of a plugin that is off, or of a user taken off the allow-list, are dropped at their due time and never
  block startup. `cancel` ends a reminder at once; a calendar repeat fires once per local date, also when the clock
  goes back.
- Plugins get `models` and `now()` in their context. Plugins still cannot define tasks.

## 0.1.4 (2026-10-14)

- Plugins, off by default: `PI_PLUGINS` lists built-in plugins, local folders or npm packages installed in
  `<PI_DATA_DIR>/plugins`. A plugin that fails to load, returns an invalid extension or reuses a core name or section
  is skipped: the daemon starts, the log says why, each allowed user gets one line in the chat and `/status` lists
  loaded and failed plugins. A tool call left unfinished by a removed or broken plugin comes back to the model as an
  error and never blocks startup.
- `search`: the `web_search` tool over Tavily, Exa, Brave or Parallel. Results are marked as untrusted web data.
- `mcp`: tools of the MCP servers in `.mcp.json` (stdio and HTTP), named `mcp__<server>__<tool>`. A server that fails
  to start or does not answer in `PI_MCP_TIMEOUT` seconds is reported while the others load; MCP servers get no
  secrets unless their config names them.
- `skills`: one prompt section lists the skills in `<PI_WORKDIR>/skills`, pi's skills folder and `PI_SKILLS_DIRS`;
  the agent reads a skill's `SKILL.md` when a task matches.

## 0.1.3 (2026-10-14)

- Published on npm: `npm install -g pi-durable-telegram`, and `pi install npm:pi-durable-telegram` for the setup skill.
- Answers are Telegram rich messages: tables, task lists, headings and `<details>` folds render natively. Long
  answers are split within Telegram's limits; a refused rich message falls back to HTML. `TELEGRAM_RICH=never` keeps
  the old HTML messages.
- Buttons: the model can end a question with buttons; a tap is your next message, and the pressed button is marked.
- Answers stream as native Telegram drafts with a stop button that works like `/stop`; where drafts are refused the
  edited preview message is used as before.
- pi-durable, pi-ai and chord 1.2.0.

## 0.1.2 (2026-10-11)

- Nothing an allowed user sends is refused any more. Videos, animations and stickers are saved and handed to the
  agent like photos and documents. A file over 20 MB or a failed download is reported to the agent with its name,
  size and the reason. A location, contact, poll or any other message without text or a file arrives as its own
  fields. A voice note without a transcript (no Deepgram key, or the speech service failed) is saved as an audio
  file with the reason, where the bot used to answer "not supported" or "not configured" itself.

## 0.1.1 (2026-10-11)

- One-command installer: `curl -fsSL https://raw.githubusercontent.com/smixs/pi-durable-telegram/main/install.sh | bash`
  installs the official pi, opens it for `/login`, connects the bot, finds your Telegram id from your first message,
  takes the model pi runs, installs the daemon and starts the service. Run it again to update.
- The installer and the setup skill write the provider and model into the env file: a fresh pi saves no default the
  daemon could read, and the service used to stop with "not logged in" for another provider.
- The systemd unit no longer restarts in a loop on exit codes 2, 3 and 4 (bad config, data directory in use, not
  logged in).
- README rewritten in plain language; technical reference moved to `docs/` (install, configuration, how it works,
  security, library).

## 0.1.0 (2026-10-11)

First release.

- Telegram channel for `@earendil-works/pi-durable` 1.1.0: library (`createTelegramChannel`, two-step lifecycle) and
  the `pi-durable-telegram` CLI (`run`, `login <provider>`).
- One durable conversation per allowed private chat in SQLite; unfinished runs resume after a crash and their answers
  are still delivered. Delivery progress is durable, redelivered updates are dropped, a data-directory lock keeps a
  single owner.
- Streaming by editing one message (about one edit per second, 429-aware), Markdown to Telegram HTML with a plain-text
  fallback, splitting at 4096 characters.
- Messages during a run are queued and answered in order; `/new`, `/stop`, `/compact`, `/status`, `/help`.
- Forwarded messages reach the model marked as third-party content; a forwarded command is not run.
- Photos and documents saved to `<workdir>/inbox/`, images viewable by the model through `read`; `telegram_send_file`
  tool; voice, audio and video notes transcribed with Deepgram (optional).
- Workspace tools: `read` (with images), `write`, `edit`, `bash` without the service's secrets in its environment.
- `login <provider>` over SSH with pi-ai's OAuth flow, for machines without pi; credentials mode 600.
- Pi package: `pi install git:github.com/smixs/pi-durable-telegram` adds the `pi-durable-telegram` skill. Run it in pi on the server: it
  asks for a bot token, finds your Telegram id, installs and checks the systemd service.
- Shares pi's login and defaults: credentials come from pi's `auth.json` under pi's own lock (`PI_AUTH_FILE`
  overrides), and unset `PI_PROVIDER`, `PI_MODEL`, `PI_THINKING` follow pi's settings. A `<data dir>/auth.json`
  from an earlier build keeps working.
