import { readFileSync, statSync } from "node:fs";
import { type SessionInfo as PiSessionInfo, type SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { messageID, projectID, sessionID } from "./ids.ts";
import { timingFor } from "./timings.ts";

/** OpenCode renders a session list from these fields; extra fields are dropped by the client. */
export interface OcTokens {
	input: number;
	output: number;
	reasoning: number;
	cache: { read: number; write: number };
}

export interface OcSession {
	id: string;
	projectID: string;
	agent: string;
	model: { id: string; providerID: string; variant: string };
	cost: number;
	tokens: OcTokens;
	time: { created: number; updated: number; busy?: number; idle?: number };
	title: string;
	location: { directory: string };
	outcome?: "succeeded" | "failed" | "interrupted";
	parentID?: string;
}

export interface OcFileAttachment {
	data: string;
	mime: string;
	source: { type: "inline" } | { type: "uri"; uri: string };
	name?: string;
	description?: string;
	mention?: { start: number; end: number; text: string };
}

/** OpenCode's `Session.StructuredError` shape (`VP` in its OpenAPI spec). */
export interface OcStructuredError {
	type: string;
	message: string;
	status?: number;
}

export interface OcMessage {
	id: string;
	type: "user" | "assistant" | "idle" | "shell";
	time: Record<string, number>;
	text?: string;
	files?: OcFileAttachment[];
	agent?: string;
	model?: { id: string; providerID: string; variant: string };
	content?: unknown[];
	finish?: string;
	rawFinish?: string;
	error?: OcStructuredError;
	cost?: number;
	tokens?: OcTokens;
	outcome?: string;
	// Shell message fields (OpenCode `Session.Message.Shell`).
	shellID?: string;
	command?: string;
	status?: "running" | "exited" | "timeout" | "killed";
	exit?: number;
	shell?: string;
	output?: { output: string; cursor: number; size: number; truncated: boolean };
}

export interface SessionRecord {
	path: string;
	id: string;
	cwd: string;
	name?: string;
	created: number;
	modified: number;
	entries: SessionEntry[];
	/** Rendered (user/assistant) message count, used to keep live message ids aligned with stored ones. */
	rendered: number;
	tokens: OcTokens;
	cost: number;
	model: { id: string; providerID: string; variant: string };
	title: string;
	outcome: "succeeded" | "failed" | "interrupted";
	lastError?: OcStructuredError;
	lastAssistantText?: string;
}

export const emptyTokens = (): OcTokens => ({ input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } });

function addTokens(
	total: OcTokens,
	usage?: {
		input?: number;
		output?: number;
		reasoning?: number;
		cacheRead?: number;
		cacheWrite?: number;
		cost?: { total?: number };
	},
) {
	if (!usage) return;
	total.input += usage.input ?? 0;
	total.output += usage.output ?? 0;
	total.reasoning += usage.reasoning ?? 0;
	total.cache.read += usage.cacheRead ?? 0;
	total.cache.write += usage.cacheWrite ?? 0;
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => {
			const item = part as { type?: string; text?: string };
			return item?.type === "text" && typeof item.text === "string" ? item.text : "";
		})
		.filter(Boolean)
		.join("\n");
}

/** Maps Pi's `stopReason` onto OpenCode's `finish` enum (stop|length|tool-calls|content-filter|error|unknown). */
export function finishForStopReason(stopReason?: string): string {
	switch (stopReason) {
		case "toolUse":
			return "tool-calls";
		case "length":
			return "length";
		case "error":
			return "error";
		case "aborted":
			// OpenCode's finish enum has no "aborted"; rawFinish preserves it and idle outcome is "interrupted".
			return "unknown";
		case "content-filter":
			return "content-filter";
		default:
			return "stop";
	}
}

/** Builds an OpenCode `Session.StructuredError` from Pi's `errorMessage` text (often `"404: {...}"`). */
export function ocErrorFromMessage(errorMessage?: string): OcStructuredError {
	const message = errorMessage?.trim() || "Model request failed";
	const match = /^(\d{3})\b/.exec(message);
	const code = match ? Number(match[1]) : undefined;
	return {
		type: "provider_error",
		message,
		...(code !== undefined && code >= 100 && code <= 599 ? { status: code } : {}),
	};
}

