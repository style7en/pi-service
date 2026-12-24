import { createHash, randomBytes } from "node:crypto";

function sha1(value: string): string {
	return createHash("sha1").update(value).digest("hex");
}

/** OpenCode session ids are matched by `/^ses/`, so Pi uuids are wrapped rather than replaced. */
export function sessionID(piSessionId: string): string {
	const hex = piSessionId.replace(/-/g, "").toLowerCase();
	return /^ses/.test(piSessionId) ? piSessionId : `ses_${hex}`;
}

/** Recover Pi's uuid form from an id produced by {@link sessionID}. */
export function piSessionID(id: string): string | undefined {
	const hex = id.slice(4);
	if (!/^[0-9a-f]{32}$/.test(hex)) return undefined;
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Stable per-message id: the same message keeps its id across reloads and live streaming. */
export function messageID(scope: string, key: string | number): string {
	return `msg_${sha1(`${scope}\u0000${key}`).slice(0, 22)}`;
}

/** OpenCode derives a project id from the canonical directory; a hash is enough for the UI. */
export function projectID(directory: string): string {
	return sha1(directory);
}

let counter = 0;
/** Monotonic, sortable id used for SSE events. */
export function eventID(): string {
	counter = (counter + 1) % 0xffff;
	const stamp = Date.now().toString(36).padStart(9, "0");
	return `evt_${stamp}${randomBytes(6).toString("base64url").slice(0, 8)}${counter.toString(36).padStart(3, "0")}`;
}

export function randomID(prefix: string, bytes = 12): string {
	return `${prefix}_${randomBytes(bytes).toString("base64url")}`;
}
