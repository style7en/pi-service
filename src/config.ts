import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, hostname, networkInterfaces } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Directory holding the service config, daemon state and log. */
export const SERVICE_DIR = join(homedir(), ".config", "pi");

/** Where the generated password and port are remembered, mirroring `~/.config/opencode/service.json`. */
export const SERVICE_CONFIG_PATH = join(SERVICE_DIR, "service.json");

/** PID/state of the background daemon started by `pi-service start`. */
export const SERVICE_STATE_PATH = join(SERVICE_DIR, "service.state.json");

/** Stdout/stderr of the background daemon. */
export const SERVICE_LOG_PATH = join(SERVICE_DIR, "service.log");

export interface ServiceOptions {
	hostname: string;
	port: number;
	password: string;
	/** Working directory sessions are created in when the client does not ask for one. */
	cwd: string;
	/** Pi's global config directory (auth.json, models.json). */
	agentDir: string;
	/** Optional override for where sessions are stored. */
	sessionDir?: string;
	/** Directory holding the built OpenCode web UI. */
	webDir: string;
	/** When false the API answers without credentials. */
	auth: boolean;
	/** Print the signed-in URL and exit without serving. */
	printUrl: boolean;
}

const HERE = dirname(fileURLToPath(import.meta.url));

export function defaultWebDir(): string {
	return resolve(HERE, "../web");
}

interface StoredConfig {
	hostname?: string;
	port?: number;
	password?: string;
}

function readStored(): StoredConfig {
	try {
		return JSON.parse(readFileSync(SERVICE_CONFIG_PATH, "utf8")) as StoredConfig;
	} catch {
		return {};
	}
}

/** Keeps a stable password/port across restarts, like `opencode service`. */
export function rememberConfig(config: Pick<ServiceOptions, "hostname" | "port" | "password">): void {
	try {
		mkdirSync(dirname(SERVICE_CONFIG_PATH), { recursive: true });
		writeFileSync(SERVICE_CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
	} catch {
		// A read-only home only costs the convenience of a stable password.
	}
}

function flag(argv: string[], name: string): string | undefined {
	const long = `--${name}`;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === long) return argv[i + 1];
		if (arg.startsWith(`${long}=`)) return arg.slice(long.length + 1);
	}
	return undefined;
}

function hasFlag(argv: string[], name: string): boolean {
	return argv.includes(`--${name}`);
}

export function parseArgs(argv: string[]): ServiceOptions {
	const stored = readStored();
	const hostnameValue = flag(argv, "hostname") ?? stored.hostname ?? "127.0.0.1";
	const portValue = flag(argv, "port") ?? flag(argv, "listen-port") ?? stored.port ?? 4097;
	const port = Number(portValue);
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error(`invalid port '${portValue}': expected an integer between 1 and 65535`);
	}
	const password = flag(argv, "password") ?? stored.password ?? randomBytes(24).toString("base64url");
	const cwd = flag(argv, "cwd") ?? process.cwd();
	const agentDir = flag(argv, "agent-dir") ?? join(homedir(), ".pi", "agent");
	const sessionDir = flag(argv, "session-dir");
	const webDir = flag(argv, "web-dir") ?? process.env.PI_SERVICE_WEB_DIR ?? defaultWebDir();
	// Authentication is off by default; pass --auth to require Basic credentials (--no-auth is still accepted).
	const auth = hasFlag(argv, "auth") && !hasFlag(argv, "no-auth");

	return {
		hostname: hostnameValue,
		port,
		password,
		cwd: resolve(cwd),
		agentDir: resolve(agentDir),
		sessionDir: sessionDir ? resolve(sessionDir) : undefined,
		webDir: resolve(webDir),
		auth,
		printUrl: hasFlag(argv, "print-url"),
	};
}

/** `http://127.0.0.1:4097` style URLs the UI can be opened with. */
export function serverUrls(options: ServiceOptions): string[] {
	const urls = new Set<string>();
	const hosts: string[] = [];
	if (options.hostname === "0.0.0.0" || options.hostname === "::") {
		hosts.push("127.0.0.1");
		for (const addresses of Object.values(networkInterfaces())) {
			for (const address of addresses ?? []) {
				if (address.family === "IPv4" && !address.internal) hosts.push(address.address);
			}
		}
	} else {
		hosts.push(options.hostname);
	}
	for (const host of hosts) urls.add(`http://${host}:${options.port}`);
	return [...urls];
}

export function machineHostname(): string {
	return hostname();
}

export function isExistingDir(path: string): boolean {
	return existsSync(path);
}
