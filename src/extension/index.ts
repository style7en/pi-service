/**
 * Pi extension hosting pi-service (the OpenCode-compatible HTTP API and web UI) inside the pi process.
 * `/service start|stop|status|url` controls it; session_start auto-starts it when the port is free.
 */

import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { parseArgs, type ServiceOptions } from "../config.ts";
import { createHttpServer, listen, signedInUrl } from "../server.ts";
import { Service } from "../service.ts";

const VERSION = (() => {
	try {
		return (
			JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../package.json"), "utf8")) as {
				version: string;
			}
		).version;
	} catch {
		return "0.0.0";
	}
})();

interface Running {
	service: Service;
	server: ReturnType<typeof createHttpServer>;
	options: ServiceOptions;
}

/** One service per pi process; module state is the registry. */
let running: Running | undefined;
/** In-flight start, so a second trigger joins it instead of racing a second listener. */
let starting: Promise<string> | undefined;
/** Set once the process is tearing down, so a start that finishes late stops again at once. */
let quitting = false;
/** False after the user stopped the service by hand, so it does not come back on the next session. */
let autoStart = true;

/** True when nothing answers on the port, i.e. an external instance is not squatting it. */
function portFree(options: ServiceOptions): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = connect({ host: options.hostname, port: options.port });
		const finish = (free: boolean) => {
			socket.destroy();
			resolve(free);
		};
		socket.setTimeout(1000);
		socket.once("connect", () => finish(false));
		socket.once("timeout", () => finish(true));
		socket.once("error", () => finish(true));
	});
}

async function start(cwd: string, port?: number): Promise<string> {
	if (running) return `pi-service already running — ${signedInUrl(running.options)}`;
	if (starting) return starting;
	starting = doStart(cwd, port).finally(() => {
		starting = undefined;
	});
	return starting;
}

async function doStart(cwd: string, port?: number): Promise<string> {
	// Bind loopback by default: extension sessions run without auth, so never expose them on LAN from stored daemon config.
	const options: ServiceOptions = { ...parseArgs([]), hostname: "127.0.0.1", cwd, ...(port !== undefined ? { port } : {}) };
	if (!(await portFree(options))) {
		return `port ${options.hostname}:${options.port} is already answering — an external pi-service is running there`;
	}
	const service = await Service.start(options);
	const server = createHttpServer({ service, options, started: Date.now(), version: VERSION });
	try {
		await listen(server, options);
		// Do not call rememberConfig here: a temporary extension port must not overwrite the daemon's stored port/hostname.
	} catch (error) {
		service.dispose();
		throw error;
	}
	// Never let the service keep a short-lived pi (e.g. `pi -p`) alive after its turn ends.
	server.unref();
	running = { service, server, options };
	if (quitting) {
		await stopNow();
		return "pi-service started and stopped again: the session was already shutting down";
	}
	return `pi-service ${VERSION} listening on ${options.hostname}:${options.port}\nwebui ${signedInUrl(options)}`;
}

/** Close the listener and any lingering connections; never hangs longer than a moment. */
async function closeServer(server: ReturnType<typeof createHttpServer>): Promise<void> {
	await new Promise<void>((resolve) => {
		server.close(() => resolve());
		server.closeAllConnections();
		setTimeout(resolve, 2000).unref();
	});
}

async function stopNow(): Promise<void> {
	if (!running) return;
	const { service, server } = running;
	running = undefined;
	service.dispose();
	await closeServer(server);
}

async function stop(): Promise<string> {
	autoStart = false;
	if (!running) return "pi-service is not running in this pi process";
	const port = running.options.port;
	await stopNow();
	return `pi-service stopped (was :${port})`;
}

function status(): string {
	if (!running) return "pi-service is not running in this pi process";
	return [
		`pi-service ${VERSION} running`,
		`api    ${signedInUrl(running.options).split("/?")[0]}`,
		`webui  ${signedInUrl(running.options)}`,
		`cwd    ${running.options.cwd}`,
		`agent  ${running.options.agentDir}`,
	].join("\n");
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("service", {
		description: "pi-service: start|stop|status|url the OpenCode-compatible HTTP service and web UI",
		handler: async (args, ctx) => {
			const [sub, extra] = args.trim().split(/\s+/);
			try {
				switch (sub || "status") {
				case "start": {
					let port: number | undefined;
					if (extra !== undefined) {
						const parsed = /^\d+$/.test(extra) ? Number(extra) : Number.NaN;
						if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
							ctx.ui.notify(`invalid port '${extra}': expected an integer between 1 and 65535`, "warning");
							break;
						}
						port = parsed;
					}
					ctx.ui.notify(await start(ctx.cwd, port), "info");
					break;
				}
					case "stop":
						ctx.ui.notify(await stop(), "info");
						break;
					case "url":
						ctx.ui.notify(
							running ? signedInUrl(running.options) : "pi-service is not running in this pi process",
							"info",
						);
						break;
					case "status":
						ctx.ui.notify(status(), "info");
						break;
					default:
						ctx.ui.notify("usage: /service start [port] | stop | status | url", "warning");
				}
			} catch (error) {
				ctx.ui.notify(`pi-service: ${String((error as Error)?.message ?? error)}`, "error");
			}
		},
	});

	// Pi's extension guidance: background resources start on session_start, not from the factory.
	pi.on("session_start", async (_event, ctx) => {
		if (!autoStart || running || starting) return;
		try {
			const message = await start(ctx.cwd);
			// Stay quiet when an external instance owns the port; that is the normal steady state.
			if (!message.startsWith("port")) ctx.ui.notify(message, "info");
		} catch (error) {
			ctx.ui.notify(`pi-service failed to start: ${String((error as Error)?.message ?? error)}`, "warning");
		}
	});

	// Only a real teardown stops the service; /new, /resume and /fork just swap the session runtime.
	pi.on("session_shutdown", async (event) => {
		if (event.reason !== "quit") return;
		quitting = true;
		await stopNow();
	});
}
