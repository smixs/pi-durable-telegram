// Version-pinned adaptations for OAuth rotation, request accounting, Telegram input priority,
// compact summaries and model failover. No fork and no patch-tool runtime dependency.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const dist = dirname(require.resolve("@earendil-works/pi-durable"));
const manifest = JSON.parse(readFileSync(join(dirname(dist), "package.json"), "utf8"));
if (manifest.version !== "1.11.0") throw new Error(`Unsupported pi-durable ${manifest.version}`);
const sha = (value) => createHash("sha256").update(value).digest("hex");
const patches = JSON.parse(readFileSync(new URL("./pi-durable-runtime.json", import.meta.url), "utf8"));

// Validate every file before changing any of them. A completed patch can be applied again safely.
const writes = [];
for (const [file, { before, after, changes }] of Object.entries(patches)) {
	const path = join(dist, "harness", file);
	let text = readFileSync(path, "utf8");
	const hash = sha(text);
	if (hash === after) continue;
	if (hash !== before) throw new Error(`pi-durable: unexpected ${file}; refusing to patch`);
	for (const [from, to] of changes) {
		if (text.split(from).length !== 2) throw new Error(`pi-durable: ambiguous patch in ${file}`);
		text = text.replace(from, () => to);
	}
	if (sha(text) !== after) throw new Error(`pi-durable: patched ${file} checksum mismatch`);
	writes.push({ path, text, file });
}
for (const { path, text, file } of writes) {
	writeFileSync(path, text);
	console.log(`Patched pi-durable ${manifest.version}: ${file}`);
}
