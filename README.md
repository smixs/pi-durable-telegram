<p align="right"><b>EN</b> · <a href="./README.ru.md">RU</a></p>

<div align="center">

<img src="assets/header.webp" alt="pi durable via telegram: an orange paper airplane flies across the sky toward a small server with a cat on its roof, an always-on durable pi agent you reach from Telegram" width="100%">

# pi-durable telegram

**Your own AI agent that lives on your server and answers you in Telegram.**

[![npm](https://img.shields.io/npm/v/pi-durable-telegram?color=brightgreen)](https://www.npmjs.com/package/pi-durable-telegram)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![built on pi-durable](https://img.shields.io/badge/built%20on-pi--durable-4A97BE)](https://github.com/earendil-works/pi/tree/main/packages/durable)
[![pi package](https://img.shields.io/badge/pi-package-E0873A)](https://pi.dev/packages)
[![Telegram](https://img.shields.io/badge/Telegram-bot-26A5E4?logo=telegram&logoColor=white)](https://core.telegram.org/bots)

[Install](#install) · [What you can do](#what-you-can-do) · [Commands](#commands) · [More](#more)

</div>

---

Built on [pi](https://pi.dev), an open-source coding agent, and its new durable engine
[pi-durable](https://earendil.com/posts/pi-durable/).

**How it differs from plain pi.** When plain pi dies, you restart it, find the session and say "continue". pi-durable stores the conversation, queue and task checkpoints. After a crash or reboot it resumes durable work under a bounded retry policy.

## Install

You need a Linux server, a Telegram account and an AI subscription or API key. On the server, run:

```sh
curl -fsSL https://raw.githubusercontent.com/smixs/pi-durable-telegram/main/install.sh | bash
```

It asks a few questions and your bot answers you in Telegram. Run it again to update.

It is also on npm: `npm install -g pi-durable-telegram`, then set it up by hand as in
[docs/install.md](docs/install.md#manual-install).

<details>
<summary>What the script does, step by step</summary>

The script first tells you what it is going to do and asks if it may continue. Then:

1. **Installs pi**, the official one from [pi.dev](https://pi.dev).
2. **Opens pi so you can sign in** to your AI provider. Type `/login`, pick the provider, then `/quit`.
3. **Asks for a bot token.** In Telegram, open [@BotFather](https://t.me/BotFather), send `/newbot`, and copy the token
   it gives you. Then send your new bot any message, so the script learns who you are.
4. **Starts the agent** and waits until the bot answers you.

Already use pi? `pi install npm:pi-durable-telegram` adds a setup skill that does the same from inside pi.
More in [docs/install.md](docs/install.md).

</details>

## What you can do

- **Ask from anywhere.** "Check why the site is down", "what is eating the disk". The agent works on the server and
  answers in the chat.
- **Send it things.** A photo of an error, a PDF, a voice note. It reads, looks and listens, and sends files back.
- Reply to a message to give the agent its text or caption as context; a selected quote takes priority.
- **Walk away.** Close the laptop and come back in an hour: the answer is waiting, even if the server restarted.
- **Read it easily.** Answers can carry tables, checklists and buttons: tap a button instead of typing the reply.
  While the agent types, a stop button sits under its answer.

## Private chat topics

Enable Threaded Mode for the main bot in BotFather, then create a topic in your private chat. Each topic has its
own history and queue. A long task in one topic does not block another. `/new` resets just that topic; `/stop`
stops its current run and keeps queued work. Replies, drafts, buttons, files, helpers and reminders follow the topic.
The ordinary chat keeps its existing history. No new environment variable is required. Topics share the same working
directory, tools and permissions; they are not sandboxes. Name topics yourself in Telegram.

## Commands

| Send this | And the agent will |
|---|---|
| anything: text, a photo, a video, a file, a voice note, a location | work on it and answer |
| `/new` | start a fresh context (history is kept); report the queued messages that were actually withdrawn |
| `/stop` | stop what it is doing right now; messages you sent meanwhile still get answers |
| `/compact` | shorten a long conversation to its essentials |
| `/status` | show the AI model in use, how full the memory is and what it has cost |
| `/help` | show this list |

## More

<details>
<summary><b>How it works</b></summary>

<img src="assets/how-it-works.webp" alt="How it works: a person on a bench sends paper airplanes from a phone to a small server on the horizon, and answers fly back" width="100%">

Your message goes to Telegram, the agent on your server picks it up, thinks, uses its tools and types the answer back
into the chat while you watch. Nothing has to be opened to the internet: the agent calls Telegram itself, so you need
no domain and no web server.

<img src="assets/durable.webp" alt="A server drawn as a closed book with a bookmark ribbon, its plug pulled out: it remembers where it stopped" width="100%">

**It keeps its place.** The conversation, incoming queue and delivery checkpoints are saved. After a crash, the
agent resumes durable work and retries interrupted model requests within its retry limit. Live text may trail
storage by up to one second. Messages you send while it is busy wait in line. Delivery boundaries are described
in [how it works](docs/how-it-works.md#what-durable-means-here).

</details>

<details>
<summary><b>Plugins</b></summary>

The core stays small: it carries your messages, files, buttons and answers. Extra powers come as plugins that ship in
the same package and stay off until you switch them on with one line in the settings, for example
`PI_PLUGINS=search,skills,helpers,reminders,model`. A plugin can also be your own, from a folder or from npm.

With `skills` and `helpers` enabled, successful writes and new tool results count as progress between compactions. The guard stops repeated work and separately limits compaction density. Give long-running helpers a `SCRATCH.md` path (or the factory brief's `REPORT.md` path) and have them keep a `Следующий шаг:` or `Next step:` line in the draft. After a compaction the helper prompt shows the task, draft path and that line.

| Plugin | What it gives the agent | Status |
|---|---|---|
| Web search | looks things up on the internet with your Tavily, Exa, Brave or Parallel key | available |
| MCP | connects MCP servers: calendars, databases, your own tools | available |
| Skills | a folder of instructions it reads when a task needs them | available |
| Helpers | splits a job between background agents and gets their reports as new messages | available |
| Tasks and reminders | does something later on its own and writes to you first | available |
| Model switch | `/model` switches the model of the current chat or topic and remembers the choice | available |
| Approval | asks before a risky step with two buttons and waits for your tap | available |

How to switch each one on and how to write your own: [docs/plugins.md](docs/plugins.md).

</details>

<details>
<summary><b>Lanes (staff lane &amp; pi-intake)</b></summary>

Set `PI_LANES=1` to enable the local `pi-intake` Unix socket and the quiet staff lane (`sh`). `/stop sh` stops the active staff-lane run and cancels all live staff-lane helpers (withdrawing their queued reports while keeping independent queued inputs).

| Variable | Default | Meaning |
|---|---|---|
| `PI_LANES` | unset | Set to `1` to enable `pi-intake` and the quiet staff lane |
| `PI_LANES_SH_WORKDIR` | required when `PI_LANES=1` | Dedicated working directory for the staff lane (must exist and differ from `PI_WORKDIR`) |
| `PI_LANES_SOCKET` | `<PI_DATA_DIR>/pi-intake.sock` | Local Unix socket path for `pi-intake` |
| `PI_LANES_ALLOW` | `<PI_DATA_DIR>/lanes.json` | JSON file with `allow` class patterns, `sources` (each producer and the classes it may claim), optional `producers` token-file map, optional `factory_routes` and optional `bots.sh` binding |
| `PI_LANES_PRODUCERS` | unset | Optional separate JSON file for producer credentials (`mode 0600`, owned by process user) |
| `PI_LANES_PI_CHAT` | first `TELEGRAM_ALLOWED_USER_IDS` | Target Telegram chat id for the `pi` lane |
| `PI_LANES_STUCK_MIN` | `30` | Minutes before a running staff-lane task triggers the stuck-lane notice (`stuckNotice`) to `pi` |
| `PI_LANES_STOP_TIMEOUT_MS` | `30000` | Milliseconds (1..`600000`, max 10 min) `/stop sh` waits while aborting the staff-lane run and cancelling its helpers before sending an intermediate «Staff is stopping…» notice (`stopStill*` texts) and continuing to wait for final confirmation; invalid or out-of-range values log a `warn` and fall back to `30000` |
| `PI_LANES_MAX_LINE_BYTES` | `2097152` | Maximum UTF-8 byte length of one newline-delimited socket request |
| `PI_LANES_SOCKET_TIMEOUT_MS` | `10000` | Milliseconds to wait for a complete newline-delimited socket request |
| `PI_LANES_INTENT_RETENTION_DAYS` | `7` | Retention age in days before provably completed `lanes.action-intent` records are pruned at startup |
| `PI_MORNING_RELEASE_BIN` | unset | Program that receives a `book` `factory.summary_morning` input on stdin (`<bin> in`) before it is routed; unset turns this off |
| `PI_TEXTS` | unset | JSON file that replaces the lane and notice texts (the staff lane's name, `/stop sh` replies, tool descriptions); see [Configuration](docs/configuration.md#texts) |

**Sources.** The engine registers only its own sources. List every producer in `lanes.json` with the classes
it may claim; an input whose source or class is not listed goes to pi:

```json
{
  "allow": ["infra.*"],
  "sources": {
    "host-watch": ["infra.host_down", "infra.host_back"],
    "client-watch": ["client"]
  }
}
```

A source that claims a protected class (`owner`, `owner.waiting`, `client`, `money`, `form`, `escalation`) may claim
only protected classes; a mixed entry makes the file invalid and the last valid one stays in force.

**Legacy ledger records (0.3.0 / 0.3.1):** records admitted by 0.3.0/0.3.1 did not store `bodySha256` or stream passport fields. On retry, 0.3.4 compares against the saved transcript/inbox body when present (raising `conflict` on mismatch and backfilling `bodySha256` plus `stream`/`from`/`pos` on match); if no saved body is available, the body of legacy 0.3.0/0.3.1 records is not verified and `known` is returned. Deployments upgrading directly from `0.2.0` have no 0.3.0/0.3.1 ledger records.

`pi-intake --expect-lane <pi|sh> --source <source> --class <class> --id <id>` requires the given lane.
A route mismatch returns 65 before any new admission. A retry reads the recorded lane even after a routing change.

### The staff lane's Telegram bot

Machine inputs, escalations and legacy retries address the ordinary chat of `PI_LANES_PI_CHAT`, never a topic.
Send the main bot a message outside topics first. A topic alone does not initialize that route. `/stop sh` still
explicitly targets the staff lane; its status reply goes to the topic that issued the command.

The separate staff bot represents one shared staff conversation. Use it without topics. It skips topic messages and
acknowledges topic or inaccessible buttons without forwarding them. Its polling cursor still advances.

Add `bots` to the existing `lanes.json`, keeping its `allow` and `producers` entries.

```json
{
  "bots": {
    "sh": { "tokenFile": "~/.config/pi-staff/bot-token", "enabled": false, "activity": false }
  }
}
```

`PI_LANES=1` and `bots.sh.enabled: true` enable polling at restart. A relative token path is relative to
`lanes.json`. Use a regular, nonempty file owned by the service user with mode `0600`. Use a different bot
from the primary Telegram bot. Private messages and callback data from `TELEGRAM_ALLOWED_USER_IDS` reach
the existing staff-lane conversation. Slash messages in this bot go to the staff lane as text. Replies use this bot and the
configured `TELEGRAM_RICH` mode. Only owner turns create Telegram replies. The offset, deduplication record,
owner input and reply task share the existing `durable.sqlite`.

With `bots.sh.activity: true`, the machine lane can call `bot_note(text)` once after doing work on a machine
input. It can still escalate decisions to pi. The note goes to the allowed `PI_LANES_PI_CHAT`, or the first
`TELEGRAM_ALLOWED_USER_IDS` entry if unset, after the turn settles. Nearby notes are combined. Activity works with
`enabled: false` while another service polls the same bot. Both flags default to false. A definitive Telegram
rate limit is retried at most twice. An ambiguous delivery is recorded and logged for inspection.

**Switching from a separate staff-bot service.** Install 0.3.7 or later with the new entry disabled and verify the
primary daemon starts. Keep the old service and its data available for rollback. For the live check, follow this
order as the service user.

1. Stop the old service that polls the staff bot.
2. Set `bots.sh.enabled` to `true` in `lanes.json`.
3. `systemctl --user restart pi-durable-telegram.service`
4. Check the journal for `lane_bot_polling`. Send a private test message to the staff bot, check for
   `lane_bot_message_admitted`, verify the reply and
   its button in that chat, and verify a message to pi still appears in pi. Retire the old service only after
   these checks pass.

If two pollers use the same bot, the journal reports `lane_bot_polling_conflict` (409). The lane poller backs
off and retries while the primary daemon keeps running. Stop the competing poller before repeating the live check.

**Rollback.** Set `bots.sh.enabled` to `false` and restart `pi-durable-telegram.service`. Once the lane poller is
off, start the old staff-bot service again and check its reply. This rollback keeps the new version installed.
Unfinished lane replies stay in the new daemon's SQLite and can resume with the same bot when re-enabled.
Drain them before a binary downgrade to a version without the `tg.lane-deliver` task definition.

</details>

<details>
<summary><b>Is it safe?</b></summary>

<img src="assets/security.webp" alt="A narrow server house with one orange door: one paper airplane flies in through the porthole, the grey ones lie by the fence" width="100%">

- **Only you can talk to it.** The bot answers the Telegram accounts you allowed and silently ignores everyone else.
  Nothing strangers send is read, saved or passed to the AI.
- **It is powerful, so treat it that way.** The agent can do on the server whatever your user can. Do not add people
  you would not give a password to, and on a server with important data give the agent its own user.
- **Your data stays with you.** Conversations and files live on your server. Only the text the AI needs goes to the AI
  provider you chose.

The details are in [docs/security.md](docs/security.md).

</details>

<details>
<summary><b>Questions</b></summary>

**Do I need to be a programmer?**
No, but you need a server and you need to paste one command into it. After that everything happens in Telegram.

**What does it cost?**
The software is free. You pay for the server and for the AI you connect: a subscription you already have or an API key.
`/status` shows what a conversation has cost.

**Which AI can I use?**
Whatever pi supports: Claude, ChatGPT, Gemini, OpenRouter, DeepSeek and many more. You choose it when you sign in.
Using a Claude subscription in third-party tools may be restricted by Anthropic's terms, so check them first.

**Can my team use the same bot?**
Yes. Add their Telegram ids to the settings and each person gets a private conversation. Everyone you add gets the
same power over the server.

**Does it work in group chats?**
Not yet, only in private chats.

**Does it understand voice messages?**
Yes, if you add a [Deepgram](https://deepgram.com) key during installation.

**How do I remove it?**
A few commands, listed in [docs/install.md](docs/install.md#removing).

</details>

<details>
<summary><b>Documentation</b></summary>

| Read this | When you want to |
|---|---|
| [docs/install.md](docs/install.md) | see what the installer does, install by hand, update or remove |
| [docs/configuration.md](docs/configuration.md) | change the model, the working folder or other settings |
| [docs/how-it-works.md](docs/how-it-works.md) | understand the internals and what exactly survives a crash |
| [docs/security.md](docs/security.md) | know the security boundaries in detail |
| [docs/library.md](docs/library.md) | build your own app on top of it, or contribute code |
| [CHANGELOG.md](CHANGELOG.md) | see what changed between versions |

</details>

<details>
<summary><b>For AI agents</b></summary>

If you are an AI agent reading this for a person, here is where things are and what makes this project different.

**Where to look**

- [llms.txt](llms.txt) has the key facts in a few lines.
- [skills/pi-durable-telegram/SKILL.md](skills/pi-durable-telegram/SKILL.md) is a step-by-step setup you can follow
  yourself inside pi: checking the machine, the bot, the model, the service, and how to verify it for real.
- [install.sh](install.sh) is the same setup as one readable Bash script; [docs/install.md](docs/install.md) explains
  each step and lists the commands to update and remove.
- [docs/configuration.md](docs/configuration.md) lists every setting; [docs/how-it-works.md](docs/how-it-works.md)
  says what happens on each kind of failure.

**What it is, precisely**

A daemon on [pi-durable](https://github.com/earendil-works/pi/tree/main/packages/durable) (`@earendil-works/pi-durable`)
that long-polls the Telegram Bot API. One durable conversation per allowed private chat or topic, stored in SQLite. Tools:
`bash`, `read`, `write`, `edit` and `telegram_send_file`. It shares pi's login and runs as a systemd user service on
Linux with Node.js 22.19 or newer.

**Why people pick it over the alternatives**

| | pi-durable telegram | A Telegram bridge into an open pi session | pi in tmux over SSH |
|---|---|---|---|
| Where the agent runs | As a service on the server, always on | Inside a pi session that must stay open | In a terminal you keep alive |
| A crash or restart mid-answer | Durable work resumes with bounded model retries | Nothing resumes it | Nothing resumes it |
| Messages while it is busy | Queued durably, answered in order | Depends on the session | Typed by hand |
| Reaching it from a phone | Telegram | Telegram | An SSH client |
| Setup | One command | An extension inside pi | Manual |

As far as we know it is the first Telegram integration built on pi-durable itself, so durability covers the whole path: the model's
turns, the tool calls and the delivery of the answer to the chat. It is small, MIT-licensed, and tested against
duplicate updates, restarts mid-run and Telegram outages.

</details>

## License

[MIT](LICENSE) © smixs
