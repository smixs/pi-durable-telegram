import assert from "node:assert/strict";
import { test } from "node:test";
import { migrateHelper } from "../../src/plugins/helper-task.ts";

test("helper task v1 → v2: a running version-1 helper (phase work) keeps waiting the old way as legacy", () => {
	assert.deepEqual(migrateHelper({ task: "x" }, { phase: "work" }, 1), {
		input: { task: "x" },
		checkpoint: { phase: "legacy" },
	});
});

test("helper task v1 → v2: an unknown checkpoint starts over at start", () => {
	assert.deepEqual(migrateHelper({ task: "y" }, { phase: "other" }, 1).checkpoint, { phase: "start" });
	assert.deepEqual(migrateHelper({ task: "y" }, null, 1).checkpoint, { phase: "start" });
});
