import { createReadStream, existsSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";

const TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "application/javascript",
	".mjs": "application/javascript",
	".css": "text/css",
	".json": "application/json",
	".webmanifest": "application/manifest+json",
	".svg": "image/svg+xml",
	".png": "image/png",
	".ico": "image/x-icon",
	".woff2": "font/woff2",
	".woff": "font/woff",
	".ttf": "font/ttf",
	".wasm": "application/wasm",
	".txt": "text/plain; charset=utf-8",
	".webp": "image/webp",
};

const NO_CACHE = new Set(["index.html", "sw.js", "registerSW.js", "site.webmanifest"]);

export class Static {
	readonly root: string;

	constructor(root: string) {
		this.root = root;
	}

	private file(pathname: string): string | undefined {
		const key = decodeURIComponent(pathname).replace(/^\/+/, "");
		if (!key) return undefined;
		const target = resolve(this.root, key);
		if (!target.startsWith(this.root + sep) && target !== this.root) return undefined;
		if (!existsSync(target)) return undefined;
		try {
			return statSync(target).isFile() ? target : undefined;
		} catch {
			return undefined;
		}
	}

	/** Serves a built SPA: real files win, unknown GET paths fall back to index.html. */
	async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
		if (request.method !== "GET" && request.method !== "HEAD") return false;
		let target = this.file(url.pathname);
		const isAsset = url.pathname.startsWith("/_assets/");
		if (!target) {
			if (isAsset) {
				response.writeHead(404, { "cache-control": "no-store" });
				response.end();
				return true;
			}
			target = this.file("/index.html");
			if (!target) {
				response.writeHead(404, { "content-type": "text/plain" });
				response.end("OpenCode web UI assets are missing. Pass --web-dir <dir>.");
				return true;
			}
		}
		const name = target
			.slice(this.root.length + 1)
			.split(sep)
			.join("/");
		const immutable = name.startsWith("_assets/");
		response.writeHead(200, {
			"content-type": TYPES[extname(name)] ?? "application/octet-stream",
			"cache-control": NO_CACHE.has(name) || !immutable ? "no-cache" : "public, max-age=31536000, immutable",
			"x-content-type-options": "nosniff",
		});
		if (request.method === "HEAD") {
			response.end();
			return true;
		}
		const stream = createReadStream(target);
		stream.on("error", () => response.destroy());
		stream.pipe(response);
		return true;
	}
}

export function joinRoot(root: string, ...parts: string[]): string {
	return normalize(join(root, ...parts));
}
