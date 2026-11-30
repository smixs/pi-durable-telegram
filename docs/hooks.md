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

`turn` is `{ text, conversationId, chatId, requestId, input, inputs, rewrite? }`: `input` is the text of the message
the delivery answers, `inputs` the texts of every user input since the previous final answer, newest first. When the
history cannot be read to that boundary, `keepQuiet` and `checkAnswer` are not asked and the answer goes out.
`requestId` is `tg:<chat>:<message>` for a message and `tg:<chat>:cq:<id>` for a button tap.

A rewrite request is stored as an entry of kind `tg.reply-format`, so a second delivery task of the same turn sees that
a rewrite was already asked and does not ask again.
