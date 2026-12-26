import { execFile } from "node:child_process";
import type { Dirent } from "node:fs";
import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { networkInterfaces } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import type { ServiceOptions } from "./config.ts";
import { projectID } from "./ids.ts";
import type { Service } from "./service.ts";

export interface Ctx {
	service: Service;
	options: ServiceOptions;
	started: number;
	version: string;
	/** Set by standalone hosts so `POST /api/service/shutdown` can drain and exit. */
	shutdown?: (reason: string) => void;
	/** True once shutdown started, so new API calls get 503 instead of racing the teardown. */
	closing?: () => boolean;
}

type Result = unknown | undefined;

const MAX_BODY_BYTES = 32 * 1024 * 1024;

export class HttpError extends Error {
	constructor(
		readonly status: number,
		readonly tag: string,
		message: string,
	) {
		super(message);
		this.name = "HttpError";
	}
}

function sessionNotFound(response: ServerResponse, sessionID: string): undefined {
	response.writeHead(404, { "content-type": "application/json" });
	response.end(
		JSON.stringify({ _tag: "SessionNotFoundError", sessionID, message: "session not found" }),
	);
	return undefined;
}

const location = (directory: string) => ({ directory });

/** Loopback or an address assigned to this machine (so LAN-bound instances can still be stopped locally). */
function isLocalRequest(request: IncomingMessage): boolean {
	const remote = request.socket.remoteAddress;
	if (!remote) return false;
	const normalized = remote.startsWith("::ffff:") ? remote.slice(7) : remote;
	if (normalized === "127.0.0.1" || normalized === "::1") return true;
	for (const addresses of Object.values(networkInterfaces())) {
		for (const item of addresses ?? []) {
			const address = item.address.startsWith("::ffff:") ? item.address.slice(7) : item.address;
			if (address === normalized) return true;
		}
	}
	return false;
}

/** Respond 204 No Content, matching the OpenCode SDK's `successStatus: 204, empty: true` operations. */
const noContent = (
	_ctx: Ctx,
	_params: Record<string, string>,
	_url: URL,
	_body: Record<string, unknown>,
	_request: IncomingMessage,
	response: ServerResponse,
): undefined => {
	response.writeHead(204).end();
};

/** Resolve an OpenCode `location[directory]` deepObject query parameter. */
function requestDirectory(ctx: Ctx, url?: URL): string {
	return url?.searchParams.get("location[directory]") || ctx.options.cwd;
}

function now() {
	return Date.now();
}

interface VcsInfo {
	provider?: string;
	branch: Record<string, string>;
}

const vcsCache = new Map<string, { at: number; info: Promise<VcsInfo> }>();

function git(args: string[], timeout = 5000): Promise<string> {
	return new Promise((resolveGit, rejectGit) => {
		execFile("git", args, { encoding: "utf8", timeout, windowsHide: true }, (error, stdout) => {
			if (error) rejectGit(error);
			else resolveGit(stdout);
		});
	});
}

/** Best-effort git info for a location; the web UI always dereferences `branch`, so it is never null. */
async function vcsInfo(directory: string): Promise<VcsInfo> {
	const cached = vcsCache.get(directory);
	if (cached && Date.now() - cached.at < 5000) return cached.info;
	const info = (async (): Promise<VcsInfo> => {
		try {
			const current = (await git(["-C", directory, "rev-parse", "--abbrev-ref", "HEAD"])).trim();
			if (current) return { provider: "git", branch: { current } };
		} catch {
			// Not a git repository or git unavailable.
		}
		return { branch: {} };
	})();
	vcsCache.set(directory, { at: Date.now(), info });
	return info;
}

function modelItem(model: ReturnType<Service["models"]>[number]) {
	const m = model as never as {
		id: string;
		name?: string;
		provider: string;
		baseUrl?: string;
		api?: string;
		input?: string[];
		contextWindow?: number;
		maxTokens?: number;
		reasoning?: boolean;
		cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
		thinkingLevelMap?: Record<string, unknown>;
	};
	return {
		id: m.id,
		modelID: m.id,
		providerID: m.provider,
		type: "chat",
		name: m.name ?? m.id,
		package: "@opencode/ai/providers/openai-compatible",
		settings: { baseURL: m.baseUrl ?? "", provider: m.provider },
		capabilities: {
			tools: true,
			input: m.input ?? ["text"],
			output: ["text"],
			temperature: true,
		},
		variants: Object.keys(m.thinkingLevelMap ?? { medium: "medium" })
			.filter((level) => (m.thinkingLevelMap as Record<string, unknown>)?.[level] !== null)
			.map((level) => ({ id: level, settings: { reasoningEffort: level } })),
		time: { released: 0 },
		cost: [
			{
				input: m.cost?.input ?? 0,
				output: m.cost?.output ?? 0,
				cache: { read: m.cost?.cacheRead ?? 0, write: m.cost?.cacheWrite ?? 0 },
			},
		],
		status: "active",
		enabled: true,
		limit: { context: m.contextWindow ?? 128000, output: m.maxTokens ?? 8192 },
	};
}

