# Plugins

The core carries messages, files, buttons and answers. Everything else comes as a plugin. Plugins are off until you
list them in `PI_PLUGINS` in the env file, then restart the service:

```sh
PI_PLUGINS=search,mcp,skills,helpers,reminders,model
```

An entry is one of:

- a built-in plugin: `search`, `mcp`, `skills`, `helpers`, `reminders`, `model`, `history` or `approval`;
- a path to a module file or a folder: absolute, `~/...`, or relative to `PI_WORKDIR` (`./plugins/mine.mjs`);
- the name of an npm package installed in `<PI_DATA_DIR>/plugins` (see [below](#install-a-plugin-from-npm)).

Plugins load in the listed order. `/status` shows which loaded and which failed.

## Web search: `search`

Gives the agent a `web_search` tool: a query and an optional number of results (1 to 10, default 5). Each result has
a title, a link, a date when the provider gives one, and a short snippet. To read a page the agent uses `bash` with
`curl`.

Set the key of one provider:

| Provider | Key |
|---|---|
| Tavily | `TAVILY_API_KEY` |
| Exa | `EXA_API_KEY` |
| Brave Search API | `BRAVE_API_KEY` |
| Parallel | `PARALLEL_API_KEY` |

With several keys, the first in this order is used; `PI_SEARCH_PROVIDER=exa` picks one explicitly. Without a key the
plugin does not load and tells you why.

Search results are text from strangers. They reach the model inside a `<search_results>` block marked as untrusted
data, and long text is cut. A failed search (wrong key, rate limit, timeout after 20 seconds) comes back to the model
as an error it can read; the answer goes on.

## MCP servers: `mcp`

Connects the [MCP](https://modelcontextprotocol.io) servers listed in `<PI_WORKDIR>/.mcp.json` (another file:
`PI_MCP_CONFIG`). The format is the one Claude Code and other clients use:

```json
{
  "mcpServers": {
    "files": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/home/me/work"],
      "env": { "LOG_LEVEL": "info" }
    },
    "github": {
      "url": "https://api.githubcopilot.com/mcp/",
      "headers": { "Authorization": "Bearer ${GITHUB_TOKEN}" }
    }
  }
}
```

- A server with `command` runs on the server as a child process (`args`, `env` and `cwd` are optional; `cwd` is
  relative to `PI_WORKDIR`). A server with `url` is reached over HTTP. Servers that need an OAuth sign-in are not
  supported yet.
- `${NAME}` is replaced with the variable from the env file, so tokens stay in the env file. Like `bash`, a server
  process gets no secrets from the service environment, only the ones its config names.
- Each tool becomes `mcp__<server>__<tool>`, for example `mcp__github__create_issue`.
- A server that does not start, or does not answer within 30 seconds (`PI_MCP_TIMEOUT`), is reported in one chat
  line while the others work. Tools are read once at start: a change in a server or in the file needs a service
  restart, and so does a server that stopped while running.
- A tool call cut off by a restart is never repeated by itself: it may already have done something, so the model is
  told it was interrupted and checks first.

## Skills: `skills`

A skill is a folder with a `SKILL.md` that starts with a short header:

```markdown
---
name: deploy
description: How to ship this project to production
---
Steps...
```

The plugin looks in `<PI_WORKDIR>/skills/*/SKILL.md`, in pi's own `~/.pi/agent/skills` (or
`$PI_CODING_AGENT_DIR/skills`) and in the folders in `PI_SKILLS_DIRS` (comma-separated). The system prompt gets one
list of names, descriptions and paths; when a task matches, the agent reads that `SKILL.md` with its `read` tool. When
two skills share a name, the first folder wins. The list is rebuilt only when a `SKILL.md` appears, changes or goes
away.

In a helper conversation, a fully read `SKILL.md` leaves the list for the rest of that conversation: the prompt then
names it under "Already read in this conversation" instead of hinting it again, so a compaction never starts a re-read
loop. A skill read in portions stays in the list until the portions cover the whole file. The reads are kept in
conversation state, not in the transcript, so they survive every compaction. The path is matched with the `read`
tool's own spelling: one leading `@` and Unicode spaces are normalized first. When the first selected line is cut by
the byte limit, that partial line is not a read portion. Reads in pi's own conversations do not change the list: the
filter is a helper concern only.

## Helpers: `helpers`

The `helper` tool starts a self-contained task in the background and returns its ID immediately. Each outcome wakes
the calling conversation with a new input, such as `[helper h42 done] <answer>`. Failures use `error` and cancellations
use `interrupted`. A helper has the same tools as the main agent (bash, files, `telegram_send_file`, search,
MCP, reminders), except `helper` itself, so helpers cannot start helpers. A helper does not see the chat: the task
text is all it knows. Several helper calls in one answer run at the same time.

| Setting | Default | What it does |
|---|---|---|
| `PI_HELPER_MODEL` | the main model | `provider/model` for helpers, with the ids you would put in `PI_PROVIDER` and `PI_MODEL`. Another provider needs its own `login`. |
| `PI_HELPER_THINKING` | the main level; `off` with `PI_HELPER_MODEL` | thinking level of helpers |
| `PI_HELPERS_MAX` | 4 | helper calls running at once per chat or topic; a call over the limit comes back to the model as an error asking it to wait for the running ones |
| `PI_HELPER_COMPACTION_LIMIT` | 3 | compactions in a row without a productive write after which a helper is stopped as stuck in a compaction loop (`0` disables the guard) |
| `PI_HELPER_COMPACTION_DENSITY_MIN` | 10 | compactions needed before the density check may stop a helper (`0` disables this independent check) |
| `PI_HELPER_COMPACTION_DENSITY_RESPONSES` | 30 | latest helper answers in the density window |
| `PI_HELPER_COMPACTION_DENSITY_PERCENT` | 30 | compaction share over which the density window stops a helper |

- A bad `PI_HELPER_MODEL` or `PI_HELPER_THINKING` is reported as a plugin problem; helpers then use the main model.
- Helpers keep working after `/stop` or a draft stop button ends the current turn.
- After a restart a running helper goes on in the same helper conversation, and its task is not sent to it again.
  While its helper works, the helper task sleeps on pi-durable's `SubmissionSettled` signal: it holds no worker and
  needs no waiter after a restart.
- Helper spend is in the "All chats" line of `/status`, not in "This chat".
- Compaction-loop guard (`skills` plugin): a helper is stopped when it compacts `PI_HELPER_COMPACTION_LIMIT` times in
  a row without a productive write, or when at least `PI_HELPER_COMPACTION_DENSITY_MIN` compactions make more than
  `PI_HELPER_COMPACTION_DENSITY_PERCENT` percent of the latest `PI_HELPER_COMPACTION_DENSITY_RESPONSES` helper answers.
  Only a successful `write`/`edit`, a successful `git commit`, or a bash call observed to change any git working tree it entered
  resets the consecutive run; read-only `bash`, `read` and `history_*` calls do not. Quoted text and filenames that merely
  contain the words `git commit` are not treated as a commit. Pi gets
  `[helper hN interrupted] The helper was stopped: …` with the count or the density numbers. The guard watches only
  helper conversations; pi's own chats are never touched.

## Reminders: `reminders`

Gives the agent a `remind` tool with three operations: `add` (a text plus `at`, a date and time, or `in`, minutes from
now; optional `every`: `daily`, `weekdays`, `weekly` or a number of minutes, at least 5), `list` (pending reminders
with ids and next times) and `cancel` (by id). When a reminder comes due, the agent gets its text as a message marked
`[reminder …]`, does what it says and answers in the chat like any other answer.

| Setting | Default | What it does |
|---|---|---|
| `PI_TIMEZONE` | the server's zone | IANA zone such as `Europe/Berlin` for times without an offset and for the date in the prompt |

- A repeating reminder keeps its local time across daylight saving changes. A time skipped by the clock change is
  refused for `add`; a repeat that falls into it moves past it that day. A daily, weekday or weekly reminder fires at
  most once per local date, also on the day the clock goes back.
- At most 100 pending reminders per chat or topic, at most 366 days ahead. `cancel` ends the reminder at once.
- Reminders are stored durably. After a restart they wait again; one missed while the service was down fires once
  after start, marked late; a repeating one fires once and then goes on from its next time, it does not catch up every
  missed time. Each due time wakes the agent at most once, even across restarts.
- `/new` keeps reminders. A helper's reminders, files and reports go to its originating chat or topic.
- With `reminders` removed from `PI_PLUGINS`, a pending reminder is dropped at its due time without waking the agent
  (the log says `reminder … dropped`). The service always starts. The same happens to a reminder of a user taken off
  `TELEGRAM_ALLOWED_USER_IDS`: it never wakes the agent or reaches that chat again.
- There is no separate task list: ask the agent to keep lists in files in the working directory.

## Model switch: `model`

Adds `/model`, a command of the current chat or topic rather than a service-wide setting. Without arguments it shows
the current model and the choices in `PI_MODEL_CHOICES`; in rich mode each choice is one button, in plain mode it lists
the exact `/model …` commands to type.

```sh
PI_MODEL_CHOICES=Fast=anthropic/<model>@high,anthropic/<other-model>
```

An item is `[Label=]provider/model[@thinking]`; a model id may contain `/`, `:` and `.`. Without `@thinking` the
service's configured thinking level is used. An unlabelled item is named as written. Duplicate model entries are kept
once; malformed items, repeated labels, the reserved label `Default` and labels shaped like button data
(`0:deadbeef`, `default:deadbeef`) are reported in `/status` by position, and the rest still load. With no usable item
the plugin does not load and says why. No model is hard-coded: any provider/model pi-ai can catalog may be listed, and
another provider needs its own credentials.

- Choosing a button (or typing `/model <label>`, `/model provider/model` or `/model default`) revalidates the model at
  that moment: the catalog must know it, its thinking level must be supported, and `login` for its provider must be
  present. `provider/model` without `@thinking` picks the listed entry at the configured level, else the only listed
  entry of that model; with several, send a label or add `@thinking`. A successful choice is stored durably for that
  chat or topic, applies from the next model request, and survives restart and `/new`. `Default` removes the choice and
  returns to `PI_PROVIDER`/`PI_MODEL`/`PI_THINKING`. While that model is unavailable, the chat takes the model the
  service started on (the first available fallback) and the answer says so; `PI_FALLBACK_MODELS` then moves it back once
  the configured model works.
- Callback data carries an index and a short hash of the configured list, so an old button cannot select a different
  model after the list changes. A button drawn by the agent itself never runs `/model`; it is passed to the model like
  any other button.
- At startup a stored choice that is no longer listed, catalogued, supported or authenticated is ignored and the chat
  returns to the configured model. Turning the plugin off ignores stored choices too.
- With `PI_FALLBACK_MODELS`, the chat's choice is tried before the configured primary and fallback chain; without
  it a chosen model never falls back to another one. Machine lanes and the staff
  lane keep their models; `/model` does not switch them. A helper started in a chat runs on that chat's model unless
  `PI_HELPER_MODEL` is set.
- A command and its answer stay in the same topic. Redelivered commands and callback queries run once.

## Approval by button: `approval`

Gives the agent an `ask_approval` tool for a risky step (deleting data, spending money, writing to people,
deploying): it sends the question with two buttons, `Approve` and `Deny` by default (the agent may name them), and
waits. The wait is a durable park: no worker is held, and it survives restarts. The tool answers the agent with
`approved`, `denied`, `expired` or the owner's typed reply; the question then shows how it ended and loses its
buttons.

| Setting | Default | What it does |
|---|---|---|
| `PI_APPROVAL_TIMEOUT_MINUTES` | 60 | minutes without an answer before the tool reports `expired` |

- A message typed while the question waits answers it with its text (`no tap: the owner wrote instead: «…»`), and the
  message itself also reaches the agent right after, so nothing is lost. Commands such as `/status` do not answer it.
- `/stop` while the question waits cancels it; the question is marked stopped.
- With `TELEGRAM_RICH=never` there are no buttons: the question asks for a typed reply, which answers it as above.
- A button only works in the chat and topic its question was sent to. Turning the plugin off leaves a waiting question to expire.

## Write your own

A plugin is an ES module whose default export is a function. It receives a small context and returns a pi-durable
extension: tools, prompt sections, hooks. A plugin needs no imports:

```js
// ~/my-plugin.mjs, then PI_PLUGINS=~/my-plugin.mjs
export default (ctx) => ({
  name: "weather",
  tools: [{
    name: "weather_now",
    description: "Current weather in a city",
    parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
    execute: async ({ city }) => {
      const res = await fetch(`https://wttr.in/${encodeURIComponent(city)}?format=3`);
      if (!res.ok) throw new Error(`wttr.in answered ${res.status}`);
      return { output: [{ type: "text", text: await res.text() }] };
    },
  }],
  sections: [{ key: "weather", render: () => "Use weather_now for weather questions." }],
});
```

The context:

| Field | What it is |
|---|---|
| `env` | the environment from the env file, secrets included |
| `workdir`, `dataDir` | `PI_WORKDIR` and `PI_DATA_DIR` |
| `log` | the service log: `ctx.log.info("event", { key: "value" })` |
| `models` | pi-ai's model catalog: register another provider here |
| `configuredModel` | the service's configured model and thinking level |
| `now()` | the service clock, in milliseconds |
| `cancelReminder(conversationId, id, context)` | end the core task of a reminder, including a durable sleep; used by the built-in reminders plugin |
| `problem(text)` | report a part that failed while the rest works (one chat line, listed in `/status`) |
| `onHarness(fn)` | run `fn` once with the opened Harness, before the channel starts driving it; for built-in and closely coupled plugins |
| `onClose(fn)` | run `fn` at shutdown, for example to stop a child process |
| `channel(hooks)` | register channel hooks: your own rules for answers in Telegram, see [channel hooks](hooks.md) |
| `telegram` | the channel's Telegram port and rich mode, used by the built-in approval plugin |

Rules:

- `parameters` is a JSON Schema object. A thrown error becomes an error result the model reads.
- Tool and extension names must not repeat the core ones (`read`, `write`, `edit`, `bash`, `telegram_send_file`) or
  another plugin's; such a plugin is not loaded. The same goes for section keys (core: `preamble`, `agents_md`).
  A section key is lowercase letters, digits, `-` and `_`, starting with a letter. To change a core tool or section on
  purpose, use pi-durable's `wraps`.
- A tool is not rerun after a restart unless it says `replay: "safe"`; set that only for tools that are safe to repeat.
- Plugins cannot define pi-durable tasks: an unfinished task of a removed plugin would block startup. The tasks of the
  built-in plugins are part of the core and always registered.
- A changed plugin needs a service restart. The plugin factory has 60 seconds to finish.

For types, `import type { Plugin } from "pi-durable-telegram"`.

## Install a plugin from npm

npm plugins live in `<PI_DATA_DIR>/plugins`. With the default data directory:

```sh
npm install --prefix ~/.local/state/pi-durable-telegram/plugins <package>
```

Then add the package name to `PI_PLUGINS` and restart the service. The package's `exports` (or `main`) must point to
the module with the default export. A plugin package should keep `pi-durable-telegram` and pi-durable out of its own
dependencies.

## When a plugin breaks

- A plugin that cannot be found, fails to import, throws while starting, returns an invalid extension, or reuses a
  taken name is skipped. The
  service still starts. The log has `plugin_problem` with the reason, each allowed user gets one short chat line after
  start, and `/status` lists it under problems.
- If you remove a plugin, or it breaks, while one of its tool calls is unfinished, the model gets that call back as an
  error ("was interrupted") after the restart and the answer continues. A background helper whose plugin was disabled
  reports an interruption to the calling conversation. Startup is never blocked by unfinished plugin work.

---

Back to the [README](../README.md).
