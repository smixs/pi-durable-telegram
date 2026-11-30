import assert from "node:assert/strict";
import { test } from "node:test";
import { formatLocal, localDay, zoneOffsetMs } from "../../src/plugins/history/locale.ts";

test("history locale: day starts and times follow the zone, daylight saving included", () => {
	assert.equal(zoneOffsetMs(Date.UTC(2026, 0, 15), "Etc/GMT-5"), 5 * 3_600_000);
	assert.equal(zoneOffsetMs(Date.UTC(2026, 6, 15), "Europe/Berlin"), 2 * 3_600_000);
	assert.equal(zoneOffsetMs(Date.UTC(2026, 0, 15), "Europe/Berlin"), 3_600_000);
	assert.equal(zoneOffsetMs(Date.UTC(2026, 0, 15), "America/New_York"), -5 * 3_600_000);
	assert.equal(localDay("2026-11-01"), Date.UTC(2026, 10, 1) - zoneOffsetMs(Date.UTC(2026, 10, 1)));
	assert.equal(formatLocal(localDay("2026-11-01")), "2026-11-01 00:00");
	assert.equal(localDay("2026-11-01", true) - localDay("2026-11-01"), 24 * 3_600_000);
	assert.throws(() => localDay("01.11.2026"), /YYYY-MM-DD/);
});
