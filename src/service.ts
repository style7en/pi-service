import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	type AgentSession,
	type AgentSessionEvent,
	createAgentSession,
	initTheme,
	ModelRuntime,
	type SessionInfo as PiSessionInfo,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { ServiceOptions } from "./config.ts";
import { Hub, makeEvent } from "./hub.ts";
import { messageID, projectID, randomID, sessionID } from "./ids.ts";
import { recordFirstToken, recordStreamed } from "./timings.ts";
import {
	buildSessionRecord,
	emptyTokens,
	finishForStopReason,
	listSessions,
	type OcMessage,
	type OcSession,
	ocErrorFromMessage,
	ocIdsByPiEntry,
	readSession,
	type SessionRecord,
	toOcMessages,
	toOcSession,
} from "./store.ts";

interface LiveSession {
	id: string;
	path: string;
	directory: string;
	agent: AgentSession;
	ordinal: number;
	seq: number;
	textOrdinal: number;
	reasoningOrdinal: number;
	running: boolean;
	lastError?: string;
	outcome: "succeeded" | "failed" | "interrupted";
	unsubscribe: () => void;
}

/** Sessions created but never written to disk (Pi only writes a file on the first entry). */
interface DraftSession {
	id: string;
	directory: string;
	created: number;
	title: string;
	model?: { id: string; providerID: string; variant: string };
}

const LIST_TTL_MS = 1500;

/** Streaming deltas and progress updates are ephemeral in OpenCode's event schema (no durable envelope). */
const EPHEMERAL_EVENTS = new Set([
	"session.text.delta",
	"session.reasoning.delta",
	"session.tool.input.delta",
	"session.tool.progress",
	"session.compaction.delta",
]);

/** Pi carries the tool call only inside the growing partial message, indexed by `contentIndex`. */
function toolCallIdOf(part: Record<string, unknown>): string {
	const partial = part.partial as { content?: Array<{ id?: string }> } | undefined;
	const index = Number(part.contentIndex ?? 0);
	return String(partial?.content?.[index]?.id ?? "");
}

export class Service {
	readonly hub = new Hub();
	readonly runtime: ModelRuntime;
	readonly options: ServiceOptions;
	private live = new Map<string, LiveSession>();
	private loading = new Map<string, Promise<LiveSession | undefined>>();
	private pendingRuns = new Set<Promise<unknown>>();
	private drafts = new Map<string, DraftSession>();
	/** OpenCode ids the web UI chose for sessions, mapped to Pi session files. */
	private aliases = new Map<string, string>();
	private aliasByPath = new Map<string, string>();
	private aliasFile = "";
	/** Maps `${piSessionId}:${userOrdinal}` -> OpenCode inbox/prompt id (`msg_...`) so history keeps prompt ids. */
	private promptIds = new Map<string, string>();
	private promptIdFile = "";
	private listCache: { at: number; list: PiSessionInfo[] } | undefined;
	private listPending: Promise<PiSessionInfo[]> | undefined;
	/** Project directories derived from session cwds, persisted so /api/project never blocks on a full session scan. */
	private projectCache: Map<string, number> | undefined;
	private projectFile = "";
	private projectRefresh: Promise<void> | undefined;
	private projectRefreshAt = 0;

	private constructor(options: ServiceOptions, runtime: ModelRuntime) {
		this.options = options;
		this.runtime = runtime;
		this.aliasFile = join(options.agentDir, "service-sessions.json");
		this.promptIdFile = join(options.agentDir, "service-prompt-ids.json");
		this.projectFile = join(options.agentDir, "service-projects.json");
		this.loadAliases();
		this.loadProjects();
		try {
			const stored = JSON.parse(readFileSync(this.promptIdFile, "utf8")) as Record<string, string>;
			for (const [key, id] of Object.entries(stored)) this.promptIds.set(key, id);
		} catch {
			// First run: no prompt id mappings yet.
		}
	}

	private loadProjects(): void {
		try {
			const stored = JSON.parse(readFileSync(this.projectFile, "utf8")) as Record<string, number>;
			const map = new Map<string, number>();
			for (const [directory, active] of Object.entries(stored)) {
				if (directory) map.set(directory, Number(active) || 0);
			}
			if (map.size) this.projectCache = map;
		} catch {
			// First run: project directories are derived from sessions on first request.
		}
	}

	private saveProjects(): void {
		if (!this.projectCache) return;
		try {
			mkdirSync(dirname(this.projectFile), { recursive: true });
			writeFileSync(this.projectFile, JSON.stringify(Object.fromEntries(this.projectCache), null, 1));
		} catch {
			// Best effort; the in-memory cache still serves the current process.
		}
	}

