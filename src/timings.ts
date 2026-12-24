/**
 * Persistent per-message streaming timings (firstToken / streamed, epoch ms).
 *
 * The OpenCode web client only renders tokens-per-second when every assistant
 * message of a turn carries `time.streamed`, but Pi session files never record
 * streaming timestamps. The service records them here as steps finish and
 * `store.ts` backfills them into history responses, so tok/s survives reloads,
 * SSE reconnects, and service restarts.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SERVICE_LOG_PATH } from "./config.ts";

const TIMINGS_PATH = join(dirname(SERVICE_LOG_PATH), "message-timings.json");
const MAX_ENTRIES = 20000;

export interface MessageTiming {
	firstToken?: number;
	streamed?: number;
}

let cache: Map<string, MessageTiming> | undefined;

function load(): Map<string, MessageTiming> {
	if (cache) return cache;
	try {
		const raw = JSON.parse(readFileSync(TIMINGS_PATH, "utf8")) as Record<string, MessageTiming>;
		cache = new Map(Object.entries(raw));
	} catch {
		cache = new Map();
	}
	return cache;
}

function flush(): void {
	if (!cache) return;
	try {
		if (cache.size > MAX_ENTRIES) {
			// Map keeps insertion order; drop the oldest entries first.
			let drop = cache.size - MAX_ENTRIES;
			for (const key of cache.keys()) {
				if (drop-- <= 0) break;
				cache.delete(key);
			}
		}
		mkdirSync(dirname(TIMINGS_PATH), { recursive: true });
		writeFileSync(TIMINGS_PATH, JSON.stringify(Object.fromEntries(cache)));
	} catch {
		// Timing persistence is best-effort; losing it only costs the tok/s stat.
	}
}

/** Records the first streamed token of a step. Returns true only the first time, so callers can emit the event once. */
export function recordFirstToken(messageID: string, at = Date.now()): boolean {
	const timings = load();
	const entry = timings.get(messageID) ?? {};
	if (entry.firstToken !== undefined) return false;
	entry.firstToken = at;
	timings.set(messageID, entry);
	flush();
	return true;
}

/** Records when a step finished streaming. */
export function recordStreamed(messageID: string, at = Date.now()): void {
	const timings = load();
	const entry = timings.get(messageID) ?? {};
	if (entry.streamed !== undefined) return;
	entry.streamed = at;
	timings.set(messageID, entry);
	flush();
}

export function timingFor(messageID: string): MessageTiming | undefined {
	return load().get(messageID);
}
