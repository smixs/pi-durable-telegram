import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { ChannelHookSet } from "../../src/channel/hooks.ts";
import { parseModelChoices } from "../../src/plugins/model.ts";
import { check } from "../helpers/property.ts";

test("parseModelChoices: labels, model id characters, thinking levels, duplicates and bad items", () => {
	const parsed = parseModelChoices(
		"Fast=one/fast.path:v2@low, one/plain, Copy=one/fast.path:v2@low, bad, =one/x@high, two/x y",
		"medium",
	);
	assert.deepEqual(parsed.choices, [
		{ label: "Fast", provider: "one", modelId: "fast.path:v2", thinkingLevel: "low" },
		{ label: "one/plain", provider: "one", modelId: "plain", thinkingLevel: "medium" },
	]);
	assert.equal(parsed.problems.length, 3);
	assert.match(parsed.problems[0] ?? "", /expected provider\/model/);
	assert.match(parsed.problems[1] ?? "", /label is empty/);
	assert.match(parsed.problems[2] ?? "", /whitespace/);
});

test("parseModelChoices property: arbitrary input never throws and produces deduplicated valid refs", (t) => {
	check(t, fc.string(), (value) => {
		const parsed = parseModelChoices(value, "off");
		const keys = parsed.choices.map((choice) => `${choice.provider}/${choice.modelId}@${choice.thinkingLevel}`);
		assert.equal(new Set(keys).size, keys.length);
		for (const choice of parsed.choices) {
			assert.match(choice.provider, /^[a-z0-9][a-z0-9-]*$/);
			assert.notEqual(choice.modelId, "");
			assert.ok(!/\s/.test(`${choice.provider}/${choice.modelId}`));
		}
		return true;
	});
});

test("parseModelChoices property: generated valid items round-trip", (t) => {
	const provider = fc.stringMatching(/^[a-z][a-z0-9-]{0,8}$/);
	const model = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9:/._-]{0,20}$/);
	const level = fc.constantFrom("off", "minimal", "low", "medium", "high", "xhigh", "max");
	check(
		t,
		fc.tuple(provider, model, level),
		([p, m, level]) => {
			const parsed = parseModelChoices(`Label=${p}/${m}@${level}`, "off");
			assert.deepEqual(parsed.problems, []);
			assert.deepEqual(parsed.choices, [{ label: "Label", provider: p, modelId: m, thinkingLevel: level }]);
			return true;
		},
		100,
	);
});

test("parseModelChoices: labels stay unique and problems never echo the item", () => {
	const parsed = parseModelChoices("one/a@low, one/a@high, A=one/b, A=one/c, Default=one/d, secret-token", "off");
	assert.deepEqual(
		parsed.choices.map((choice) => choice.label),
		["one/a@low", "one/a@high", "A"],
	);
	assert.equal(parsed.problems.length, 3);
	assert.doesNotMatch(parsed.problems.join(" "), /secret-token|one\//);
});

test("registering hooks keeps what a class instance inherits from its prototype", () => {
	class Quiet {
		keepQuiet(): boolean {
			return true;
		}
	}
	const set = new ChannelHookSet();
	set.register(new Quiet());
	assert.equal(set.asksQuiet, true);
});

test("parseModelChoices property: a label shaped like button data is refused", (t) => {
	const choice = fc.tuple(fc.nat(), fc.stringMatching(/^[a-f0-9]{8}$/)).map(([index, hash]) => `${index}:${hash}`);
	const fallback = fc
		.tuple(fc.constantFrom("default", "Default", "DEFAULT"), fc.stringMatching(/^[a-fA-F0-9]{8}$/))
		.map(([word, hash]) => `${word}:${hash}`);
	check(
		t,
		fc.oneof(choice, fallback),
		(label) => {
			const parsed = parseModelChoices(`${label}=one/a`, "off");
			assert.deepEqual(parsed.choices, []);
			assert.match(parsed.problems[0] ?? "", /button code/);
			return true;
		},
		100,
	);
});

test("parseModelChoices: labels that only resemble button data are kept", () => {
	const parsed = parseModelChoices("0:DEADBEEF=one/a, 0:deadbee=one/b, v1:deadbeef=one/c", "off");
	assert.equal(parsed.choices.length, 3);
});