	/** Derive project directories from stored/live/draft sessions without reading full session files. */
	private async refreshProjects(): Promise<void> {
		if (this.projectRefresh) return this.projectRefresh;
		if (this.projectRefreshAt && Date.now() - this.projectRefreshAt < LIST_TTL_MS) return;
		const task = (async () => {
			try {
				const map = new Map<string, number>();
				for (const info of await this.stored()) {
					const directory = info.cwd;
					if (!directory) continue;
					const active = info.modified?.getTime?.() ?? 0;
					map.set(directory, Math.max(map.get(directory) ?? 0, active));
				}
				for (const live of this.live.values()) {
					if (!live.directory) continue;
					map.set(live.directory, Math.max(map.get(live.directory) ?? 0, Date.now()));
				}
				for (const draft of this.drafts.values()) {
					if (!draft.directory) continue;
					map.set(draft.directory, Math.max(map.get(draft.directory) ?? 0, draft.created));
				}
				this.projectCache = map;
				this.projectRefreshAt = Date.now();
				this.saveProjects();
			} finally {
				this.projectRefresh = undefined;
			}
		})();
		this.projectRefresh = task;
		return task;
	}

	/**
	 * Project directories for the UI. Served from cache (memory or the persisted snapshot) so
	 * the new-session page does not flash its empty state while sessions are being scanned;
	 * a background refresh keeps the list current.
	 */
	async projectDirectories(): Promise<Map<string, number>> {
		if (this.projectCache) {
			void this.refreshProjects().catch(() => undefined);
			return new Map(this.projectCache);
		}
		await this.refreshProjects().catch(() => undefined);
		return new Map(this.projectCache ?? new Map());
	}

	private savePromptIds(): void {
		try {
			mkdirSync(dirname(this.promptIdFile), { recursive: true });
			writeFileSync(this.promptIdFile, JSON.stringify(Object.fromEntries(this.promptIds), null, 1));
		} catch {
			// Best effort; live sessions still have in-memory mappings.
		}
	}

	private loadAliases(): void {
		try {
			const stored = JSON.parse(readFileSync(this.aliasFile, "utf8")) as Record<string, string>;
			for (const [id, path] of Object.entries(stored)) {
				this.aliases.set(id, path);
				this.aliasByPath.set(path, id);
			}
		} catch {
			// First run: no aliases yet.
		}
	}

	private saveAliases(): void {
		try {
			mkdirSync(dirname(this.aliasFile), { recursive: true });
			writeFileSync(this.aliasFile, JSON.stringify(Object.fromEntries(this.aliases), null, 1));
		} catch {
			// Aliases are a convenience; Pi sessions remain readable without them.
		}
	}

	private alias(id: string, path: string): void {
		this.aliases.set(id, path);
		this.aliasByPath.set(path, id);
		this.saveAliases();
	}

	/** The id a stored session file answers to: the client's chosen id when it has one, else derived from Pi's uuid. */
	private idFor(path: string, piId: string): string {
		return this.aliasByPath.get(path) ?? sessionID(piId);
	}

	static async start(options: ServiceOptions): Promise<Service> {
		// Pi's tool renderers read the active theme even without a terminal; headless hosts must prime it.
		initTheme(undefined, false);
		const runtime = await ModelRuntime.create({
			agentDir: options.agentDir,
			...(options.sessionDir ? { sessionDir: options.sessionDir } : {}),
		} as never).catch(() => undefined);
		const service = new Service(options, (runtime ?? (await ModelRuntime.create())) as ModelRuntime);
		// Warm the persisted project directory snapshot in the background so the UI never waits on the first scan.
		void service.refreshProjects().catch(() => undefined);
		return service;
	}

	// ---------------------------------------------------------------- sessions

	async stored(): Promise<PiSessionInfo[]> {
		if (this.listCache && Date.now() - this.listCache.at < LIST_TTL_MS) return this.listCache.list;
		if (this.listPending) return this.listPending;
		this.listPending = listSessions(this.options.sessionDir).then(
			(list) => {
				this.listCache = { at: Date.now(), list };
				this.listPending = undefined;
				return list;
			},
			(error) => {
				this.listPending = undefined;
				throw error;
			},
		);
		return this.listPending;
	}

	private invalidate(): void {
		this.listCache = undefined;
		this.projectRefreshAt = 0;
	}