function providerItems(service: Service) {
	const byProvider = new Map<string, { id: string; name: string; baseUrl?: string }>();
	for (const model of service.models()) {
		const m = model as never as { provider: string; baseUrl?: string };
		if (!byProvider.has(m.provider))
			byProvider.set(m.provider, { id: m.provider, name: m.provider, baseUrl: m.baseUrl });
	}
	return [...byProvider.values()].map((provider) => ({
		id: provider.id,
		name: provider.name,
		activation: "enabled",
		package: "@opencode/ai/providers/openai-compatible",
		settings: { baseURL: provider.baseUrl ?? "", apiKey: "" },
	}));
}

function fsEntries(baseDir: string, target: string, limit = 500) {
	const out: Array<{ path: string; type: "file" | "directory" }> = [];
	for (const entry of readdirSync(target, { withFileTypes: true })) {
		if (entry.name.startsWith(".git") || entry.name === "node_modules") continue;
		// Contract: entry paths stay relative to the requested location (`location.directory`), not `path`.
		out.push({
			path: relative(baseDir, join(target, entry.name)).replaceAll("\\", "/") || entry.name,
			type: entry.isDirectory() ? "directory" : "file",
		});
		if (out.length >= limit) break;
	}
	return out.sort((a, b) => a.path.localeCompare(b.path));
}

async function gitBranches(directory: string): Promise<string[]> {
	try {
		const out = await git(["-C", directory, "branch", "--format=%(refname:short)"]);
		return out
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter(Boolean);
	} catch {
		return [];
	}
}

function findFiles(root: string, query: string, limit = 200) {
	const out: Array<{ path: string; type: "file" | "directory" }> = [];
	const needle = query.toLowerCase();
	const stack = [root];
	while (stack.length && out.length < limit) {
		const dir = stack.pop() as string;
		let entries: Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (entry.name === "node_modules" || entry.name === ".git") continue;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) stack.push(full);
			else if (entry.name.toLowerCase().includes(needle)) out.push({ path: relative(root, full).replaceAll("\\", "/"), type: "file" });
			if (out.length >= limit) break;
		}
	}
	return out;
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
		size += buffer.length;
		if (size > MAX_BODY_BYTES) {
			throw new HttpError(413, "PayloadTooLargeError", `request body exceeds ${MAX_BODY_BYTES} bytes`);
		}
		chunks.push(buffer);
	}
	if (!chunks.length) return {};
	const text = Buffer.concat(chunks).toString("utf8");
	if (!text.trim()) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new HttpError(400, "BadRequestError", "request body is not valid JSON");
	}
	if (parsed === null || typeof parsed !== "object") {
		throw new HttpError(400, "BadRequestError", "request body must be a JSON object");
	}
	return parsed as Record<string, unknown>;
}

function dataUriToImage(uri: string): { type: "image"; data: string; mimeType: string } | undefined {
	const match = /^data:([^;,]+)(?:;[^,]*)?;base64,(.*)$/.exec(uri);
	if (!match) return undefined;
	return { type: "image", data: match[2], mimeType: match[1] };
}

