/**
 * Background process management for `pi-service start|stop|restart|status|url`.
 * State lives in ~/.config/pi/service.state.json; logs go to ~/.config/pi/service.log.
 */
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, SERVICE_LOG_PATH, SERVICE_STATE_PATH, type ServiceOptions, serverUrls } from "./config.ts";
import { signedInUrl } from "./server.ts";

export interface ServiceState {
	pid: number;
	cwd: string;
	hostname: string;
	port: number;
	auth: boolean;
	startedAt: number;
}

export function readState(): ServiceState | undefined {
	try {
		return JSON.parse(readFileSync(SERVICE_STATE_PATH, "utf8")) as ServiceState;
	} catch {
		return undefined;
	}
}

export function writeState(state: ServiceState): void {
	try {
		mkdirSync(dirname(SERVICE_STATE_PATH), { recursive: true });
		writeFileSync(SERVICE_STATE_PATH, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
	} catch {
		// A read-only home only costs process tracking, not serving.
	}
}

export function removeState(pid: number): void {
	try {
		const current = readState();
		if (current?.pid === pid && existsSync(SERVICE_STATE_PATH)) rmSync(SERVICE_STATE_PATH);
	} catch {
		// Best effort cleanup.
	}
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function cmdline(pid: number): string[] | undefined {
	try {
		if (process.platform === "win32") {
			const result = spawnSync(
				"powershell",
				["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`],
				{ encoding: "utf8", timeout: 10000, windowsHide: true },
			);
			const out = result.stdout?.trim();
			return out ? [out] : undefined;
		}
		return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
	} catch {
		return undefined;
	}
}

/** True when the pid belongs to a pi-service entry point, not a recycled pid. */
const servicePidCache = new Map<number, boolean>();
function isServicePid(pid: number): boolean {
	const cached = servicePidCache.get(pid);
	if (cached !== undefined) return cached;
	const result = checkServicePid(pid);
	servicePidCache.set(pid, result);
	return result;
}

function checkServicePid(pid: number): boolean {
	const parts = cmdline(pid);
	if (!parts) return false;
	const joined = parts.join(" ");
	if (!joined.includes("index.ts")) return false;
	if (joined.includes("packages/service")) return true;
	const self = dirname(fileURLToPath(import.meta.url)).replace(/\\/g, "/").toLowerCase();
	const normalized = joined.replace(/\\/g, "/").toLowerCase();
	if (normalized.includes(self)) return true;
	// Relative invocation such as `bun src/index.ts serve` (cwd is not readable via /proc on Windows).
	if (/(^|[\s])src\/index\.ts(?=\s|$)/.test(normalized) || /packages\/service\/src\/index\.ts/.test(normalized)) return true;
	try {
		return readlinkSync(`/proc/${pid}/cwd`).endsWith("/packages/service");
	} catch {
		return false;
	}
}

function runningState(): ServiceState | undefined {
	const state = readState();
	if (!state) return undefined;
	if (!alive(state.pid) || !isServicePid(state.pid)) {
		removeState(state.pid);
		return undefined;
	}
	return state;
}

/** Finds the raw pid listening on a TCP port without filtering by command line. */
function rawListenerPid(port: number): number | undefined {
	if (process.platform === "win32") {
		const result = spawnSync("netstat", ["-ano", "-p", "TCP"], { encoding: "utf8", windowsHide: true });
		if (result.status !== 0) return undefined;
		for (const line of result.stdout.split("\n")) {
			if (!line.includes("LISTENING") || !new RegExp(`:${port}(?!\\d)`).test(line)) continue;
			const match = /(\d+)\s*$/.exec(line.trim());
			if (match) return Number(match[1]);
		}
		return undefined;
	}
	const result = spawnSync("ss", ["-ltnp"], { encoding: "utf8" });
	if (result.status !== 0) return undefined;
	for (const line of result.stdout.split("\n")) {
		if (!line.includes(`:${port} `)) continue;
		const match = /pid=(\d+)/.exec(line);
		if (match) return Number(match[1]);
	}
	return undefined;
}

/** Fallback lookup for instances started outside the daemon (e.g. the old restart script). */
function listenerPid(port: number): number | undefined {
	const pid = rawListenerPid(port);
	return pid !== undefined && isServicePid(pid) ? pid : undefined;
}

async function probe(options: ServiceOptions, timeoutMs = 800): Promise<boolean> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const headers: Record<string, string> = {};
		if (options.auth) {
			headers.authorization = `Basic ${Buffer.from(`opencode:${options.password}`).toString("base64")}`;
		}
		const res = await fetch(`${serverUrls(options)[0]}/api/info`, { headers, signal: controller.signal });
		return res.status === 200 || res.status === 401;
	} catch {
		return false;
	} finally {
		clearTimeout(timer);
	}
}

async function fetchInfo(options: ServiceOptions, timeoutMs = 1500): Promise<{ pid?: number; paths?: { tmp?: string } } | undefined> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const headers: Record<string, string> = {};
		if (options.auth) {
			headers.authorization = `Basic ${Buffer.from(`opencode:${options.password}`).toString("base64")}`;
		}
		const res = await fetch(`${serverUrls(options)[0]}/api/info`, { headers, signal: controller.signal });
		if (!res.ok) return undefined;
		return (await res.json()) as { pid?: number; paths?: { tmp?: string } };
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

/** True when the process is a standalone `index.ts` server, not an interactive pi host embedding the extension. */
function isStandaloneServerProcess(pid: number): boolean {
	const parts = cmdline(pid);
	if (!parts) return false;
	const normalized = parts.join(" ").replace(/\\/g, "/");
	// A pi host launched with `-e .../src/extension/index.ts` also contains "index.ts" on its command line.
	if (normalized.includes("extension/index.ts") || normalized.includes("cli.js")) return false;
	return checkServicePid(pid) || /(?:^|\s)\S*(?:\/|^)src\/index\.ts(?=\s|$)/.test(normalized) || /(?:^|\s)index\.ts(?=\s|$)/.test(normalized);
}

function printRunning(options: ServiceOptions, state?: ServiceState, verb = "running"): void {
	console.log(`pi-service ${verb}${state ? ` (pid ${state.pid})` : ""}`);
	console.log(`  webui  ${signedInUrl(options)}`);
	console.log(`  api    ${serverUrls(options).join(" ")}`);
	console.log(`  cwd    ${options.cwd}`);
	console.log(`  log    ${SERVICE_LOG_PATH}`);
}

function hasFlagValue(args: string[], name: string): boolean {
	return args.some((arg) => arg === `--${name}` || arg.startsWith(`--${name}=`));
}

function hasFlag(args: string[], name: string): boolean {
	return args.includes(`--${name}`);
}

export async function startCommand(args: string[]): Promise<number> {
	const options = parseArgs(args);
	const existing = runningState();
	if (existing) {
		const existingOptions: ServiceOptions = {
			...options,
			hostname: existing.hostname,
			port: existing.port,
			cwd: existing.cwd,
			auth: existing.auth,
		};
		if (await probe(existingOptions)) {
			const portConflict = hasFlagValue(args, "port") && options.port !== existing.port;
			const hostConflict = hasFlagValue(args, "hostname") && options.hostname !== existing.hostname;
			if (portConflict || hostConflict) {
				console.error(
					`pi-service is already running on ${existing.hostname}:${existing.port} (pid ${existing.pid}); run 'pi-service restart' with the new options to change them`,
				);
				return 1;
			}
			console.log(`pi-service is already running (pid ${existing.pid}) — ${signedInUrl(existingOptions)}`);
			return 0;
		}
	}
	if (await probe(options)) {
		console.log(
			`port ${options.hostname}:${options.port} is already answering — an external pi-service is running there`,
		);
		return 1;
	}
	const script = resolve(process.argv[1] ?? "");
	mkdirSync(dirname(SERVICE_LOG_PATH), { recursive: true });
	const logFd = openSync(SERVICE_LOG_PATH, "a", 0o600);
	const child = spawn(process.execPath, [script, "serve", ...args], {
		detached: true,
		stdio: ["ignore", logFd, logFd],
		env: { ...process.env },
		windowsHide: true,
	});
	closeSync(logFd);
	child.unref();
	let exited = false;
	child.once("exit", () => {
		exited = true;
	});
	const deadline = Date.now() + 20_000;
	while (Date.now() < deadline) {
		if (await probe(options, 500)) {
			printRunning(options, readState(), "started");
			return 0;
		}
		if (exited) break;
		await new Promise((done) => setTimeout(done, 250));
	}
	console.error(`pi-service failed to start; see ${SERVICE_LOG_PATH}`);
	return 1;
}

export async function stopCommand(args: string[]): Promise<number> {
	const state = runningState();
	const options = parseArgs(args);
	let pid = state?.pid;
	if (!pid) {
		const candidate = rawListenerPid(options.port) ?? listenerPid(options.port);
		if (candidate && (await probe({ ...options, hostname: options.hostname === "0.0.0.0" ? "127.0.0.1" : options.hostname }))) {
			if (!isStandaloneServerProcess(candidate)) {
				// Embedded in an interactive pi process: never kill the host TUI, tell the user how to stop it.
				console.log(
					`pi-service is running inside pi process (pid ${candidate}) — stop it with '/service stop' inside that pi session`,
				);
				return 1;
			}
			pid = candidate;
		}
	}
	if (!pid) {
		console.log("pi-service is not running");
		return 0;
	}
	try {
		process.kill(pid, "SIGTERM");
	} catch {
		// Already gone.
	}
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline) {
		if (!alive(pid)) break;
		await new Promise((done) => setTimeout(done, 100));
	}
	if (alive(pid) && isServicePid(pid)) {
		// SIGKILL only as a last resort after graceful shutdown timed out.
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Already gone.
		}
	}
	removeState(pid);
	console.log(`pi-service stopped (pid ${pid})`);
	return 0;
}