	private liveRecord(live: LiveSession): SessionRecord {
		const manager = live.agent.sessionManager;
		const header = (manager.getHeader() as { id?: string; cwd?: string; timestamp?: string } | null) ?? undefined;
		const entries = manager.getBranch();
		const path = live.path || live.agent.sessionFile || `live:${live.id}`;
		let modified = Date.now();
		try {
			if (live.path && existsSync(live.path)) modified = statSync(live.path).mtimeMs;
		} catch {
			// Use current time for unflushed sessions.
		}
		return buildSessionRecord(path, entries, header, manager.getSessionName(), live.directory, modified);
	}

	async list(): Promise<OcSession[]> {
		const stored = await this.stored();
		const active = new Set([...this.live.values()].filter((item) => item.running).map((item) => item.path));
		const out: OcSession[] = [];
		const seenIds = new Set<string>();
		const seenPaths = new Set<string>();
		for (const info of stored) {
			seenPaths.add(info.path);
			const liveEntry = [...this.live.values()].find((item) => item.path === info.path);
			const record = liveEntry ? this.liveRecord(liveEntry) : readSession(info.path, info.cwd);
			if (!record) continue;
			const id = this.idFor(record.path, record.id);
			const live = liveEntry ?? this.live.get(id);
			if (live && record.id) record.id = live.agent.sessionId;
			seenIds.add(id);
			out.push(toOcSession(record, { id, busy: live?.running || active.has(record.path) }));
		}
		// Include unflushed live sessions (e.g. a session where only `!` shell commands have run).
		for (const live of this.live.values()) {
			if (live.path && seenPaths.has(live.path)) continue;
			if (seenIds.has(live.id)) continue;
			const record = this.liveRecord(live);
			const draft = this.drafts.get(live.id);
			const session = toOcSession(record, { id: live.id, busy: live.running });
			if (draft) session.title = draft.title;
			seenIds.add(live.id);
			out.unshift(session);
		}
		for (const draft of this.drafts.values()) {
			if (seenIds.has(draft.id)) continue;
			seenIds.add(draft.id);
			out.unshift({
				id: draft.id,
				projectID: projectID(draft.directory),
				agent: "build",
				model: draft.model ?? this.defaultModelRef(),
				cost: 0,
				tokens: emptyTokens(),
				time: { created: draft.created, updated: draft.created },
				title: draft.title,
				location: { directory: draft.directory },
			});
		}
		return out;
	}

	async resolve(id: string): Promise<{ path?: string; record?: SessionRecord; draft?: DraftSession }> {
		const draft = this.drafts.get(id);
		const live = this.live.get(id);
		if (live) {
			const record = this.liveRecord(live);
			if (draft && record.title === "New session") record.title = draft.title;
			return { path: live.path, record };
		}
		if (draft) return { draft };
		const aliased = this.aliases.get(id);
		if (aliased && existsSync(aliased)) {
			const record = readSession(aliased);
			return record ? { path: record.path, record } : { path: aliased };
		}
		for (const info of await this.stored()) {
			if (this.idFor(info.path, info.id) !== id) continue;
			const record = readSession(info.path, info.cwd);
			return record ? { path: record.path, record } : { path: info.path };
		}
		return {};
	}

	async get(id: string): Promise<OcSession | undefined> {
		const draft = this.drafts.get(id);
		const { record } = await this.resolve(id);
		if (!record && draft) {
			return {
				id: draft.id,
				projectID: projectID(draft.directory),
				agent: "build",
				model: draft.model ?? this.defaultModelRef(),
				cost: 0,
				tokens: emptyTokens(),
				time: { created: draft.created, updated: draft.created },
				title: draft.title,
				location: { directory: draft.directory },
			};
		}
		if (!record) return undefined;
		const live = this.live.get(id);
		return toOcSession(record, { id: this.idFor(record.path, record.id), busy: live?.running });
	}

	async messages(id: string): Promise<OcMessage[] | undefined> {
		const { record } = await this.resolve(id);
		if (!record) return undefined;
		const messages = toOcMessages(record, (ordinal) => this.promptIds.get(`${record.id}:${ordinal}`));
		const live = this.live.get(id);
		if (live?.running && messages[0]?.type === "idle") messages.shift();
		return messages;
	}