export function readSession(path: string, fallbackCwd = ""): SessionRecord | undefined {
	let entries: SessionEntry[];
	let header: { id?: string; cwd?: string; timestamp?: string } | undefined;
	let storedName: string | undefined;
	let mtime = Date.now();
	try {
		const manager = SessionManager.open(path);
		entries = manager.getBranch();
		header = (manager.getHeader() as { id?: string; cwd?: string; timestamp?: string } | undefined) ?? undefined;
		storedName = manager.getSessionName();
		if (!header?.id) header = (entries[0] as never as { id?: string; cwd?: string; timestamp?: string }) ?? undefined;
		mtime = statSync(path).mtimeMs;
	} catch {
		return undefined;
	}
	return buildSessionRecord(path, entries, header, storedName, fallbackCwd, mtime);
}

/** Shared by disk-backed sessions and unflushed in-memory live sessions. */
export function buildSessionRecord(
	path: string,
	entries: SessionEntry[],
	header: { id?: string; cwd?: string; timestamp?: string } | undefined,
	storedName: string | undefined,
	fallbackCwd: string,
	modified: number,
): SessionRecord {
	const now = Date.now();
	const tokens = emptyTokens();
	let cost = 0;
	let model = { id: "unknown", providerID: "unknown", variant: "default" };
	let name: string | undefined = storedName;
	let firstUser = "";
	let lastAssistantText: string | undefined;
	let lastAssistantStopReason: string | undefined;
	let lastAssistantError: string | undefined;
	let rendered = 0;

	for (const entry of entries) {
		if (entry.type === "session_info") name = entry.name ?? name;
		if (entry.type === "model_change") model = { id: entry.modelId, providerID: entry.provider, variant: "default" };
		if (entry.type === "usage") {
			addTokens(tokens, entry.usage as never);
			cost += (entry.usage as { cost?: { total?: number } }).cost?.total ?? 0;
		}
		if (entry.type === "compaction" && entry.usage) {
			addTokens(tokens, entry.usage as never);
			cost += (entry.usage as unknown as { cost?: { total?: number } }).cost?.total ?? 0;
		}
		if (entry.type !== "message") continue;
		const message = entry.message as {
			role: string;
			content?: unknown;
			timestamp?: number | string;
			usage?: unknown;
			stopReason?: string;
			errorMessage?: string;
		};
		if (message.role === "user") {
			rendered++;
			if (!firstUser) firstUser = textOf(message.content);
		} else if (message.role === "assistant") {
			rendered++;
			addTokens(tokens, message.usage as never);
			cost += (message.usage as { cost?: { total?: number } })?.cost?.total ?? 0;
			const provider = (message as { provider?: string }).provider;
			const modelId = (message as { model?: string }).model;
			if (provider && modelId) model = { id: modelId, providerID: provider, variant: "default" };
			const text = textOf(message.content);
			if (text) lastAssistantText = text;
			lastAssistantStopReason = message.stopReason;
			lastAssistantError = message.errorMessage;
		}
	}

	const outcome: SessionRecord["outcome"] =
		lastAssistantStopReason === "error"
			? "failed"
			: lastAssistantStopReason === "aborted"
				? "interrupted"
				: "succeeded";
	const created = header?.timestamp ? Date.parse(header.timestamp) : modified || now;
	return {
		path,
		id: header?.id ?? "",
		cwd: (header?.cwd as string) || fallbackCwd || "",
		name,
		created: Number.isFinite(created) ? created : now,
		modified,
		entries,
		rendered,
		tokens,
		cost,
		model,
		title: name?.trim() || firstUser.trim().split("\n")[0].slice(0, 80) || "New session",
		outcome,
		...(lastAssistantStopReason === "error" ? { lastError: ocErrorFromMessage(lastAssistantError) } : {}),
		lastAssistantText,
	};
}

/** Maps Pi entry ids to rendered OpenCode message ids (used for `fork` `before` boundaries). */
export function ocIdsByPiEntry(
	entries: SessionEntry[],
	scope: string,
	promptIdFor?: (ordinal: number) => string | undefined,
): Map<string, string> {
	const out = new Map<string, string>();
	let ordinal = 0;
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const role = (entry.message as { role?: string })?.role;
		if (role !== "user" && role !== "assistant") continue;
		ordinal++;
		const id = (role === "user" ? promptIdFor?.(ordinal) : undefined) ?? messageID(scope, `m:${ordinal}`);
		out.set(entry.id, id);
	}
	return out;
}

