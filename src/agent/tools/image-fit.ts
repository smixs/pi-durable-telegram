import type { ImageContent } from "@earendil-works/pi-ai";
import { fitImage } from "@earendil-works/pi-durable/images/fit";
import type { ImageLimits, ImageProcessor } from "@earendil-works/pi-durable/tools";

/** What fitting an image file gave: a copy the model takes, with notes saying what changed; or why there is none. */
export type FitResult =
	| { kind: "fitted"; image: ImageContent; notes: readonly string[] }
	| { kind: "omitted"; note: string };

const CACHE_SIZE = 16;

/**
 * Fits image files that are too large for the model (bytes or pixels) with pi-durable's `fitImage` and a processor
 * (Photon, in a worker thread), remembering the last few results by path, size, mtime and limits: the same picture is
 * attached to every request of a turn, and decoding it again each time would take a second or two.
 */
export class ImageFitter {
	readonly #processor: ImageProcessor;
	readonly #cache = new Map<string, Promise<FitResult>>();

	constructor(processor: ImageProcessor) {
		this.#processor = processor;
	}

	fit(
		file: { path: string; size: number; mtimeMs: number },
		bytes: Uint8Array,
		mime: string,
		limits: ImageLimits,
	): Promise<FitResult> {
		const key = `${file.path}\0${file.size}\0${file.mtimeMs}\0${limits.maxWidth}x${limits.maxHeight}:${limits.maxBytes}`;
		const cached = this.#cache.get(key);
		if (cached !== undefined) {
			this.#cache.delete(key);
			this.#cache.set(key, cached);
			return cached;
		}
		const work = fitImage(bytes, mime, limits, this.#processor).catch(
			(): FitResult => ({ kind: "omitted", note: "the image could not be prepared" }),
		);
		this.#cache.set(key, work);
		while (this.#cache.size > CACHE_SIZE) this.#cache.delete(this.#cache.keys().next().value as string);
		return work;
	}
}