	async create(input: {
		id?: string;
		directory?: string;
		title?: string;
		model?: { id: string; providerID: string };
	}): Promise<OcSession> {
		const directory = input.directory ?? this.options.cwd;
		const manager = SessionManager.create(directory, this.options.sessionDir);
		const id = input.id?.trim() || sessionID(manager.getSessionId());
		const draft: DraftSession = {
			id,
			directory,
			created: Date.now(),
			title: input.title?.trim() || "New session",
			model: input.model ? { ...input.model, variant: "default" } : undefined,
		};
		this.drafts.set(id, draft);
		const live = await this.attach(id, manager.getSessionFile?.() ?? "", directory, manager);
		if (live && draft.model) {
			const model = this.runtime.getModel(draft.model.providerID, draft.model.id);
			if (model) await live.agent.setModel(model);
		}
		this.hub.publish(
			makeEvent({
				type: "session.created",
				directory,
				aggregateID: id,
				seq: 0,
				data: {
					sessionID: id,
					slug: id,
					version: "pi",
					projectID: projectID(directory),
					location: { directory },
				},
			}),
		);
		this.invalidate();
		return {
			id,
			projectID: projectID(directory),
			agent: "build",
			model: draft.model ?? this.defaultModelRef(),
			cost: 0,
			tokens: emptyTokens(),
			time: { created: draft.created, updated: draft.created },
			title: draft.title,
			location: { directory },
		};
	}

	async remove(id: string): Promise<boolean> {
		const { record, path: resolvedPath } = await this.resolve(id);
		const live = this.live.get(id);
		live?.unsubscribe();
		live?.agent.dispose();
		this.live.delete(id);
		const hadDraft = this.drafts.delete(id);
		this.aliases.delete(id);
		if (resolvedPath && this.aliasByPath.get(resolvedPath) === id) this.aliasByPath.delete(resolvedPath);
		this.saveAliases();
		const piId = record?.id ?? live?.agent.sessionId;
		if (piId) {
			let changed = false;
			for (const key of this.promptIds.keys()) {
				if (key.startsWith(`${piId}:`)) {
					this.promptIds.delete(key);
					changed = true;
				}
			}
			if (changed) this.savePromptIds();
		}
		if (hadDraft) return true;
		const path = resolvedPath;
		if (!path || !existsSync(path)) return false;
		unlinkSync(path);
		this.invalidate();
		this.hub.publish(
			makeEvent({ type: "session.deleted", aggregateID: id, seq: 0, version: 2, data: { sessionID: id } }),
		);
		return true;
	}

	/** Forks a session's stored history (optionally truncated before an OpenCode message id). */
	async fork(id: string, before?: string): Promise<OcSession | undefined> {
		const { record, path } = await this.resolve(id);
		if (!record || !path || !existsSync(path)) return undefined;
		const sourceCwd = record.cwd || this.options.cwd;
		const manager = SessionManager.forkFrom(path, sourceCwd, this.options.sessionDir);
		let currentFile = manager.getSessionFile() ?? "";
		if (before && record.entries.length > 0) {
			const byEntry = ocIdsByPiEntry(record.entries, record.path, (ordinal) =>
				this.promptIds.get(`${record.id}:${ordinal}`),
			);
			const targetEntry = record.entries.find((entry) => entry.type === "message" && byEntry.get(entry.id) === before);
			const leafId = targetEntry?.parentId ?? record.entries[0]?.id;
			if (targetEntry && leafId) {
				const newFile = manager.createBranchedSession(leafId);
				if (newFile && newFile !== currentFile && existsSync(currentFile)) {
					try {
						unlinkSync(currentFile);
					} catch {
						// Intermediate file cleanup is best effort.
					}
				}
				if (newFile) currentFile = newFile;
			}
		}
		const ocId = sessionID(manager.getSessionId());
		if (currentFile) this.alias(ocId, currentFile);
		this.invalidate();
		const forkedRecord = currentFile && existsSync(currentFile) ? readSession(currentFile, sourceCwd) : undefined;
		this.hub.publish(
			makeEvent({
				type: "session.created",
				directory: sourceCwd,
				aggregateID: ocId,
				seq: 0,
				data: {
					sessionID: ocId,
					slug: ocId,
					version: "pi",
					projectID: projectID(sourceCwd),
					parentID: id,
					location: { directory: sourceCwd },
				},
			}),
		);
		if (!forkedRecord) return undefined;
		return toOcSession(forkedRecord, { id: ocId, parentID: id });
	}

	async rename(id: string, title: string): Promise<boolean> {
		const draft = this.drafts.get(id);
		if (draft) {
			draft.title = title;
			this.hub.publish(
				makeEvent({ type: "session.renamed", directory: draft.directory, data: { sessionID: id, title } }),
			);
			return true;
		}
		const live = await this.load(id);
		if (!live) return false;
		live.agent.setSessionName(title);
		this.hub.publish(
			makeEvent({
				type: "session.renamed",
				directory: live.directory,
				aggregateID: id,
				seq: ++live.seq,
				data: { sessionID: id, title },
			}),
		);
		this.invalidate();
		return true;
	}

