# Channel hooks: your own rules for answers

A plugin can register channel hooks with `ctx.channel(hooks)`. They hold the owner's rules for how answers reach
Telegram, kept in your own file outside this package, so an upgrade never erases them. Every hook is optional. A hook
that throws is logged (`hook_failed`) and skipped for that call: the answer goes out as it would without hooks.

```js
// ~/my-agent/plugins/rules.mjs, listed in PI_PLUGINS
export default (ctx) => {
	ctx.channel({
		choicesGuide: "When I have to choose, end with one question and buttons ...",
		prepareAnswer: (text) => text.replaceAll("\n\n", "\n\n⠀\n\n"),
		keepQuiet: (turn) => turn.text.startsWith("🔇") && turn.inputs.every((input) => input.startsWith("[watch")),
		checkAnswer: (turn) => (turn.text.length > 2000 ? "shorten the answer to five lines, rewrite" : undefined),
		voiceFallback: async (voice) => undefined,
		previewText: false,
	});
	return { name: "rules" };
};
```

| Hook | When it runs | What it does |
|---|---|---|
| `choicesGuide` | every request, rich mode | replaces the system prompt's default guidance on questions and buttons; the last one registered wins |
| `prepareAnswer(text)` | before a rich answer is split into messages | returns the new Markdown; a line `===PART===` starts a new message |
| `keepQuiet(turn)` | once per final answer, before anything is sent, only without a live preview | `true` keeps the answer unsent |
| `checkAnswer(turn)` | once per final answer, before anything is sent | returns a request to rewrite, or `undefined`; the request goes to the agent as a follow-up and its new answer is sent instead (checked once more, never rewritten twice) |
| `voiceFallback(voice)` | a voice message could not be transcribed (two download attempts or a speech service failure) | returns `{ text, language? }` from another source, or `undefined` |
| `previewText: false` | while the agent works | the live preview shows progress and tool hints, never the partial answer text |
| `commands` | when a matching slash command or an allow-listed command button arrives | adds plugin commands to Telegram |
| `chatModel(conversationId, context)` | startup reconfiguration and fallback candidate selection | returns the model and thinking level chosen for that chat, or `undefined` |

`turn` is `{ text, conversationId, chatId, requestId, input, inputs, rewrite? }`: `input` is the text of the message
the delivery answers, `inputs` the texts of every user input since the previous final answer, newest first. When the
history cannot be read to that boundary, `keepQuiet` and `checkAnswer` are not asked and the answer goes out.
`requestId` is `tg:<chat>:<message>` for a message and `tg:<chat>:cq:<id>` for a button tap.

A rewrite request is stored as an entry of kind `tg.reply-format`, so a second delivery task of the same turn sees that
a rewrite was already asked and does not ask again.

## Plugin commands

`commands` is a list of `{ command, description, run(ctx) }`. A name is lowercase letters, digits and `_`, 1 to 32
characters. `start`, `help`, `status`, `new`, `stop`, `compact` and names already registered by another plugin are
reserved; a rejected command is logged as `plugin_command_rejected`. Accepted commands are included in Telegram's
command list and in `/help`.

A command goes through the same gate as built-in commands: only allowed users, not forwarded messages, and a
redelivered update or callback query runs once. It runs outside the update handler. An exception is logged as
`command_failed`; the service keeps running. `ctx` is:

- `conversation`, `chatId`, optional `threadId`, and `args` (the text after the command name);
- `configuredModel`, the service's configured model and thinking level;
- `startupModel`, the model taken at startup: the configured one, or the first available fallback;
- `reply(markdown)`, an answer in the same topic. Rich mode interprets buttons; with `TELEGRAM_RICH=never` the
  Markdown is sent as text, so a command that needs input should also print the commands to type. An answer over
  Telegram's limit is sent as several messages; command buttons work under each of them.

Callback data of the form `/<command> <args>` runs that command only when the tapped message was sent through
`reply` by a plugin command. A button under an agent answer with the same data remains ordinary user input for the
model. This positive allow-list is deliberate: the model cannot turn its own buttons into command execution.

## Per-chat model selection

`chatModel` may return `{ model: { provider, modelId }, thinkingLevel }` for a conversation. The first registered
hook that returns a value wins; a throwing hook is skipped and logged like the other hooks. The core uses it for
ordinary Telegram chats and topics in two places:

- startup reconfiguration keeps the returned model instead of resetting that conversation to the configured model
  (the working directory is still refreshed);
- with `PI_FALLBACK_MODELS`, the returned model is the first candidate for that conversation, followed by the
  configured primary and fallback chain.

Without a returned choice the model behavior is unchanged. Helpers, machine lanes and the staff lane are not ordinary
chat conversations and keep their configured models.
