/**
 * Where and for whom the history is shown: the time zone of dates (`PI_TIMEZONE`, IANA, default UTC) and the name
 * the owner's own messages carry (`PI_HISTORY_OWNER`, default "owner"). Set once by the plugin and the CLI.
 */
let zone = "UTC";
let owner = "owner";

export function configureHistory(options: { readonly timeZone?: string; readonly owner?: string }): void {
	const tz = options.timeZone?.trim();
	if (tz) {
		new Intl.DateTimeFormat("en-US", { timeZone: tz }); // throws RangeError on an unknown zone
		zone = tz;
	}
	const name = options.owner?.trim();
	if (name) owner = name;
}

export function historyZone(): string {
	return zone;
}

export function ownerName(): string {
	return owner;
}

/** The label of the owner's own messages, such as `owner(human)`. */
export function ownerLabel(): string {
	return `${owner}(human)`;
}

/** Offset of the zone from UTC at `ts`, in milliseconds (positive east of Greenwich). */
export function zoneOffsetMs(ts: number, timeZone = zone): number {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone,
		hourCycle: "h23",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
	}).formatToParts(new Date(ts));
	const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
	const local = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
	return local - Math.floor(ts / 1000) * 1000;
}

/** Milliseconds of the start of a `YYYY-MM-DD` day in the zone; `end` gives the next day's start. */
export function localDay(day: string, end = false): number {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day.trim());
	if (m === null) throw new Error(`date must be YYYY-MM-DD: ${day}`);
	const midnight = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + (end ? 1 : 0));
	const guess = midnight - zoneOffsetMs(midnight);
	return midnight - zoneOffsetMs(guess);
}

/** `YYYY-MM-DD HH:MM` in the zone. */
export function formatLocal(ts: number): string {
	return new Date(ts + zoneOffsetMs(ts)).toISOString().slice(0, 16).replace("T", " ");
}