	// ------------------------------------------------------------------- runs

	async prompt(
		id: string,
		text: string,
		files?: Array<{ type: string; [key: string]: unknown }>,
		inputID?: string,
		attachments?: Array<Record<string, unknown>>,
	): Promise<{ inboxID: string; messageID: string }> {
		const live = await this.load(id);
		if (!live) throw new Error(`session not found: ${id}`);
		// OpenCode promotes a prompt by finding a message whose id equals the prompt/inbox id.
		const inboxID = inputID && /^msg_/.test(inputID) ? inputID : messageID(live.path || live.id, `inbox:${Date.now()}:${Math.random()}`);
		const userOrdinal = ++live.ordinal;
		this.promptIds.set(`${live.agent.sessionId}:${userOrdinal}`, inboxID);
		this.savePromptIds();
		live.lastError = undefined;
		live.outcome = "succeeded";
		live.running = true;
		this.drafts.delete(id);
		this.hub.publish(
			makeEvent({
				type: "session.inbox.enqueued",
				directory: live.directory,
				aggregateID: id,
				seq: ++live.seq,
				data: {
					inboxID,
					sessionID: id,
					item: { type: "user", id: inboxID, payload: { text, files: attachments ?? [] }, delivery: "steer" },
				},
			}),
		);
		this.hub.publish(
			makeEvent({
				type: "session.inbox.delivered",
				directory: live.directory,
				aggregateID: id,
				seq: ++live.seq,
				data: { sessionID: id, inboxID },
			}),
		);
		const images = (files ?? [])
			.filter((file) => file.type === "image")
			.map((file) => ({
				type: "image",
				data: String((file as never as { data?: string }).data ?? ""),
				mimeType: String((file as never as { mimeType?: string }).mimeType ?? "image/png"),
			}));
		const streaming = live.agent.isStreaming;
		const run = this.track(
			live.agent.prompt(text, {
				...(images.length ? { images: images as never } : {}),
				...(streaming ? { streamingBehavior: "steer" as const } : {}),
			}),
		);
		void run.catch((error) => {
			const message = String((error as Error)?.message ?? error);
			live.lastError = message;
			live.outcome = "failed";
			live.running = false;
			this.hub.publish(
				makeEvent({
					type: "session.execution.failed",
					directory: live.directory,
					aggregateID: id,
					seq: ++live.seq,
					data: { sessionID: id, error: ocErrorFromMessage(message) },
				}),
			);
			this.invalidate();
		});
		return { inboxID, messageID: inboxID };
	}

	async abort(id: string): Promise<boolean> {
		const live = this.live.get(id);
		if (!live) return false;
		const wasRunning = live.running || live.agent.isStreaming || live.agent.isBashRunning;
		if (live.agent.isBashRunning) live.agent.abortBash();
		await live.agent.abort();
		if (!live.running) return wasRunning;
		live.running = false;
		return wasRunning;
	}

	/**
	 * Runs a bare shell command in the session. Emits `session.shell.started` synchronously and resolves
	 * once bash finishes (callers may not await it to return 204 immediately like OpenCode).
	 */
	async shell(id: string, command: string): Promise<void> {
		const live = await this.load(id);
		if (!live) throw new Error(`session not found: ${id}`);
		const shellID = `sh_${messageID(live.path || live.id, `sh:${Date.now()}:${Math.random()}`).slice(4)}`;
		const started = Date.now();
		const shellInfo = (status: string, exit?: number) => ({
			id: shellID,
			status,
			command,
			cwd: live.directory,
			shell: process.env.SHELL ?? "sh",
			file: "",
			...(typeof exit === "number" ? { exit } : {}),
			metadata: {},
			time: { started, ...(status !== "running" ? { completed: Date.now() } : {}) },
		});
		this.emitFor(live, "session.shell.started", { shell: shellInfo("running") });
		live.running = true;
		live.lastError = undefined;
		try {
			const result = await this.track(live.agent.executeBash(command, undefined, { id: shellID } as never));
			const text = result.output ?? "";
			this.emitFor(live, "session.shell.ended", {
				shell: shellInfo(result.cancelled ? "killed" : "exited", result.exitCode),
				output: { output: text, cursor: text.length, size: text.length, truncated: Boolean(result.truncated) },
			});
		} catch (error) {
			const text = String((error as Error)?.message ?? error);
			this.emitFor(live, "session.shell.ended", {
				shell: shellInfo("killed"),
				output: { output: text, cursor: text.length, size: text.length, truncated: false },
			});
		} finally {
			live.running = false;
			if (live.path && existsSync(live.path)) this.drafts.delete(id);
			this.invalidate();
		}
	}

