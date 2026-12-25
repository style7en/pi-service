#!/usr/bin/env bun
/**
 * `pi-service` exposes the Pi coding agent through OpenCode's HTTP protocol, so the OpenCode web UI
 * can drive Pi unchanged: same routes, same events, same Basic-auth scheme.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, rememberConfig, serverUrls } from "./config.ts";
import {
	removeState,
	restartCommand,
	startCommand,
	statusCommand,
	stopCommand,
	urlCommand,
	usage,
	writeState,
} from "./daemon.ts";
import { createHttpServer, listen, signedInUrl } from "./server.ts";
import { Service } from "./service.ts";

const here = dirname(fileURLToPath(import.meta.url));
const version = (() => {
	try {
		return (JSON.parse(readFileSync(join(here, "../package.json"), "utf8")) as { version: string }).version;
	} catch {
		return "0.1.0";
	}
})();

const COMMANDS = new Set(["start", "stop", "restart", "status", "url", "serve"]);
const rawArgs = process.argv.slice(2);
let command = "serve";
let args = rawArgs;
if (rawArgs[0] === "--help" || rawArgs[0] === "-h" || rawArgs[0] === "help") {
	usage();
	process.exit(0);
}
if (rawArgs[0] && !rawArgs[0].startsWith("-")) {
	if (!COMMANDS.has(rawArgs[0])) {
		console.error(`pi-service: unknown command '${rawArgs[0]}'`);
		usage();
		process.exit(2);
	}
	command = rawArgs[0];
	args = rawArgs.slice(1);
}

if (command === "start") process.exit(await startCommand(args));
if (command === "stop") process.exit(await stopCommand(args));
if (command === "restart") process.exit(await restartCommand(args));
if (command === "status") process.exit(await statusCommand(args));
if (command === "url") process.exit(await urlCommand(args));

const options = parseArgs(args);
const launchArgs = [...args];
let closing = false;

const service = await Service.start(options);
const server = createHttpServer({
	service,
	options,
	started: Date.now(),
	version,
	closing: () => closing,
	shutdown: (reason) => void shutdown(reason),
});

await listen(server, options);
rememberConfig({ hostname: options.hostname, port: options.port, password: options.password });
writeState({
	pid: process.pid,
	cwd: options.cwd,
	hostname: options.hostname,
	port: options.port,
	auth: options.auth,
	args: launchArgs,
	startedAt: Date.now(),
});

const url = signedInUrl(options);
if (options.printUrl) {
	process.stdout.write(`${url}\n`);
} else {
	console.log(`pi-service ${version} — OpenCode-compatible service for Pi`);
	for (const address of serverUrls(options)) console.log(`  api    ${address}`);
	console.log(`  webui  ${url}`);
	console.log(`  cwd    ${options.cwd}`);
	console.log(`  agent  ${options.agentDir}`);
	console.log(`  web    ${options.webDir}`);
}

/** Drains in-flight prompts and closes the connection; safe to call repeatedly. */
async function shutdown(signal: string): Promise<void> {
	if (closing) return;
	closing = true;
	void signal;
	// New connections are refused immediately; SSE streams are ended so browsers reconnect after the restart.
	const closed = new Promise<void>((resolveClosed) => server.close(() => resolveClosed()));
	service.hub.closeAll();
	// Let running turns finish before tearing down the agents.
	await service.drain().catch(() => undefined);
	service.dispose();
	removeState(process.pid);
	server.closeIdleConnections?.();
	const timer = setTimeout(() => process.exit(0), 2000);
	await Promise.race([closed, new Promise<void>((resolveTimeout) => setTimeout(resolveTimeout, 2000))]);
	clearTimeout(timer);
	process.exit(0);
}

process.on("exit", () => removeState(process.pid));
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