export async function restartCommand(args: string[]): Promise<number> {
	const previous = runningState();
	const effective = [...args];
	if (previous && !hasFlagValue(args, "cwd")) effective.push("--cwd", previous.cwd);
	if (previous?.auth && !hasFlag(args, "auth") && !hasFlag(args, "no-auth")) effective.push("--auth");
	const stopCode = await stopCommand([]);
	if (stopCode !== 0) return stopCode;
	return startCommand(effective);
}

function pidCwd(pid: number): string | undefined {
	const parts = cmdline(pid) ?? [];
	for (let i = 0; i < parts.length - 1; i++) {
		if (parts[i] === "--cwd") return resolve(parts[i + 1]);
		if (parts[i].startsWith("--cwd=")) return resolve(parts[i].slice("--cwd=".length));
	}
	try {
		return readlinkSync(`/proc/${pid}/cwd`);
	} catch {
		return undefined;
	}
}

export async function statusCommand(args: string[]): Promise<number> {
	const state = runningState();
	const options = parseArgs(args);
	if (!state) {
		if (await probe(options)) {
			const info = await fetchInfo(options);
			const pid = info?.pid ?? listenerPid(options.port) ?? rawListenerPid(options.port);
			const cwd = info?.paths?.tmp ?? (pid ? (pidCwd(pid) ?? options.cwd) : options.cwd);
			printRunning(
				{ ...options, cwd },
				pid
					? { pid, cwd, hostname: options.hostname, port: options.port, auth: options.auth, startedAt: 0 }
					: undefined,
			);
			return 0;
		}
		console.log("pi-service is stopped");
		return 3;
	}
	printRunning({ ...options, hostname: state.hostname, port: state.port, cwd: state.cwd, auth: state.auth }, state);
	return 0;
}

export async function urlCommand(args: string[]): Promise<number> {
	const state = runningState();
	const options = parseArgs(args);
	if (!state && !(await probe(options))) {
		console.error("pi-service is not running");
		return 1;
	}
	const effective = state
		? { ...options, hostname: state.hostname, port: state.port, cwd: state.cwd, auth: state.auth }
		: options;
	console.log(signedInUrl(effective));
	return 0;
}

export function usage(): void {
	console.log(`usage:
  pi-service start [options]    start in the background
  pi-service stop               stop the background instance
  pi-service restart [options]  stop, then start again
  pi-service status             show whether it is running
  pi-service url                print the WebUI URL
  pi-service serve [options]    run in the foreground

options:
  --port <port> --hostname <addr> --cwd <dir> --auth --no-auth --password <pw>`);
}