	/** Blocks until a session stops running, matching `POST /api/experimental/session/:id/wait`. */
	async wait(id: string): Promise<{ sessionID: string }> {
		const live = this.live.get(id);
		if (live) await live.agent.waitForIdle();
		return { sessionID: id };
	}

	async compact(id: string): Promise<boolean> {
		const live = await this.load(id);
		if (!live) return false;
		await live.agent.compact();
		this.invalidate();
		return true;
	}

	async setModel(id: string, providerID: string, modelID: string): Promise<boolean> {
		const model = this.runtime.getModel(providerID, modelID);
		if (!model) return false;
		const live = await this.load(id);
		if (!live) return false;
		await live.agent.setModel(model);
		this.hub.publish(
			makeEvent({
				type: "session.model.selected",
				directory: live.directory,
				aggregateID: id,
				seq: ++live.seq,
				data: { sessionID: id, model: { id: modelID, providerID, variant: "default" } },
			}),
		);
		this.invalidate();
		return true;
	}

	active(): Record<string, { type: string }> {
		const out: Record<string, { type: string }> = {};
		for (const item of this.live.values()) if (item.running) out[item.id] = { type: "running" };
		return out;
	}

	dispose(): void {
		for (const live of this.live.values()) {
			live.unsubscribe();
			live.agent.dispose();
		}
		this.live.clear();
		this.pendingRuns.clear();
	}

	// ------------------------------------------------------------------ models

	defaultModelRef(): { id: string; providerID: string; variant: string } {
		const available = this.runtime.getAvailableSnapshot();
		// Honor Pi's configured defaultProvider/defaultModel when that model is available, not merely the first model.
		try {
			const settings = JSON.parse(readFileSync(join(this.options.agentDir, "settings.json"), "utf8")) as {
				defaultProvider?: string;
				defaultModel?: string;
			};
			if (settings.defaultModel) {
				const match = available.find(
					(m) =>
						m.id === settings.defaultModel &&
						(!settings.defaultProvider || m.provider === settings.defaultProvider),
				);
				if (match) return { id: match.id, providerID: match.provider, variant: "default" };
			}
		} catch {
			// Fall back to first available model when settings cannot be read.
		}
		const first = available[0];
		return first
			? { id: first.id, providerID: first.provider, variant: "default" }
			: { id: "unknown", providerID: "unknown", variant: "default" };
	}

	models() {
		return this.runtime.getAvailableSnapshot();
	}

	// -------------------------------------------------------------- live wiring

	/** Loads (or reuses) a Pi AgentSession for an existing stored session. */
	private async load(id: string): Promise<LiveSession | undefined> {
		const existing = this.live.get(id);
		if (existing) return existing;
		const pending = this.loading.get(id);
		if (pending) return pending;
		const task = (async () => {
			const { path, record } = await this.resolve(id);
			if (!path) return undefined;
			const manager = SessionManager.open(path);
			const directory = record?.cwd || this.options.cwd;
			return this.attach(id, path, directory, manager, record?.rendered ?? 0);
		})();
		this.loading.set(id, task);
		try {
			return await task;
		} finally {
			if (this.loading.get(id) === task) this.loading.delete(id);
		}
	}

	private track<T>(promise: Promise<T>): Promise<T> {
		this.pendingRuns.add(promise);
		void promise.then(
			() => this.pendingRuns.delete(promise),
			() => this.pendingRuns.delete(promise),
		);
		return promise;
	}

	/** Waits for in-flight prompts and shell runs before the process exits. */
	async drain(): Promise<void> {
		while (
			this.pendingRuns.size > 0 ||
			[...this.live.values()].some((live) => live.agent.isStreaming || live.agent.isBashRunning)
		) {
			if (this.pendingRuns.size > 0) {
				await Promise.allSettled([...this.pendingRuns]);
			} else {
				await new Promise((done) => setTimeout(done, 100));
			}
		}
	}