export const routes: Array<{
	method: string;
	path: string;
	handle: (
		ctx: Ctx,
		params: Record<string, string>,
		url: URL,
		body: Record<string, unknown>,
		request: IncomingMessage,
		response: ServerResponse,
	) => Result | Promise<Result>;
}> = [
	{
		method: "GET",
		path: "/api/info",
		handle: (ctx) => ({
			version: ctx.version,
			pid: process.pid,
			hostname: ctx.options.hostname,
			urls: [`http://${ctx.options.hostname}:${ctx.options.port}`],
			paths: { tmp: ctx.options.cwd },
			capabilities: {},
		}),
	},
	{
		method: "POST",
		path: "/api/service/shutdown",
		handle: (ctx, _params, _url, _body, request, response) => {
			if (!isLocalRequest(request)) {
				response.writeHead(403, { "content-type": "application/json" });
				response.end(
					JSON.stringify({ _tag: "ForbiddenError", message: "shutdown is only available from the local machine" }),
				);
				return undefined;
			}
			if (!ctx.shutdown) {
				response.writeHead(501, { "content-type": "application/json" });
				response.end(
					JSON.stringify({ _tag: "NotImplementedError", message: "shutdown is not supported in this process" }),
				);
				return undefined;
			}
			response.writeHead(202, { "content-type": "application/json" });
			response.end(JSON.stringify({ data: { shuttingDown: true } }));
			setImmediate(() => ctx.shutdown?.("api"));
			return undefined;
		},
	},
	{
		method: "GET",
		path: "/api/session",
		handle: async (ctx, _params, url) => {
			const search = url.searchParams.get("search");
			const parentID = url.searchParams.get("parentID");
			const directory = url.searchParams.get("directory");
			let list = await ctx.service.list();
			if (search) list = list.filter((item) => item.title.toLowerCase().includes(search.toLowerCase()));
			// The client asks for root sessions with `parentID=null`, which arrives as the literal string "null".
			if (parentID === "null") list = list.filter((item) => !item.parentID);
			else if (parentID) list = list.filter((item) => item.parentID === parentID);
			if (directory) list = list.filter((item) => item.location.directory === directory);
			const limit = Number(url.searchParams.get("limit") ?? 50);
			return { data: Number.isFinite(limit) ? list.slice(0, limit) : list, cursor: {} };
		},
	},
	{
		method: "POST",
		path: "/api/session",
		handle: async (ctx, _params, _url, body) => {
			const directory = (body.location as { directory?: string } | undefined)?.directory ?? ctx.options.cwd;
			const session = await ctx.service.create({
				id: typeof body.id === "string" ? body.id : undefined,
				directory,
				title: typeof body.title === "string" ? body.title : undefined,
				model: body.model as { id: string; providerID: string } | undefined,
			});
			return { data: session };
		},
	},
	{ method: "GET", path: "/api/session/active", handle: (ctx) => ({ data: ctx.service.active() }) },
	{
		method: "GET",
		path: "/api/session/:sessionID",
		handle: async (ctx, params, _url, _body, _request, response) => {
			const session = await ctx.service.get(params.sessionID);
			if (session) return { data: session };
			return sessionNotFound(response, params.sessionID);
		},
	},
	{
		method: "PATCH",
		path: "/api/session/:sessionID",
		handle: async (ctx, params, _url, body, _request, response) => {
			if (typeof body.title === "string") await ctx.service.rename(params.sessionID, body.title);
			if (!(await ctx.service.get(params.sessionID))) return sessionNotFound(response, params.sessionID);
			response.writeHead(204).end();
		},
	},
	{
		method: "DELETE",
		path: "/api/session/:sessionID",
		handle: async (ctx, params, _url, _body, _request, response) => {
			if (!(await ctx.service.remove(params.sessionID))) return sessionNotFound(response, params.sessionID);
			response.writeHead(204).end();
		},
	},
	{
		method: "GET",
		path: "/api/session/:sessionID/message",
		handle: async (ctx, params, url, _body, _request, response) => {
			const messages = await ctx.service.messages(params.sessionID);
			if (!messages) return sessionNotFound(response, params.sessionID);
			// OpenCode stores oldest first; Pi sessions are rendered newest first unless the caller asks for asc.
			const order = url.searchParams.get("order") === "asc" ? "asc" : "desc";
			const ordered = order === "asc" ? [...messages].reverse() : messages;
			const limit = Number(url.searchParams.get("limit") ?? 0);
			return { data: Number.isFinite(limit) && limit > 0 ? ordered.slice(0, limit) : ordered, cursor: {} };
		},
	},
	{
		method: "GET",
		path: "/api/session/:sessionID/message/:messageID",
		handle: async (ctx, params, _url, _body, _request, response) => {
			const messages = await ctx.service.messages(params.sessionID);
			if (!messages) return sessionNotFound(response, params.sessionID);
			return { data: messages.find((item) => item.id === params.messageID) ?? null };
		},
	},
	{
		method: "GET",
		path: "/api/session/:sessionID/inbox",
		handle: (ctx, _params, url) => ({ location: location(requestDirectory(ctx, url)), data: [] }),
	},
	{
		method: "POST",
		path: "/api/session/:sessionID/prompt",
		handle: async (ctx, params, _url, body, _request, response) => {
			if (!(await ctx.service.get(params.sessionID))) return sessionNotFound(response, params.sessionID);
			const text = String(body.text ?? "");
			const files = Array.isArray(body.files)
				? (body.files as Array<{
						uri?: string;
						name?: string;
						description?: string;
						mention?: { start: number; end: number; text: string };
					}>)
				: [];
			const images: Array<{ type: "image"; data: string; mimeType: string }> = [];
			const attachments: Array<Record<string, unknown>> = [];
			const unsupported: string[] = [];
			for (const file of files) {
				const uri = typeof file.uri === "string" ? file.uri : "";
				// file:// entries are @file context references already present in the prompt text.
				if (!uri.startsWith("data:")) continue;
				const image = dataUriToImage(uri);
				if (!image || !image.mimeType.startsWith("image/")) {
					unsupported.push(file.name ?? image?.mimeType ?? "attachment");
					continue;
				}
				images.push(image);
				attachments.push({
					data: image.data,
					mime: image.mimeType,
					source: { type: "inline" },
					...(file.name ? { name: file.name } : {}),
					...(file.description ? { description: file.description } : {}),
					...(file.mention ? { mention: file.mention } : {}),
				});
			}
			if (unsupported.length) {
				throw new HttpError(
					400,
					"UnsupportedAttachmentError",
					`only image attachments are supported: ${unsupported.join(", ")}`,
				);
			}
			const inputID = typeof body.id === "string" && /^msg_/.test(body.id) ? body.id : undefined;
			const result = await ctx.service.prompt(params.sessionID, text, images as never, inputID, attachments);
			return {
				data: {
					id: result.inboxID,
					inboxID: result.inboxID,
					sessionID: params.sessionID,
					time: { created: Date.now() },
					type: "user",
					delivery: "steer",
					payload: { text, ...(attachments.length ? { files: attachments } : {}) },
				},
			};
		},
	},
	{
		method: "POST",
		path: "/api/session/:sessionID/interrupt",
		handle: async (ctx, params) => ({ interrupted: await ctx.service.abort(params.sessionID) }),
	},
	{
		method: "POST",
		path: "/api/session/:sessionID/compact",
		handle: async (ctx, params, _url, _body, _request, response) => {
			if (!(await ctx.service.compact(params.sessionID))) return sessionNotFound(response, params.sessionID);
			return { data: true };
		},
	},
	{
		method: "POST",
		path: "/api/session/:sessionID/model",
		handle: async (ctx, params, _url, body, _request, response) => {
			if (!(await ctx.service.get(params.sessionID))) return sessionNotFound(response, params.sessionID);
			const providerID = String(
				body.providerID ?? (body.model as { providerID?: string } | undefined)?.providerID ?? "",
			);
			const modelID = String(body.modelID ?? (body.model as { id?: string } | undefined)?.id ?? "");
			if (!(await ctx.service.setModel(params.sessionID, providerID, modelID))) {
				response.writeHead(400, { "content-type": "application/json" });
				response.end(
					JSON.stringify({ _tag: "BadRequestError", message: `unknown model: ${providerID}/${modelID}` }),
				);
				return;
			}
			response.writeHead(204).end();
		},
	},
	{ method: "POST", path: "/api/session/:sessionID/agent", handle: noContent },
	{ method: "POST", path: "/api/session/:sessionID/background", handle: noContent },
	{
		method: "GET",
		path: "/api/session/:sessionID/context",
		handle: (ctx, _params, url) => ({ location: location(requestDirectory(ctx, url)), data: [] }),
	},
	{
		method: "GET",
		path: "/api/session/:sessionID/diff",
		handle: (ctx, _params, url) => ({ location: location(requestDirectory(ctx, url)), data: [] }),
	},
	{
		method: "GET",
		path: "/api/session/:sessionID/permission",
		handle: (ctx, _params, url) => ({ location: location(requestDirectory(ctx, url)), data: [] }),
	},
	{ method: "POST", path: "/api/session/:sessionID/permission/:requestID/reply", handle: noContent },
	{ method: "GET", path: "/api/event", handle: async () => undefined },
	{
		method: "GET",
		path: "/api/project",
		handle: async (ctx) => {
			const seen = await ctx.service.projectDirectories();
			if (!seen.size) seen.set(ctx.options.cwd, now());
			return [...seen.entries()].map(([directory, active]) => ({
				id: projectID(directory),
				canonical: directory,
				name: basename(directory) || directory,
				time: { created: active, updated: active, active },
				sandboxes: [],
			}));
		},
	},
	{
		method: "GET",
		path: "/api/location",
		handle: (ctx, _params, url) => {
			const directory = requestDirectory(ctx, url);
			return {
				directory,
				project: { id: projectID(directory), directory, canonical: directory, name: basename(directory) || directory },
			};
		},
	},
	{
		method: "GET",
		path: "/api/provider",
		handle: (ctx, _params, url) => ({
			location: location(requestDirectory(ctx, url)),
			data: providerItems(ctx.service),
		}),
	},
	{
		method: "GET",
		path: "/api/model",
		handle: (ctx, _params, url) => ({
			location: location(requestDirectory(ctx, url)),
			data: ctx.service.models().map(modelItem),
		}),
	},
	{
		method: "GET",
		path: "/api/model/default",
		handle: (ctx, _params, url) => {
			const models = ctx.service.models();
			const ref = ctx.service.defaultModelRef();
			const model = models.find((item) => item.id === ref.id && item.provider === ref.providerID) ?? models[0];
			return { location: location(requestDirectory(ctx, url)), data: model ? modelItem(model) : null };
		},
	},
	{
		method: "GET",
		path: "/api/agent",
		handle: (ctx, _params, url) => ({
			location: location(requestDirectory(ctx, url)),
			data: [
				{
					id: "build",
					name: "Build",
					description: "Pi coding agent: reads files, edits code and runs commands.",
					mode: "primary",
					hidden: false,
					request: { settings: {}, headers: {}, body: {} },
					permissions: [{ action: "*", resource: "*", effect: "allow" }],
				},
			],
		}),
	},
	{ method: "GET", path: "/api/config", handle: () => [] },
	{
		method: "GET",
		path: "/api/config/shell",
		handle: () => [
			{ path: process.env.SHELL ?? "/bin/bash", name: basename(process.env.SHELL ?? "/bin/bash"), acceptable: true },
		],
	},
	{
		method: "GET",
		path: "/api/command",
		handle: (ctx, _params, url) => ({ location: location(requestDirectory(ctx, url)), data: [] }),
	},
	{
		method: "GET",
		path: "/api/mcp",
		handle: (ctx, _params, url) => ({ location: location(requestDirectory(ctx, url)), data: [] }),
	},
	{
		method: "GET",
		path: "/api/plugin",
		handle: (ctx, _params, url) => ({ location: location(requestDirectory(ctx, url)), data: [] }),
	},
	{
		method: "GET",
		path: "/api/integration",
		handle: (ctx, _params, url) => ({ location: location(requestDirectory(ctx, url)), data: [] }),
	},
	{
		method: "GET",
		path: "/api/reference",
		handle: (ctx, _params, url) => ({ location: location(requestDirectory(ctx, url)), data: [] }),
	},
	{
		method: "GET",
		path: "/api/form",
		handle: (ctx, _params, url) => ({ location: location(requestDirectory(ctx, url)), data: [] }),
	},
	{ method: "GET", path: "/api/credential", handle: () => ({ data: [] }) },
	{
		method: "GET",
		path: "/api/permission/request",
		handle: (ctx, _params, url) => ({ location: location(requestDirectory(ctx, url)), data: [] }),
	},
	{ method: "GET", path: "/api/permission/saved", handle: () => ({ data: [] }) },
	{
		method: "GET",
		path: "/api/experimental/usage/limits",
		handle: (ctx, _params, url) => ({ location: location(requestDirectory(ctx, url)), data: null }),
	},
	{
		method: "GET",
		path: "/api/vcs",
		handle: async (ctx, _params, url) => {
			const directory = requestDirectory(ctx, url);
			return { location: location(directory), data: await vcsInfo(directory) };
		},
	},
	{
		method: "GET",
		path: "/api/vcs/status",
		handle: (ctx, _params, url) => ({ location: location(requestDirectory(ctx, url)), data: [] }),
	},
	{
		method: "GET",
		path: "/api/vcs/diff",
		handle: (ctx, _params, url) => ({ location: location(requestDirectory(ctx, url)), data: [] }),
	},
	{
		method: "GET",
		path: "/api/vcs/branch",
		handle: async (ctx, _params, url) => {
			const directory = requestDirectory(ctx, url);
			return { location: location(directory), data: await gitBranches(directory) };
		},
	},
	{ method: "GET", path: "/api/worktree", handle: () => [] },
	{
		method: "GET",
		path: "/api/skill",
		handle: (ctx, _params, url) => ({ location: location(requestDirectory(ctx, url)), data: [] }),
	},
	{
		method: "GET",
		path: "/api/shell",
		handle: (ctx, _params, url) => ({ location: location(requestDirectory(ctx, url)), data: [] }),
	},
	{
		method: "GET",
		path: "/api/mcp/resource",
		handle: (ctx, _params, url) => ({
			location: location(requestDirectory(ctx, url)),
			data: { resources: [], templates: [] },
		}),
	},
	{ method: "GET", path: "/api/experimental/job", handle: () => ({ data: [] }) },
	{
		method: "GET",
		path: "/api/websearch/provider",
		handle: (ctx, _params, url) => ({ location: location(requestDirectory(ctx, url)), data: [] }),
	},
	{
		method: "GET",
		path: "/api/session/:sessionID/form",
		handle: (ctx, _params, url) => ({ location: location(requestDirectory(ctx, url)), data: [] }),
	},
	{ method: "POST", path: "/api/session/:sessionID/view", handle: noContent },
	{ method: "DELETE", path: "/api/session/:sessionID/inbox/:inboxID", handle: noContent },
	{ method: "PATCH", path: "/api/session/:sessionID/inbox/:inboxID", handle: noContent },
	{
		method: "POST",
		path: "/api/session/:sessionID/fork",
		handle: async (ctx, params, _url, body, _request, response) => {
			const before = typeof body.before === "string" && body.before.length > 0 ? body.before : undefined;
			const fork = await ctx.service.fork(params.sessionID, before);
			if (!fork) {
				response.writeHead(404, { "content-type": "application/json" });
				response.end(
					JSON.stringify({ _tag: "SessionNotFoundError", sessionID: params.sessionID, message: "session not found" }),
				);
				return;
			}
			return { data: fork };
		},
	},
	{
		method: "POST",
		path: "/api/session/:sessionID/command",
		handle: async (ctx, params, _url, body, _request, response) => {
			if (!(await ctx.service.get(params.sessionID))) return sessionNotFound(response, params.sessionID);
			const name = String(body.name ?? "");
			const text = String(body.text ?? "");
			await ctx.service.prompt(params.sessionID, text ? `/${name} ${text}` : `/${name}`);
			response.writeHead(204).end();
		},
	},
	{
		method: "POST",
		path: "/api/session/:sessionID/shell",
		handle: async (ctx, params, _url, body, _request, response) => {
			if (!(await ctx.service.get(params.sessionID))) {
				response.writeHead(404, { "content-type": "application/json" });
				response.end(
					JSON.stringify({ _tag: "SessionNotFoundError", sessionID: params.sessionID, message: "session not found" }),
				);
				return;
			}
			// Return 204 once execution starts; progress and result stream via session.shell.* events.
			void ctx.service.shell(params.sessionID, String(body.command ?? "")).catch(() => {});
			response.writeHead(204).end();
		},
	},
	{
		method: "POST",
		path: "/api/location/reload",
		handle: noContent,
	},
	{
		method: "PATCH",
		path: "/api/project/:projectID",
		handle: (ctx, params, _url, body) => ({
			data: {
				id: params.projectID,
				canonical: ctx.options.cwd,
				time: { created: now(), updated: now(), active: now() },
				sandboxes: [],
				...(body as object),
			},
		}),
	},
	{ method: "POST", path: "/api/experimental/fs/write", handle: () => ({ data: true }) },
	{ method: "POST", path: "/api/experimental/fs/watch", handle: noContent },
	{ method: "DELETE", path: "/api/experimental/fs/watch", handle: noContent },
	{
		method: "POST",
		path: "/api/experimental/session/:sessionID/wait",
		handle: async (ctx, params, _url, _body, _request, response) => {
			await ctx.service.wait(params.sessionID);
			response.writeHead(204).end();
		},
	},
	{
		method: "GET",
		path: "/api/experimental/session/:sessionID/context/usage",
		handle: (ctx, _params, url) => ({ location: location(requestDirectory(ctx, url)), data: null }),
	},
	{
		method: "GET",
		path: "/api/experimental/session/:sessionID/export",
		handle: async (ctx, params) => ({ data: (await ctx.service.messages(params.sessionID)) ?? [] }),
	},
	{
		method: "GET",
		path: "/api/experimental/flag",
		handle: (ctx, _p, url) => ({
			location: location(url.searchParams.get("location[directory]") || ctx.options.cwd),
			data: {},
		}),
	},
	{
		method: "GET",
		path: "/api/experimental/media/:hash",
		handle: (_ctx, _p, _u, _b, _r, response) => {
			response.writeHead(404);
			response.end();
			return undefined;
		},
	},
	{ method: "POST", path: "/api/plugin/check", handle: () => ({ data: [] }) },
	{ method: "POST", path: "/api/plugin/update", handle: noContent },
	{ method: "GET", path: "/api/experimental/automation", handle: () => ({ data: [] }) },
	{ method: "GET", path: "/api/experimental/secret", handle: () => ({ data: [] }) },
	{ method: "PUT", path: "/api/experimental/secret", handle: () => ({ data: true }) },
	{ method: "DELETE", path: "/api/experimental/secret", handle: noContent },
	{ method: "GET", path: "/api/pty", handle: () => ({ data: [] }) },
	{ method: "POST", path: "/api/rpc/:rpcID/:method", handle: () => ({ data: null }) },
	{ method: "POST", path: "/api/worktree/refresh", handle: noContent },
	{
		method: "GET",
		path: "/api/experimental/session/:sessionID/terminal",
		handle: (ctx, _params, url) => ({ location: location(requestDirectory(ctx, url)), data: [] }),
	},
	{ method: "POST", path: "/api/experimental/session/:sessionID/terminal", handle: () => ({ data: null }) },
	{ method: "GET", path: "/api/experimental/session/:sessionID/log", handle: () => ({ data: [] }) },
	{ method: "GET", path: "/api/experimental/session/stats", handle: () => ({ data: null }) },
	{ method: "POST", path: "/api/experimental/generate/decisions", handle: () => ({ data: null }) },
	{ method: "GET", path: "/api/experimental/voice/models", handle: () => ({ location: location(""), data: [] }) },
	{
		method: "GET",
		path: "/api/fs/list",
		handle: (ctx, _params, url, _body, _request, response) => {
			const base = resolve(requestDirectory(ctx, url));
			const rawPath = url.searchParams.get("path");
			const target = !rawPath ? base : isAbsolute(rawPath) ? resolve(rawPath) : resolve(base, rawPath);
			try {
				if (existsSync(target) && statSync(target).isDirectory()) {
					return { location: location(base), data: fsEntries(base, target) };
				}
			} catch {
				// Unreadable directories (EPERM/EACCES) or broken symlinks fall through to 404.
			}
			response.writeHead(404, { "content-type": "application/json" });
			response.end(JSON.stringify({ _tag: "FileNotFoundError", message: `directory not readable: ${target}` }));
			return undefined;
		},
	},
	{
		method: "GET",
		path: "/api/fs/find",
		handle: (ctx, _params, url) => {
			const directory = requestDirectory(ctx, url);
			const query = url.searchParams.get("query") ?? "";
			return { location: location(directory), data: query ? findFiles(directory, query) : [] };
		},
	},
	{
		method: "GET",
		path: "/api/fs/read/*",
		handle: (ctx, _params, url, _body, _request, response) => {
			const raw = url.pathname.slice("/api/fs/read/".length);
			const decoded = decodeURIComponent(raw);
			// Relative paths are session-relative: resolve against the request location, not the daemon cwd.
			const base = resolve(requestDirectory(ctx, url));
			const target = isAbsolute(decoded) ? resolve(decoded) : resolve(base, decoded);
			if (!existsSync(target) || !statSync(target).isFile()) {
				response.writeHead(404, { "content-type": "application/json" });
				response.end(JSON.stringify({ _tag: "FileNotFoundError", path: target, message: "file not found" }));
				return undefined;
			}
			response.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
			const stream = createReadStream(target);
			stream.on("error", () => response.destroy());
			stream.pipe(response);
			return undefined;
		},
	},
];

export { readBody };
