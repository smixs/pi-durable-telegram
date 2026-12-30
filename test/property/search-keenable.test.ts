import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { pickProvider } from "../../src/plugins/search.ts";
import { check } from "../helpers/property.ts";

const { provider } = pickProvider({ PI_SEARCH_PROVIDER: "keenable", KEENABLE_API_KEY: "k" });

test("T-search-keenable-property: arbitrary JSON entries parse into string fields or raise the format error", (t) => {
	check(t, fc.jsonValue(), (value) => {
		const entries = provider.parse({ results: [value] });
		const isObject = value !== null && typeof value === "object" && !Array.isArray(value);
		assert.equal(entries.length, isObject ? 1 : 0);
		for (const entry of entries) {
			for (const field of [entry.title, entry.url, entry.snippet, entry.published]) {
				assert.equal(typeof field, "string");
			}
		}
		const wrapped = { results: value };
		if (!Array.isArray(value)) {
			assert.throws(() => provider.parse(wrapped), /keenable: unexpected response format/);
		}
		return true;
	});
});