	private async attach(
		id: string,
		path: string,
		directory: string,
		manager: SessionManager,
		ordinal = 0,
	): Promise<LiveSession | undefined> {
		const { session } = await createAgentSession({
			cwd: directory,
			agentDir: this.options.agentDir,
			sessionManager: manager,
			modelRuntime: this.runtime,
		});
		const live: LiveSession = {
			id,
			path: session.sessionFile ?? path,
			directory,
			agent: session,
			ordinal,
			seq: 0,
			textOrdinal: 0,
			reasoningOrdinal: 0,
			running: false,
			outcome: "succeeded",
			unsubscribe: () => {},
		};
		if (live.path) this.alias(id, live.path);
		live.unsubscribe = session.subscribe((event) => this.translate(live, event));
		this.live.set(id, live);
		return live;
	}

	private emitFor(live: LiveSession, type: string, data: Record<string, unknown>, version = 1): void {
		const ephemeral = EPHEMERAL_EVENTS.has(type);
		this.hub.publish(
			makeEvent({
				type,
				directory: live.directory,
				aggregateID: ephemeral ? undefined : live.id,
				seq: ephemeral ? undefined : ++live.seq,
				version,
				data: { sessionID: live.id, ...data },
			}),
		);
	}

	/** Turns one Pi event into the OpenCode events the web UI understands. */
	private translate(live: LiveSession, event: AgentSessionEvent): void {
		const emit = (type: string, data: Record<string, unknown>, version = 1) =>
			this.emitFor(live, type, data, version);
		const message = (event as { message?: { role?: string } }).message;

		switch (event.type) {
			case "agent_start":
				live.running = true;
				live.textOrdinal = 0;
				live.reasoningOrdinal = 0;
				emit("session.execution.started", {});
				return;
			case "message_start": {
				if (message?.role !== "assistant") return;
				live.textOrdinal = 0;
				live.reasoningOrdinal = 0;
				const model = live.agent.model;
				emit("session.step.started", {
					agent: "build",
					model: { id: model?.id ?? "unknown", providerID: model?.provider ?? "unknown", variant: "default" },
					assistantMessageID: messageID(live.path || live.id, `m:${++live.ordinal}`),
					started: Date.now(),
				});
				return;
			}
			case "message_update": {
				const part = (event as { assistantMessageEvent?: Record<string, unknown> }).assistantMessageEvent;
				if (!part) return;
				const assistantMessageID = messageID(live.path || live.id, `m:${live.ordinal}`);
				switch (part.type) {
					case "text_start":
						emit("session.text.started", { assistantMessageID, ordinal: live.textOrdinal });
						return;
					case "text_delta":
						if (recordFirstToken(assistantMessageID)) emit("session.step.first-token", { assistantMessageID });
						emit("session.text.delta", {
							assistantMessageID,
							ordinal: live.textOrdinal,
							delta: String(part.delta ?? ""),
						});
						return;
					case "text_end":
						emit("session.text.ended", {
							assistantMessageID,
							ordinal: live.textOrdinal,
							text: String(part.content ?? ""),
						});
						live.textOrdinal++;
						return;
					case "thinking_start":
						emit("session.reasoning.started", {
							assistantMessageID,
							ordinal: live.reasoningOrdinal,
							native: { reasoningField: "thinking" },
						});
						return;
					case "thinking_delta":
						if (recordFirstToken(assistantMessageID)) emit("session.step.first-token", { assistantMessageID });
						emit("session.reasoning.delta", {
							assistantMessageID,
							ordinal: live.reasoningOrdinal,
							delta: String(part.delta ?? ""),
						});
						return;
					case "thinking_end":
						emit("session.reasoning.ended", {
							assistantMessageID,
							ordinal: live.reasoningOrdinal,
							text: String(part.content ?? ""),
						});
						live.reasoningOrdinal++;
						return;
					case "toolcall_start": {
						const index = Number(part.contentIndex ?? 0);
						const call = ((part.partial as { content?: Array<{ id?: string; name?: string }> })?.content ?? [])[
							index
						];
						emit("session.tool.input.started", {
							assistantMessageID,
							id: String(call?.id ?? ""),
							name: String(call?.name ?? ""),
						});
						return;
					}
					case "toolcall_delta":
						emit("session.tool.input.delta", {
							assistantMessageID,
							id: toolCallIdOf(part),
							delta: String(part.delta ?? ""),
						});
						return;
					case "toolcall_end": {
						const call = (part.toolCall ?? {}) as { id?: string; name?: string; arguments?: unknown };
						emit("session.tool.input.ended", {
							assistantMessageID,
							id: String(call.id ?? toolCallIdOf(part)),
							text: JSON.stringify(call.arguments ?? {}),
						});
						emit("session.tool.called", {
							assistantMessageID,
							id: String(call.id ?? toolCallIdOf(part)),
							name: String(call.name ?? ""),
							input: call.arguments ?? {},
							executed: false,
						});
						return;
					}
				}
				return;
			}
			case "tool_execution_update": {
				const part = event as unknown as {
					toolCallId: string;
					toolName: string;
					partialResult?: { content?: Array<{ text?: string }> };
				};
				const assistantMessageID = messageID(live.path || live.id, `m:${live.ordinal}`);
				emit("session.tool.progress", {
					assistantMessageID,
					id: part.toolCallId,
					metadata: { output: (part.partialResult?.content ?? []).map((item) => item.text ?? "").join("") },
				});
				return;
			}
			case "tool_execution_end": {
				const part = event as unknown as {
					toolCallId: string;
					toolName: string;
					isError?: boolean;
					result?: { content?: Array<{ type?: string; text?: string }>; details?: unknown };
				};
				const assistantMessageID = messageID(live.path || live.id, `m:${live.ordinal}`);
				const content = (part.result?.content ?? []).filter((item) => item.type !== "image");
				const failure = String(
					(part.result as { error?: string } | undefined)?.error ??
						content.map((item) => item.text ?? "").join("") ??
						`${part.toolName} failed`,
				);
				const payload = part.isError
					? {
							assistantMessageID,
							id: part.toolCallId,
							error: { type: "tool_error", message: failure || `${part.toolName} failed` },
							executed: false,
						}
					: {
							assistantMessageID,
							id: part.toolCallId,
							content,
							metadata: ((part.result as { details?: unknown })?.details as Record<string, unknown>) ?? {},
							executed: false,
						};
				emit(part.isError ? "session.tool.failed" : "session.tool.success", payload, 2);
				return;
			}
			case "message_end": {
				if (message?.role !== "assistant") return;
				const full = message as unknown as {
					usage?: {
						input?: number;
						output?: number;
						reasoning?: number;
						cacheRead?: number;
						cacheWrite?: number;
						cost?: { total?: number };
					};
					stopReason?: string;
					errorMessage?: string;
				};
				const usage = full.usage ?? {};
				const tokens = {
					input: usage.input ?? 0,
					output: usage.output ?? 0,
					reasoning: usage.reasoning ?? 0,
					cache: { read: usage.cacheRead ?? 0, write: usage.cacheWrite ?? 0 },
				};
				const assistantMessageID = messageID(live.path || live.id, `m:${live.ordinal}`);
				if (full.stopReason === "error") {
					live.lastError = full.errorMessage?.trim() || "Model request failed";
					emit("session.step.failed", {
						assistantMessageID,
						error: ocErrorFromMessage(full.errorMessage),
						rawFinish: full.stopReason,
						cost: usage.cost?.total ?? 0,
						tokens,
					});
					return;
				}
				recordStreamed(assistantMessageID);
				emit("session.step.streamed", { assistantMessageID });
				emit("session.step.ended", {
					assistantMessageID,
					finish: finishForStopReason(full.stopReason),
					rawFinish: full.stopReason ?? "stop",
					tokens,
					cost: usage.cost?.total ?? 0,
				});
				return;
			}
			case "agent_settled": {
				const aborted = (event as unknown as { aborted?: boolean }).aborted;
				live.running = false;
				live.outcome = aborted ? "interrupted" : live.lastError ? "failed" : "succeeded";
				if (aborted) emit("session.execution.interrupted", { reason: "user" });
				else if (live.lastError)
					emit("session.execution.failed", { error: ocErrorFromMessage(live.lastError) });
				else emit("session.execution.succeeded", {});
				this.invalidate();
				return;
			}
			case "session_info_changed": {
				const name = (event as unknown as { name?: string }).name;
				if (name) emit("session.renamed", { title: name });
				return;
			}
			case "compaction_start":
				emit("session.compaction.started", {
					reason: (event as unknown as { reason?: string }).reason ?? "manual",
				});
				return;
			case "compaction_end":
				emit("session.compaction.ended", { reason: (event as unknown as { reason?: string }).reason ?? "manual" });
				this.invalidate();
				return;
			case "auto_retry_start": {
				const part = event as unknown as { attempt?: number; maxAttempts?: number; errorMessage?: string };
				emit("session.retry.scheduled", {
					attempt: part.attempt ?? 1,
					maxAttempts: part.maxAttempts ?? 1,
					delay: 1000,
					error: part.errorMessage ?? "retry",
				});
				return;
			}
			default:
				return;
		}
	}
}

export function sessionDirectory(path: string): string {
	return dirname(path);
}

export function newInboxID(): string {
	return randomID("msg", 10);
}
