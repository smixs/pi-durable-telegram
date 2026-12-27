# Configuration

Configuration comes from the environment, optionally loaded from a file with `--env-file <path>` (real environment
variables win over the file). Invalid values stop the daemon at start with one line per problem.

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `TELEGRAM_BOT_TOKEN` | yes | | Bot token from @BotFather |
| `TELEGRAM_ALLOWED_USER_IDS` | yes | | Comma-separated Telegram user ids allowed to use the bot |
| `PI_PROVIDER` | no | pi's default, else `anthropic` | pi-ai provider id |
| `PI_MODEL` | no | pi's default, else `claude-opus-5-5` | Model id of the provider; with `PI_PROVIDER=anthropic`, select `claude-opus-5-6` or `claude-sonnet-5-6` from the built-in catalog |
| `PI_FALLBACK_MODELS` | no | unset | Ordered fallback list for ordinary Telegram chats, e.g. `anthropic/<model>@high`; comma-separated `provider/model[@thinking]` entries. Each candidate needs its own provider credentials. |
| `PI_MODEL_CHOICES` | when `model` is enabled | | `model` plugin: comma-separated `[Label=]provider/model[@thinking]` choices for `/model`; without `@thinking` the service thinking level is used |
| `PI_MODEL_FIRST_CHUNK_MS` | no | `90000` | Maximum silence before the first nonempty provider delta; set in the daemon's process environment |
| `PI_MODEL_NEXT_CHUNK_MS` | no | `45000` | Maximum silence between nonempty provider deltas; set in the daemon's process environment |
| `PI_THINKING` | no | pi's default, else `high` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`; checked against the model |
| `PI_WORKDIR` | no | current directory | The agent's working directory |
| `PI_DATA_DIR` | no | `$XDG_STATE_HOME/pi-durable-telegram` or `~/.local/state/pi-durable-telegram` | SQLite storage and lock |
| `PI_AUTH_FILE` | no | pi's `~/.pi/agent/auth.json` (or `$PI_CODING_AGENT_DIR/auth.json`) | Credentials file, shared with pi under pi's own lock. A `<PI_DATA_DIR>/auth.json` from an older version is used while pi has none |
| `PI_INSTRUCTIONS` | no | `<PI_WORKDIR>/AGENTS.md` | Project instructions added to the system prompt; re-read when the file changes |
| `PI_CONTEXT_CAP` | no | model window | Compact the context once it grows past this many tokens (in the background from three quarters of it) |
| `DEEPGRAM_API_KEY` | no | | Enables voice transcription |
| `DEEPGRAM_MODEL` | no | `nova-3` | Deepgram model; `nova-2` keeps words that nova-3 masks |
| `OPENAI_STT_API_KEY` | no | | OpenAI transcription first, Deepgram (when set) as the fallback |
| `OPENAI_STT_API_KEY_FILE` | no | | A file that holds that key, read at start (the variable wins) |
| `OPENAI_STT_MODEL` | no | `gpt-transcribe` | OpenAI transcription model |
| `PI_STT_LANGUAGE` | no | detect | Language hint for OpenAI transcription, such as `ru` |
| `PI_HISTORY_OWNER` | no | `owner` | Name the history plugin shows for your own messages |
| `PI_APPROVAL_TIMEOUT_MINUTES` | no | `60` | How long `ask_approval` waits for a tap before it answers `expired` |
| `TELEGRAM_API_ROOT` | no | `https://api.telegram.org` | Bot API server (for a local Bot API server) |
| `TELEGRAM_RICH` | no | `auto` | `auto`: answers are rich messages (tables, task lists, folds, buttons) streamed as native drafts with a stop button; `never`: Telegram HTML messages streamed by editing one message |
| `PI_LOG_LEVEL` | no | `info` | `debug`, `info`, `warn` or `error` |
| `PI_PLUGINS` | no | none | Comma-separated plugins to load: `search`, `mcp`, `skills`, `helpers`, `reminders`, `model`, `history`, `approval`, a path (absolute, `~` or relative to `PI_WORKDIR`) or an npm package installed in `<PI_DATA_DIR>/plugins`; see [plugins](plugins.md) |
| `PI_SEARCH_PROVIDER` | no | first key found | `search` plugin: `tavily`, `exa`, `brave` or `parallel` |
| `TAVILY_API_KEY` | no | | `search` plugin: Tavily key |
| `EXA_API_KEY` | no | | `search` plugin: Exa key |
| `BRAVE_API_KEY` | no | | `search` plugin: Brave Search API key |
| `PARALLEL_API_KEY` | no | | `search` plugin: Parallel key |
| `PI_MCP_CONFIG` | no | `<PI_WORKDIR>/.mcp.json` | `mcp` plugin: the MCP servers file (absolute, `~` or relative to `PI_WORKDIR`) |
| `PI_MCP_TIMEOUT` | no | `30` | `mcp` plugin: seconds each server has to start and list its tools (keep under 60) |
| `PI_SKILLS_DIRS` | no | | `skills` plugin: more comma-separated skill folders, after `<PI_WORKDIR>/skills` and pi's `~/.pi/agent/skills` |
| `PI_HELPER_MODEL` | no | the main model | `helpers` plugin: `provider/model` helpers run on; another provider needs its own `login` |
| `PI_HELPER_THINKING` | no | the main level; `off` with `PI_HELPER_MODEL` | `helpers` plugin: thinking level of helpers |
| `PI_HELPERS_MAX` | no | `4` | `helpers` plugin: helper calls running at once per chat or topic |
| `PI_HELPER_COMPACTION_LIMIT` | no | `3` | `skills` plugin: compactions in a row without a productive write that stop a helper (`0` disables the guard) |
| `PI_HELPER_COMPACTION_DENSITY_MIN` | no | `10` | `skills` plugin: compactions required before the independent density stop (`0` disables it) |
| `PI_HELPER_COMPACTION_DENSITY_RESPONSES` | no | `30` | `skills` plugin: latest helper answers in the density window |
| `PI_HELPER_COMPACTION_DENSITY_PERCENT` | no | `30` | `skills` plugin: compaction share over which the density window stops a helper |
| `PI_APPROVAL_TIMEOUT_MINUTES` | no | `60` | `approval` plugin: minutes an `ask_approval` question waits before it reports `expired` |
| `PI_TIMEZONE` | no | the server's zone | `reminders` plugin: IANA time zone (`Europe/Berlin`) for reminder times and the date in the prompt |
| `PI_LANES` | no | unset | Set to `1` to enable `pi-intake` and the quiet staff lane |
| `PI_LANES_SH_WORKDIR` | when `PI_LANES=1` | | Dedicated working directory for the staff lane (must exist and differ from `PI_WORKDIR`) |
| `PI_LANES_SOCKET` | no | `<PI_DATA_DIR>/pi-intake.sock` | Local Unix socket path for `pi-intake` |
| `PI_LANES_ALLOW` | no | `<PI_DATA_DIR>/lanes.json` | JSON allow-list, `sources` (each producer and the classes it may claim), optional producer token-file map and `factory_routes` |
| `PI_LANES_PRODUCERS` | no | | Optional separate JSON file for producer credentials |
| `PI_LANES_PI_CHAT` | no | first `TELEGRAM_ALLOWED_USER_IDS` | Target Telegram chat id for the `pi` lane (ordinary chat only, not a topic) |
| `PI_LANES_STUCK_MIN` | no | `30` | Minutes before a running staff-lane task reports the stuck-lane notice to `pi` |
| `PI_LANES_STOP_TIMEOUT_MS` | no | `30000` | Milliseconds (1..`600000`, max 10 min) `/stop sh` waits while aborting the staff-lane run and its helpers before sending an intermediate progress notice (invalid or out-of-range values log a `warn` and fall back to `30000`) |
| `PI_LANES_MAX_LINE_BYTES` | no | `2097152` | Maximum UTF-8 byte length of one newline-delimited `pi-intake` socket request |
| `PI_LANES_SOCKET_TIMEOUT_MS` | no | `10000` | Milliseconds to wait for a complete newline-delimited `pi-intake` socket request |
| `PI_LANES_INTENT_RETENTION_DAYS` | no | `7` | Retention age in days before provably completed `lanes.action-intent` records are pruned at startup |
| `PI_MORNING_RELEASE_BIN` | no | unset | Program that receives a `book` `factory.summary_morning` input on stdin (`<bin> in`) before it is routed; unset: off |
| `PI_OWNER_WHEN_BUSY` | no | `steer` | How an owner message joins a busy run that answers no owner message yet: `steer` enters it at the next tool boundary and its answer is delivered once as the owner's reply; `followUp` waits for a run of its own. A run already answering the owner takes the next owner message as `steer` either way |
| `PI_TEXTS` | no | unset | JSON file replacing the texts in [Texts](#texts) |
| `PI_INDICATOR_BACKGROUND` | no | `on` | `off`: runs without an owner's message (reminder, internal task, intake, helper report) show no typing and no draft |
| `PI_INDICATOR_LABEL` | no | `⚙ background: {kind}` | First line of a background run's draft |
| `PI_INDICATOR_KINDS` | no | `remind:=reminder,internal:=internal task,in:=intake,helper-report:=helper report` | `{kind}` by the run's request-id prefix (`prefix=kind`, comma-separated, first match wins) |
| `PI_INDICATOR_KIND_OTHER` | no | `background task` | `{kind}` when no prefix matches |
| `PI_INDICATOR_COMPACTING` | no | `🗜 compacting memory` | Draft line while a compaction runs inside the run; empty: no line |
| `PI_INDICATOR_EDIT_MS` | no | `1000` | Least milliseconds between two preview updates (1000..60000) |
| `PI_INDICATOR_DRAFT_REFRESH_MS` | no | `20000` | A quiet draft is re-sent this often (1000..29000) |
| `PI_INDICATOR_TYPING_MS` | no | `4500` | "typing…" is repeated this often (1000..5000) |
| `PI_COMPACT_MAX_TOKENS` | no | `16000` | Token cap of one compaction summary response (1000..32000) |
| `PI_COMPACT_MAX_CHARS` | no | `12000` | First summary target in characters (2000..40000); a longer summary is cut in the middle |
| `PI_COMPACT_THINKING` | no | `off` | `low` allows low reasoning for the summary |
| `PI_COMPACT_LENGTH_ATTEMPTS` | no | `3` | Attempts when the summary hits the token limit (1..10) |
| `PI_COMPACT_LENGTH_STEP_CHARS` | no | `4000` | Characters taken off the target after each token-limited attempt (500..20000) |
| `PI_COMPACT_BUDGET_MS` | no | `120000` | Shared time budget of one compaction's attempts and pauses (1000..600000) |

A value of a `PI_INDICATOR_*` or `PI_COMPACT_*` setting out of its range keeps the default; an indicator problem is
logged once as `indicator_setting_invalid`. An unknown `PI_OWNER_WHEN_BUSY` keeps `steer` and is logged once as
`owner_steer_setting_invalid`.

Example `~/.config/pi-durable-telegram/env`:

```sh
TELEGRAM_BOT_TOKEN=123456789:AA...
TELEGRAM_ALLOWED_USER_IDS=111111111
PI_WORKDIR=/home/me/projects
DEEPGRAM_API_KEY=...
PI_PLUGINS=search,skills
TAVILY_API_KEY=...
```

---

Back to the [README](../README.md).

## Texts

`PI_TEXTS` names a JSON object whose keys replace the engine's texts; a missing key keeps its default. `{name}`
placeholders are filled in; `{staff}` is the staff lane's name everywhere. A file that cannot be read, a key the engine
does not know or an empty value is logged once at startup as `texts_setting_invalid` and the default stays.

| Key | Default | Placeholders |
|---|---|---|
| `staff` | Staff | — |
| `stopStillRunAndHelpers` | {staff} is stopping; its run and {helpers} are still finishing. | `{staff}`, `{helpers}` |
| `stopStillRun` | {staff} is stopping; its run is still finishing. | `{staff}` |
| `stopStillHelper` | {staff} is stopping; {helpers} is still finishing. | `{staff}`, `{helpers}` |
| `stopStillHelpers` | {staff} is stopping; {helpers} are still finishing. | `{staff}`, `{helpers}` |
| `stopStopping` | {staff} is stopping. | `{staff}` |
| `stopHelperOne` | helper {names} | `{names}` |
| `stopHelperMany` | helpers {names} | `{names}` |
| `stopNotActive` | {staff} lane is not active. | `{staff}` |
| `stopNothing` | {staff}: nothing is running. | `{staff}` |
| `stopDone` | {staff} stopped. | `{staff}` |
| `stopDoneQueued` | {staff} stopped. {queued} queued message(s) will continue. | `{staff}`, `{queued}` |
| `activityHeading` | {staff} · recent actions | `{staff}` |
| `botNoteDescription` | {staff} only, after finished work on a machine input: one short line to the owner in the {staff} bot. No codes or paths. Skip it for a check without action. The card updates after the run ends. | `{staff}` |
| `botNoteNeedsMachineInput` | bot_note needs a machine input of the {staff} lane | `{staff}` |
| `botNoteOnlyStaff` | bot_note works only in the {staff} lane | `{staff}` |
| `botNoteOneLine` | One line of up to 300 characters is needed | — |
| `botNoteQueued` | Line recorded. | — |
| `botNoteKnown` | A line for this run is already recorded. | — |
| `escalateDescription` | Use for a decision or action that requires pi or the owner. Report routine work through bot_note. {staff} only: report to pi (and through pi to the owner) about one input you work on. `about` is the input's id from its header (for example notice:wake_pi:T12:e34). The report reaches pi once, even if this call repeats. | `{staff}` |
| `escalateReport` | [{staff} → pi, re {about}] {text} | `{staff}`, `{about}`, `{text}` |
| `escalateAdmitted` | Escalation on {about}: passed to pi. | `{about}` |
| `escalateKnown` | Escalation on {about}: already passed to pi earlier. | `{about}` |
| `stuckNotice` | [{staff} stuck] the {staff} run (task {task}) has been running {minutes} min, inputs in the run: {inputs}. /stop sh stops the {staff} run and continues the queue. | `{staff}`, `{task}`, `{minutes}`, `{inputs}` |
| `unknownClass` | [unknown class {src}/{cls}] {text} | `{src}`, `{cls}`, `{text}` |
| `compactionFailed` | ⚠ The run stopped: the conversation memory could not be compacted. The next message retries the compaction automatically. | — |

Example: `{"staff": "Ops", "stopDone": "{staff} has stopped."}`.
