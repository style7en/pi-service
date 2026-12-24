import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { type Ctx, readBody, routes } from "./api.ts";
import type { ServiceOptions } from "./config.ts";
import { serverUrls } from "./config.ts";
import { makeEvent } from "./hub.ts";
import { Static } from "./static.ts";

const AUTH_USER = "opencode";

function decode64(value: string): string | undefined {
	try {
		return Buffer.from(value, "base64").toString("utf8");
	} catch {
		return undefined;
	}
}

/** OpenCode accepts HTTP Basic with the fixed user `opencode`, or `?auth_token=base64(user:password)`. */
export function authorized(request: IncomingMessage, url: URL, options: ServiceOptions): boolean {
	if (!options.auth) return true;
	const token = url.searchParams.get("auth_token");
	const candidate = token ? decode64(token) : undefined;
	const header = request.headers.authorization ?? "";
	const basic = header.startsWith("Basic ") ? decode64(header.slice(6)) : undefined;
	const supplied = candidate ?? basic;
	if (!supplied) return false;
	const separator = supplied.indexOf(":");
	if (separator === -1) return false;
	return supplied.slice(0, separator) === AUTH_USER && supplied.slice(separator + 1) === options.password;
}

function unauthorized(response: ServerResponse, request: IncomingMessage): void {
	const navigate = !request.headers["sec-fetch-mode"] || request.headers["sec-fetch-mode"] === "navigate";
	response.writeHead(401, {
		"content-type": "application/json",
		...(navigate ? { "www-authenticate": 'Basic realm="Secure Area"' } : {}),
	});
	response.end(JSON.stringify({ _tag: "UnauthorizedError", message: "Authentication required" }));
}

function json(response: ServerResponse, payload: unknown, status = 200): void {
	const body = JSON.stringify(payload ?? null);
	response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
	response.end(body);
}

function match(path: string, pattern: string): Record<string, string> | undefined {
	const parts = pattern.split("/").filter(Boolean);
	const actual = path.split("/").filter(Boolean);
	const wildcard = parts.at(-1) === "*";
	if (wildcard ? actual.length < parts.length : actual.length !== parts.length) return undefined;
	const params: Record<string, string> = {};
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i];
		if (part === "*") {
			params["*"] = actual.slice(i).join("/");
			return params;
		}
		if (part.startsWith(":")) {
			params[part.slice(1)] = decodeURIComponent(actual[i]);
			continue;
		}
		if (part !== actual[i]) return undefined;
	}
	return params;
}

export function createHttpServer(ctx: Ctx): Server {
	const staticFiles = new Static(ctx.options.webDir);

	const server = createServer((request, response) => {
		void handle(request, response);
	});

	async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
		const isApi = url.pathname === "/api" || url.pathname.startsWith("/api/");

		response.setHeader("access-control-allow-origin", request.headers.origin ?? "*");
		response.setHeader("access-control-allow-credentials", "true");
		response.setHeader("access-control-allow-headers", "authorization,content-type");
		if (request.method === "OPTIONS") {
			response.writeHead(204).end();
			return;
		}

		// The shell is served before authentication so a signed-out browser can show its connect screen.
		if (!isApi) {
			if (await staticFiles.handle(request, response, url)) return;
			json(response, { _tag: "NotFoundError", message: `no route for ${request.method} ${url.pathname}` }, 404);
			return;
		}

		if (!authorized(request, url, ctx.options)) {
			unauthorized(response, request);
			return;
		}

		if (url.pathname === "/api/event") {
			startEvents(request, response, ctx);
			return;
		}

		for (const route of routes) {
			if (route.method !== request.method) continue;
			const params = match(url.pathname, route.path);
			if (!params) continue;
			const body =
				request.method === "POST" || request.method === "PATCH" || request.method === "PUT"
					? await readBody(request)
					: {};
			try {
				const result = await route.handle(ctx, params, url, body, request, response);
				if (result !== undefined) json(response, result);
			} catch (error) {
				json(response, { _tag: "InternalError", message: String((error as Error)?.message ?? error) }, 500);
			}
			return;
		}
		json(response, { _tag: "NotFoundError", message: `no route for ${request.method} ${url.pathname}` }, 404);
	}

	return server;
}

/** `GET /api/event`: one long-lived SSE stream shared by every tab. */
function startEvents(request: IncomingMessage, response: ServerResponse, ctx: Ctx): void {
	response.writeHead(200, {
		"content-type": "text/event-stream",
		"cache-control": "no-cache, no-transform",
		connection: "keep-alive",
		"x-accel-buffering": "no",
	});
	response.write(
		`data: ${JSON.stringify({ id: `evt_${randomUUID()}`, type: "server.connected", data: { stream: randomUUID() } })}\n\n`,
	);
	const unsubscribe = ctx.service.hub.subscribe(response);
	const heartbeat = setInterval(() => response.write(": keep-alive\n\n"), 15000);
	const close = () => {
		clearInterval(heartbeat);
		unsubscribe();
	};
	request.on("close", close);
	response.on("close", close);
}

export function publishConnected(ctx: Ctx): void {
	ctx.service.hub.publish(makeEvent({ type: "server.connected", data: { stream: randomUUID() } }));
}

export function listen(server: Server, options: ServiceOptions): Promise<void> {
	return new Promise((resolveListen, reject) => {
		server.once("error", reject);
		server.listen(options.port, options.hostname, () => resolveListen());
	});
}

export function signedInUrl(options: ServiceOptions): string {
	if (!options.auth) return `${serverUrls(options)[0]}/`;
	const token = Buffer.from(`${AUTH_USER}:${options.password}`).toString("base64");
	return `${serverUrls(options)[0]}/?auth_token=${token}`;
}