export function toOcSession(
	record: SessionRecord,
	options?: { id?: string; busy?: boolean; parentID?: string },
): OcSession {
	return {
		id: options?.id ?? sessionID(record.id),
		projectID: projectID(record.cwd),
		agent: "build",
		model: record.model,
		cost: record.cost,
		tokens: record.tokens,
		time: {
			created: record.created,
			updated: record.modified,
			...(options?.busy ? { busy: Date.now() } : {}),
		},
		title: record.title,
		location: { directory: record.cwd },
		outcome: record.outcome,
		...(options?.parentID ? { parentID: options.parentID } : {}),
	};
}

interface ToolContent {
	type: "tool";
	id: string;
	name: string;
	executed: boolean;
	state: { status: string; input?: unknown; content?: unknown[]; metadata?: Record<string, unknown>; error?: unknown };
	time: { created: number; ran?: number; completed?: number };
}

/** Converts stored Pi entries into the newest-first message list the web UI expects. */
export function toOcMessages(record: SessionRecord, promptIdFor?: (ordinal: number) => string | undefined): OcMessage[] {
	const scope = record.path;
	const out: OcMessage[] = [];
	let ordinal = 0;
	let tools = new Map<string, ToolContent>();

	for (const entry of record.entries) {
		if (entry.type === "model_change") continue;
		if (entry.type === "compaction") {
			out.push({
				id: messageID(scope, `compact:${entry.id}`),
				type: "assistant",
				agent: "build",
				model: record.model,
				time: { created: Date.parse(entry.timestamp), completed: Date.parse(entry.timestamp) },
				content: [{ type: "text", text: `Context compacted (${entry.tokensBefore} tokens before).` }],
				finish: "stop",
				rawFinish: "stop",
				cost: 0,
				tokens: emptyTokens(),
			});
			continue;
		}
		if (entry.type !== "message") continue;
		const message = entry.message as {
			role: string;
			content?: unknown;
			timestamp?: number | string;
			usage?: {
				input?: number;
				output?: number;
				reasoning?: number;
				cacheRead?: number;
				cacheWrite?: number;
				cost?: { total?: number };
			};
			provider?: string;
			model?: string;
			stopReason?: string;
			errorMessage?: string;
			thinkingLevel?: string;
		};
		const created =
			typeof message.timestamp === "number"
				? message.timestamp
				: Date.parse(String(message.timestamp ?? entry.timestamp));
		const stamp = Number.isFinite(created) ? created : Date.parse(entry.timestamp);

		if (message.role === "user") {
			ordinal++;
			tools = new Map();
			const text = textOf(message.content);
			const files: OcFileAttachment[] = [];
			const parts = Array.isArray(message.content) ? (message.content as Array<Record<string, unknown>>) : [];
			const mentions = [...text.matchAll(/@([^\s@]+\.(?:png|jpe?g|gif|webp|bmp|svg|avif|ico))/gi)];
			for (const part of parts) {
				if (part.type !== "image") continue;
				const data = typeof part.data === "string" ? part.data : "";
				const mime = typeof part.mimeType === "string" ? part.mimeType : "image/png";
				if (!data) continue;
				const match = mentions[files.length];
				const ext = mime.split("/")[1]?.replace("jpeg", "jpg") || "png";
				const name = match?.[1] ?? `image-${files.length + 1}.${ext}`;
				files.push({
					data,
					mime,
					source: { type: "inline" },
					name,
					...(match ? { mention: { start: match.index ?? 0, end: (match.index ?? 0) + match[0].length, text: match[0] } } : {}),
				});
			}
			out.push({
				id: promptIdFor?.(ordinal) ?? messageID(scope, `m:${ordinal}`),
				type: "user",
				time: { created: stamp },
				text,
				...(files.length ? { files } : {}),
			});
			continue;
		}

		if (message.role === "toolResult") {
			const callId = (message as { toolCallId?: string }).toolCallId ?? "";
			const tool = tools.get(callId);
			if (tool) {
				const failed = Boolean((message as { isError?: boolean }).isError);
				const text = textOf((message as { content?: unknown }).content);
				tool.state.status = failed ? "error" : "completed";
				if (failed) tool.state.error = { type: "tool_error", message: text || `${tool.name} failed` };
				else tool.state.content = [{ type: "text", text }];
				tool.time.completed = stamp;
			}
			continue;
		}

		if (message.role === "bashExecution") {
			const bash = message as unknown as { command?: string; exitCode?: number; output?: unknown; content?: unknown; cancelled?: boolean; truncated?: boolean };
			const command = bash.command ?? "";
			const output = bash.output !== undefined ? String(bash.output ?? "") : textOf(bash.content);
			// OpenCode models `!` shell runs as standalone `type: "shell"` messages (Session.Message.Shell).
			out.push({
				id: messageID(scope, `bash:${entry.id}`),
				type: "shell",
				shellID: `sh_${messageID(scope, `bash:${entry.id}`).slice(4)}`,
				command,
				status: bash.cancelled ? "killed" : "exited",
				...(typeof bash.exitCode === "number" ? { exit: bash.exitCode } : {}),
				output: { output, cursor: output.length, size: output.length, truncated: Boolean(bash.truncated) },
				time: { created: stamp, completed: stamp },
			});
			continue;
		}

		if (message.role !== "assistant") continue;
		ordinal++;
		const content: unknown[] = [];
		const parts = Array.isArray(message.content) ? (message.content as Array<Record<string, unknown>>) : [];
		for (const part of parts) {
			if (part.type === "text") {
				content.push({ type: "text", text: String(part.text ?? "") });
				continue;
			}
			if (part.type === "thinking") {
				content.push({
					type: "reasoning",
					text: String(part.thinking ?? ""),
					native: { reasoningField: String(part.thinkingSignature ?? "thinking") },
					time: { created: stamp, completed: stamp },
				});
				continue;
			}
			if (part.type === "toolCall") {
				const tool: ToolContent = {
					type: "tool",
					id: String(part.id ?? `${entry.id}-${content.length}`),
					name: String(part.name ?? "tool"),
					executed: false,
					state: { status: "running", input: part.arguments ?? {}, metadata: {} },
					time: { created: stamp },
				};
				content.push(tool);
				tools.set(tool.id, tool);
			}
		}
		const usage = message.usage ?? {};
		const assistantID = messageID(scope, `m:${ordinal}`);
		const timing = timingFor(assistantID);
		const assistantMsg: OcMessage = {
			id: assistantID,
			type: "assistant",
			agent: "build",
			model: {
				id: message.model ?? record.model.id,
				providerID: message.provider ?? record.model.providerID,
				variant: "default",
			},
			time: {
				created: stamp,
				completed: stamp,
				...(timing?.firstToken === undefined ? {} : { firstToken: timing.firstToken }),
				...(timing?.streamed === undefined ? {} : { streamed: timing.streamed }),
			},
			content,
			finish: finishForStopReason(message.stopReason),
			rawFinish: message.stopReason ?? "stop",
			...(message.stopReason === "error" ? { error: ocErrorFromMessage(message.errorMessage) } : {}),
			cost: usage.cost?.total ?? 0,
			tokens: {
				input: usage.input ?? 0,
				output: usage.output ?? 0,
				reasoning: usage.reasoning ?? 0,
				cache: { read: usage.cacheRead ?? 0, write: usage.cacheWrite ?? 0 },
			},
		};
		out.push(assistantMsg);
	}

	out.push({
		id: messageID(scope, "idle"),
		type: "idle",
		time: { created: record.modified },
		outcome: record.outcome,
		...(record.outcome === "failed" && record.lastError ? { error: record.lastError } : {}),
	});
	return out.reverse();
}

/** All stored sessions, newest first. */
export async function listSessions(sessionDir?: string): Promise<PiSessionInfo[]> {
	const list = sessionDir ? await SessionManager.listAll(sessionDir) : await SessionManager.listAll();
	return list.sort((a, b) => b.modified.getTime() - a.modified.getTime());
}

export function readSessionByPath(path: string): SessionRecord | undefined {
	try {
		return readFileSync(path, "utf8").length === 0 ? undefined : readSession(path);
	} catch {
		return undefined;
	}
}
