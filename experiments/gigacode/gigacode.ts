#!/usr/bin/env -S node --import tsx

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import pino, { type Logger } from "pino";

// Keep daemon-only dependencies out of tsx's eager dynamic-import rewrite.
// The rewrite currently fails to parse this single-file client/server entrypoint;
// the native runtime import is still standard ESM and remains fully lazy.
const importKeyword = ["im", "port"].join("");
const importModule = new Function(
	"specifier",
	`return ${importKeyword}(specifier)`,
) as (specifier: string) => Promise<any>;

const HOST = "127.0.0.1";
const API_PORT = boundedPort("GIGACODE_PORT", 2468);
const RIVET_PORT = boundedPort("GIGACODE_RIVET_PORT", 2469);
if (RIVET_PORT === 6420) {
	throw new Error("GIGACODE_RIVET_PORT must not be 6420");
}
const API_ENDPOINT = `http://${HOST}:${API_PORT}`;
const RIVET_ENDPOINT = `http://${HOST}:${RIVET_PORT}`;
const INSPECTOR_URL =
	process.env.GIGACODE_INSPECTOR_URL ?? "http://localhost:43708/";
const STATE_DIR =
	process.env.GIGACODE_STATE_DIR ??
	join(homedir(), ".local", "state", "gigacode");
// Rivet's default ~/.rivetkit database is process-global across ports. Give the
// central Gigacode daemon an isolated, versioned engine database so unrelated
// local Rivet apps cannot hold its RocksDB lock and actors from an incompatible
// experiment generation cannot prevent new actors from scheduling.
process.env.RIVETKIT_STORAGE_PATH ??= join(STATE_DIR, "engine-v1");
const PID_FILE = join(STATE_DIR, "daemon.pid");
const LOG_FILE = join(STATE_DIR, "daemon.log");
const SESSION_METADATA_FILE = join(STATE_DIR, "sessions.json");
const SESSION_LOG_DIR = join(STATE_DIR, "session-logs");
const ACTOR_NAME = "vm";
const RUNNER_NAME = "default";
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_SESSIONS = 1_000;
const MAX_EVENTS = 4_096;
const MAX_SESSION_ENV_ENTRIES = 128;
const MAX_SESSION_ENV_BYTES = 64 * 1024;
const MAX_PI_CONFIG_BYTES = 64 * 1024;
const VERSION = "0.0.1";
const HOST_MOUNT_PATH = "/host";
const DEFAULT_DIRECTORY = resolve(
	process.env.GIGACODE_WORKSPACE ?? process.cwd(),
);
const SHARED_DAEMON_ROOT = "/";
function localSandboxInstructions(directory: string) {
	return `
Gigacode is a local AgentOS sandbox API experiment, not a security boundary.
The host filesystem is mounted read-write at ${HOST_MOUNT_PATH}. The active
project is also mounted at ${directory} and is your working directory.

Use your normal shell and execution tools for commands; they execute inside the
local AgentOS VM, not Docker. To inspect or modify an arbitrary host path, use
${HOST_MOUNT_PATH} followed by its absolute host path. For example, the host
path /etc/hosts is available at ${HOST_MOUNT_PATH}/etc/hosts. Changes under
${HOST_MOUNT_PATH} affect the real host immediately, subject only to the daemon
user's normal operating-system permissions.
`.trim();
}

const harnesses = {
	claude: { label: "Claude Code" },
	codex: { label: "Codex" },
	pi: { label: "Pi" },
	opencode: { label: "OpenCode" },
} as const;
type Harness = keyof typeof harnesses;

const HOST_CREDENTIAL_ENV_NAMES = [
	"ANTHROPIC_API_KEY",
	"ANTHROPIC_AUTH_TOKEN",
	"ANTHROPIC_BASE_URL",
	"ANTHROPIC_MODEL",
	"CLAUDE_CODE_USE_BEDROCK",
	"CLAUDE_CODE_USE_VERTEX",
	"OPENAI_API_KEY",
	"OPENAI_BASE_URL",
	"CODEX_API_KEY",
	"AWS_REGION",
	"AWS_PROFILE",
	"AWS_ACCESS_KEY_ID",
	"AWS_SECRET_ACCESS_KEY",
	"AWS_SESSION_TOKEN",
] as const;

function hostCredentialEnvironment(): Record<string, string> {
	return Object.fromEntries(
		HOST_CREDENTIAL_ENV_NAMES.flatMap((name) => {
			const value = process.env[name];
			return value === undefined ? [] : [[name, value]];
		}),
	);
}

function hostCredentialMounts() {
	if (process.env.GIGACODE_SHARE_HOST_CREDENTIALS === "0") return [];
	const readOnly = process.env.GIGACODE_CREDENTIALS_READ_ONLY === "1";
	const candidates = [
		{
			hostPath:
				process.env.GIGACODE_CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"),
			guestPath: "/home/agentos/.claude",
		},
		{
			hostPath: process.env.GIGACODE_CODEX_HOME ?? join(homedir(), ".codex"),
			guestPath: "/home/agentos/.codex",
		},
		{
			hostPath: process.env.GIGACODE_PI_HOME ?? join(homedir(), ".pi"),
			guestPath: "/home/agentos/.pi",
		},
	];
	return candidates.flatMap(({ hostPath, guestPath }) => {
		if (!existsSync(hostPath)) return [];
		if (!statSync(hostPath).isDirectory()) {
			throw new Error(`host credential path is not a directory: ${hostPath}`);
		}
		return [
			{
				path: guestPath,
				plugin: {
					id: "host_dir",
					config: { hostPath, readOnly },
				},
				readOnly,
			},
		];
	});
}

function loopbackExemptPorts(): number[] {
	const raw = process.env.GIGACODE_LOOPBACK_EXEMPT_PORTS;
	if (!raw) return [];
	const ports = raw.split(",").map((entry) => {
		const port = Number(entry.trim());
		if (!Number.isInteger(port) || port < 1 || port > 65_535) {
			throw new Error(
				"GIGACODE_LOOPBACK_EXEMPT_PORTS must be a comma-separated list of ports",
			);
		}
		return port;
	});
	return [...new Set(ports)];
}

function networkPermission(): "allow" | "deny" | undefined {
	const value = process.env.GIGACODE_NETWORK_PERMISSION;
	if (value === undefined || value === "") return undefined;
	if (value === "allow" || value === "deny") return value;
	throw new Error('GIGACODE_NETWORK_PERMISSION must be "allow" or "deny"');
}

function sessionEnvironment(): Record<string, string> {
	const raw = process.env.GIGACODE_SESSION_ENV_JSON;
	if (!raw) return {};
	if (Buffer.byteLength(raw) > MAX_SESSION_ENV_BYTES) {
		throw new Error(
			`GIGACODE_SESSION_ENV_JSON exceeds ${MAX_SESSION_ENV_BYTES} bytes`,
		);
	}
	const value: unknown = JSON.parse(raw);
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("GIGACODE_SESSION_ENV_JSON must be a JSON object");
	}
	const entries = Object.entries(value);
	if (entries.length > MAX_SESSION_ENV_ENTRIES) {
		throw new Error(
			`GIGACODE_SESSION_ENV_JSON exceeds ${MAX_SESSION_ENV_ENTRIES} entries`,
		);
	}
	for (const [key, entry] of entries) {
		if (!key || typeof entry !== "string") {
			throw new Error(
				"GIGACODE_SESSION_ENV_JSON keys must be non-empty and values must be strings",
			);
		}
	}
	return Object.fromEntries(entries) as Record<string, string>;
}

const SESSION_ENV = {
	HOME: "/home/agentos",
	CLAUDE_CONFIG_DIR: "/home/agentos/.claude",
	CODEX_HOME: "/home/agentos/.codex",
	...hostCredentialEnvironment(),
	...sessionEnvironment(),
};
const NETWORK_PERMISSION = networkPermission();

function boundedPiConfig(name: string): string | undefined {
	const value = process.env[name];
	if (value === undefined || value === "") return undefined;
	if (Buffer.byteLength(value) > MAX_PI_CONFIG_BYTES) {
		throw new Error(`${name} exceeds ${MAX_PI_CONFIG_BYTES} bytes`);
	}
	return value;
}

const PI_API_KEY = boundedPiConfig("GIGACODE_PI_API_KEY");
const PI_BASE_URL = boundedPiConfig("GIGACODE_PI_BASE_URL");
const SESSION_LOG_LEVEL = process.env.GIGACODE_LOG_LEVEL ?? "info";

type SessionLog = {
	logger: Logger;
	destination: ReturnType<typeof pino.destination>;
};

const sessionLogs = new Map<string, SessionLog>();

function sessionLog(sessionId: string): SessionLog["logger"] {
	const existing = sessionLogs.get(sessionId);
	if (existing) return existing.logger;
	if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) {
		throw new Error(
			`session id cannot be used as a log filename: ${sessionId}`,
		);
	}
	if (sessionLogs.size >= MAX_SESSIONS) {
		throw new Error(
			`session logger limit reached (${MAX_SESSIONS}); delete a session or restart the daemon`,
		);
	}
	const destination = pino.destination({
		dest: join(SESSION_LOG_DIR, `${sessionId}.jsonl`),
		mkdir: true,
		sync: false,
	});
	const logger = pino(
		{
			level: SESSION_LOG_LEVEL,
			base: { service: "gigacode", sessionId },
		},
		destination,
	) as Logger;
	sessionLogs.set(sessionId, { logger, destination });
	return logger;
}

function closeSessionLog(sessionId: string): void {
	const entry = sessionLogs.get(sessionId);
	if (!entry) return;
	entry.logger.flush();
	entry.destination.end();
	sessionLogs.delete(sessionId);
}

function closeAllSessionLogs(): void {
	for (const sessionId of [...sessionLogs.keys()]) closeSessionLog(sessionId);
}

type GigacodeClient = any;
type GigacodeHandle = any;

type ActorRow = {
	actor_id: string;
	name: string;
	key: string;
	create_ts: number;
	destroy_ts?: number | null;
};
type SessionMeta = {
	id: string;
	directory: string;
	title: string;
	createdAt: number;
	updatedAt: number;
	harness?: Harness;
	actorSessionId?: string;
};
type OpenCodeMessage = {
	info: Record<string, unknown>;
	parts: Record<string, unknown>[];
};
type PermissionRecord = {
	id: string;
	sessionID: string;
	actorSessionId: string;
	description?: string;
	params: Record<string, unknown>;
};

class CompatState {
	readonly sessions = new Map<string, SessionMeta>();
	readonly messages = new Map<string, OpenCodeMessage[]>();
	readonly statuses = new Map<string, "idle" | "busy">();
	readonly permissions = new Map<string, PermissionRecord>();
	readonly deletedSessions = new Set<string>();
	readonly eventClients = new Map<
		ServerResponse,
		{ global: boolean; directory: string }
	>();
	readonly events: Array<{ id: number; payload: unknown }> = [];
	nextId = 1;

	emit(payload: unknown) {
		const item = { id: this.nextId++, payload };
		this.events.push(item);
		if (this.events.length > MAX_EVENTS) this.events.shift();
		const directory = this.eventDirectory(payload);
		for (const [client, subscription] of this.eventClients) {
			const data = subscription.global ? { directory, payload } : payload;
			client.write(`id: ${item.id}\ndata: ${JSON.stringify(data)}\n\n`);
		}
	}

	private eventDirectory(payload: unknown): string {
		if (!payload || typeof payload !== "object") return DEFAULT_DIRECTORY;
		const properties = (payload as { properties?: unknown }).properties;
		if (!properties || typeof properties !== "object") return DEFAULT_DIRECTORY;
		const record = properties as Record<string, unknown>;
		const info =
			record.info && typeof record.info === "object"
				? (record.info as Record<string, unknown>)
				: undefined;
		const sessionId =
			(typeof record.sessionID === "string" && record.sessionID) ||
			(typeof info?.sessionID === "string" && info.sessionID) ||
			(typeof info?.id === "string" && info.id);
		return sessionId
			? (this.sessions.get(sessionId)?.directory ?? DEFAULT_DIRECTORY)
			: DEFAULT_DIRECTORY;
	}
}

async function loadSessionMetadata(state: CompatState): Promise<void> {
	let raw: string;
	try {
		raw = await readFile(SESSION_METADATA_FILE, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	const value: unknown = JSON.parse(raw);
	if (!Array.isArray(value))
		throw new Error("Gigacode session metadata is not an array");
	for (const entry of value.slice(0, MAX_SESSIONS)) {
		if (!entry || typeof entry !== "object") continue;
		const meta = entry as Partial<SessionMeta>;
		if (
			typeof meta.id !== "string" ||
			typeof meta.directory !== "string" ||
			typeof meta.title !== "string" ||
			typeof meta.createdAt !== "number" ||
			typeof meta.updatedAt !== "number"
		)
			continue;
		state.sessions.set(meta.id, meta as SessionMeta);
		state.statuses.set(meta.id, "idle");
	}
}

async function saveSessionMetadata(state: CompatState): Promise<void> {
	await mkdir(STATE_DIR, { recursive: true });
	const temporary = `${SESSION_METADATA_FILE}.${process.pid}.tmp`;
	await writeFile(
		temporary,
		`${JSON.stringify([...state.sessions.values()], null, 2)}\n`,
		{ mode: 0o600 },
	);
	await rename(temporary, SESSION_METADATA_FILE);
}

function actorCreateInput(directory: string) {
	return {
		options: {
			additionalInstructions: localSandboxInstructions(directory),
			mounts: [
				{
					path: directory,
					plugin: {
						id: "host_dir",
						config: { hostPath: directory, readOnly: false },
					},
					readOnly: false,
				},
			],
		},
	};
}

function boundedPort(name: string, fallback: number): number {
	const raw = process.env[name];
	const value = raw === undefined ? fallback : Number(raw);
	if (!Number.isInteger(value) || value < 1 || value > 65_535) {
		throw new Error(`${name} must be an integer from 1 through 65535`);
	}
	return value;
}

function now() {
	return Date.now();
}

function id(prefix: string) {
	return `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
}

// OpenCode stores message and part updates in ID order. Its native IDs encode
// creation time in the first 12 hex characters, so random UUID-based IDs cause
// later SSE updates to be inserted at arbitrary positions in the TUI.
const OPENCODE_ID_LENGTH = 26;
let lastOpenCodeIdTimestamp = 0;
let openCodeIdCounter = 0;

function ascendingOpenCodeId(prefix: "msg" | "prt"): string {
	const timestamp = Date.now();
	if (timestamp !== lastOpenCodeIdTimestamp) {
		lastOpenCodeIdTimestamp = timestamp;
		openCodeIdCounter = 0;
	}
	openCodeIdCounter += 1;
	const encoded = BigInt(timestamp) * 0x1000n + BigInt(openCodeIdCounter);
	const timeBytes = Buffer.alloc(6);
	for (let index = 0; index < timeBytes.length; index += 1) {
		timeBytes[index] = Number((encoded >> BigInt(40 - 8 * index)) & 0xffn);
	}
	const alphabet =
		"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
	const random = randomBytes(OPENCODE_ID_LENGTH - 12);
	let suffix = "";
	for (const byte of random) suffix += alphabet[byte % alphabet.length];
	return `${prefix}_${timeBytes.toString("hex")}${suffix}`;
}

function isHarness(value: unknown): value is Harness {
	return typeof value === "string" && value in harnesses;
}

function json(res: ServerResponse, value: unknown, status = 200) {
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"access-control-allow-origin": "*",
		"access-control-allow-headers":
			"content-type,last-event-id,x-opencode-directory",
		"access-control-allow-methods": "GET,POST,PATCH,DELETE,OPTIONS",
	});
	res.end(JSON.stringify(value));
}

function errorJson(res: ServerResponse, status: number, message: string) {
	json(res, { name: "GigacodeError", data: { message } }, status);
}

async function readJson(
	req: IncomingMessage,
): Promise<Record<string, unknown>> {
	let size = 0;
	const chunks: Buffer[] = [];
	for await (const chunk of req) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		size += buffer.length;
		if (size > MAX_BODY_BYTES)
			throw new Error(`request body exceeds ${MAX_BODY_BYTES} bytes`);
		chunks.push(buffer);
	}
	if (chunks.length === 0) return {};
	const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("request body must be a JSON object");
	}
	return value as Record<string, unknown>;
}

function directoryFor(req: IncomingMessage, url: URL) {
	const requested =
		url.searchParams.get("directory") ??
		(typeof req.headers["x-opencode-directory"] === "string"
			? req.headers["x-opencode-directory"]
			: DEFAULT_DIRECTORY);
	return resolve(requested);
}

function providerPayload() {
	const all = Object.entries(harnesses).map(([name, entry]) => ({
		id: name,
		name: entry.label,
		env: [],
		models: {
			default: {
				id: "default",
				providerID: name,
				name: entry.label,
				family: name,
				status: "active",
				attachment: true,
				reasoning: true,
				temperature: false,
				tool_call: true,
				limit: { context: 1_000_000, output: 1_000_000 },
				options: {},
			},
		},
	}));
	return {
		all,
		providers: all,
		default: Object.fromEntries(
			Object.keys(harnesses).map((name) => [name, "default"]),
		),
		connected: Object.keys(harnesses),
	};
}

function sessionValue(meta: SessionMeta) {
	return {
		id: meta.id,
		slug: `gigacode-${meta.id.slice(0, 8)}`,
		version: VERSION,
		projectID: "gigacode-local",
		directory: meta.directory,
		title: meta.title,
		time: { created: meta.createdAt, updated: meta.updatedAt },
		...(meta.harness
			? { providerID: meta.harness, model: "default", agent: "build" }
			: {}),
	};
}

function assistantInfo(
	meta: SessionMeta,
	messageId: string,
	parentId: string,
	completed?: number,
) {
	return {
		id: messageId,
		sessionID: meta.id,
		role: "assistant",
		time: { created: now(), ...(completed ? { completed } : {}) },
		parentID: parentId,
		modelID: "default",
		providerID: meta.harness ?? "claude",
		mode: "build",
		agent: "build",
		path: { cwd: meta.directory, root: meta.directory },
		cost: 0,
		tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
		finish: "stop",
	};
}

async function listActors(): Promise<ActorRow[]> {
	const response = await fetch(
		`${RIVET_ENDPOINT}/actors?namespace=default&name=${encodeURIComponent(ACTOR_NAME)}`,
	);
	if (!response.ok)
		throw new Error(
			`Rivet actor list failed (${response.status}): ${await response.text()}`,
		);
	const body = (await response.json()) as { actors?: ActorRow[] };
	return (body.actors ?? [])
		.filter((actor) => !actor.destroy_ts)
		.slice(0, MAX_SESSIONS);
}

async function ensureRunnerReady(): Promise<void> {
	const datacentersResponse = await fetch(
		`${RIVET_ENDPOINT}/datacenters?namespace=default`,
	);
	if (!datacentersResponse.ok) {
		throw new Error(
			`Rivet datacenter list failed (${datacentersResponse.status}): ${await datacentersResponse.text()}`,
		);
	}
	const datacenters = (await datacentersResponse.json()) as {
		datacenters?: Array<{ name?: string }>;
	};
	const datacenter = datacenters.datacenters?.[0]?.name;
	if (!datacenter) throw new Error("Rivet engine returned no local datacenter");
	const configureResponse = await fetch(
		`${RIVET_ENDPOINT}/runner-configs/${RUNNER_NAME}?namespace=default`,
		{
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				datacenters: { [datacenter]: { normal: {} } },
			}),
		},
	);
	if (!configureResponse.ok) {
		throw new Error(
			`Rivet runner configuration failed (${configureResponse.status}): ${await configureResponse.text()}`,
		);
	}

	const deadline = Date.now() + 30_000;
	while (Date.now() < deadline) {
		const response = await fetch(
			`${RIVET_ENDPOINT}/envoys?namespace=default&name=${RUNNER_NAME}`,
		).catch((error) => {
			if (process.env.GIGACODE_DEBUG)
				console.error("waiting for Rivet runner", error);
			return undefined;
		});
		if (response?.ok) {
			const body = (await response.json()) as { envoys?: unknown[] };
			if ((body.envoys?.length ?? 0) > 0) return;
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error(`Rivet runner ${RUNNER_NAME} did not become ready`);
}

class RivetRuntime {
	#client?: GigacodeClient;
	#registry?: { shutdown(): Promise<void> };
	#ready = false;
	#started?: Promise<void>;

	start(): Promise<void> {
		this.#started ??= this.#initialize();
		return this.#started;
	}

	isReady(): boolean {
		return this.#ready;
	}

	async client(): Promise<GigacodeClient> {
		await this.start();
		if (!this.#client) throw new Error("Gigacode Rivet client is unavailable");
		return this.#client;
	}

	async shutdown(): Promise<void> {
		await this.#registry?.shutdown();
	}

	async #initialize(): Promise<void> {
		const [agentos, clientModule, claude, codex, opencode, pi] =
			await Promise.all([
				importModule("@rivet-dev/agentos"),
				importModule("@rivet-dev/agentos/client"),
				importModule("@agentos-software/claude-code"),
				importModule("@agentos-software/codex"),
				importModule("@agentos-software/opencode"),
				importModule("@agentos-software/pi"),
			]);
		const stableSoftwareDirectory = process.env.GIGACODE_SOFTWARE_DIR;
		const software = stableSoftwareDirectory
			? [
					"coreutils",
					"sed",
					"grep",
					"gawk",
					"findutils",
					"diffutils",
					"tar",
					"gzip",
					"claude-code",
					"codex-cli",
					"opencode",
					"pi",
				].map((name) => ({
					packagePath: join(stableSoftwareDirectory, `${name}.aospkg`),
				}))
			: [claude.default, codex.default, opencode.default, pi.default];
		const vm = agentos.agentOS({
			software,
			defaultSoftware: stableSoftwareDirectory ? false : undefined,
			loopbackExemptPorts: loopbackExemptPorts(),
			permissions: NETWORK_PERMISSION
				? { network: NETWORK_PERMISSION }
				: undefined,
			mounts: [
				{
					path: HOST_MOUNT_PATH,
					plugin: {
						id: "host_dir",
						config: {
							hostPath: "/",
							readOnly: false,
							runtimePathMapping: false,
						},
					},
					readOnly: false,
				},
				...hostCredentialMounts(),
			],
		});
		const registry = agentos.setup({
			use: { vm },
			startEngine: true,
			engineHost: HOST,
			enginePort: RIVET_PORT,
			shutdown: { disableSignalHandlers: true, gracePeriodMs: 30_000 },
		});
		this.#registry = registry;
		registry.start();
		const deadline = Date.now() + 15_000;
		while (Date.now() < deadline) {
			try {
				const response = await fetch(`${RIVET_ENDPOINT}/health`);
				if (response.ok) break;
			} catch (error) {
				if (process.env.GIGACODE_DEBUG)
					console.error("waiting for Rivet engine", error);
			}
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		const health = await fetch(`${RIVET_ENDPOINT}/health`).catch(
			() => undefined,
		);
		if (!health?.ok)
			throw new Error(`Rivet engine did not become ready at ${RIVET_ENDPOINT}`);
		await ensureRunnerReady();
		this.#client = clientModule.createClient({ endpoint: RIVET_ENDPOINT });
		this.#ready = true;
	}
}

async function syncSessions(state: CompatState, runtime: RivetRuntime) {
	if (!runtime.isReady()) return;
	const actors = await listActors();
	if (actors.length >= Math.floor(MAX_SESSIONS * 0.9)) {
		console.warn(
			`gigacode session count is near limit (${actors.length}/${MAX_SESSIONS})`,
		);
	}
	const active = new Set(actors.map((actor) => actor.actor_id));
	for (const actor of actors) {
		if (state.deletedSessions.has(actor.actor_id)) continue;
		if (!state.sessions.has(actor.actor_id)) {
			state.sessions.set(actor.actor_id, {
				id: actor.actor_id,
				directory: process.cwd(),
				title: `Gigacode session ${actor.actor_id.slice(0, 8)}`,
				createdAt: actor.create_ts,
				updatedAt: actor.create_ts,
			});
		}
	}
	for (const sessionId of state.sessions.keys()) {
		if (!active.has(sessionId)) {
			state.sessions.delete(sessionId);
			state.messages.delete(sessionId);
			state.statuses.delete(sessionId);
		}
	}
	for (const sessionId of state.deletedSessions) {
		if (!active.has(sessionId)) state.deletedSessions.delete(sessionId);
	}
}

function extractText(body: Record<string, unknown>) {
	const parts = Array.isArray(body.parts) ? body.parts : [];
	return parts
		.map((part) =>
			part &&
			typeof part === "object" &&
			typeof (part as { text?: unknown }).text === "string"
				? (part as { text: string }).text
				: "",
		)
		.filter(Boolean)
		.join("\n");
}

function selectedHarness(
	body: Record<string, unknown>,
	fallback?: Harness,
): Harness {
	const model =
		body.model && typeof body.model === "object"
			? (body.model as Record<string, unknown>)
			: {};
	const candidate = body.providerID ?? model.providerID ?? body.agent;
	if (isHarness(candidate)) return candidate;
	return fallback ?? "claude";
}

async function preparePiSession(handle: GigacodeHandle): Promise<void> {
	const agentDir = "/home/agentos/.pi/agent";
	await handle.mkdir(agentDir);

	if (PI_API_KEY || PI_BASE_URL) {
		await handle.writeFile(
			`${agentDir}/models.json`,
			`${JSON.stringify({
				providers: {
					anthropic: {
						...(PI_BASE_URL ? { baseUrl: PI_BASE_URL } : {}),
						...(PI_API_KEY ? { apiKey: PI_API_KEY } : {}),
					},
				},
			})}\n`,
		);
	}
}

async function runPrompt(
	state: CompatState,
	client: GigacodeClient,
	meta: SessionMeta,
	body: Record<string, unknown>,
) {
	const text = extractText(body);
	if (!text) throw new Error("prompt must contain at least one text part");
	const harness = selectedHarness(body, meta.harness);
	if (meta.harness && meta.harness !== harness) {
		throw new Error("change the harness by creating a new Gigacode session");
	}
	meta.harness = harness;
	meta.updatedAt = now();
	const handle = client.vm.getForId(meta.id);
	const log = sessionLog(meta.id);
	const promptStarted = performance.now();
	log.info({
		event: "prompt.received",
		harness,
		textBytes: Buffer.byteLength(text),
	});
	if (!meta.actorSessionId) {
		if (harness === "pi") {
			const started = performance.now();
			await preparePiSession(handle);
			log.info({
				event: "pi.configuration.prepared",
				durationMs: performance.now() - started,
			});
		}
		const listStarted = performance.now();
		const persisted = await handle.listPersistedSessions();
		log.info({
			event: "agentos.sessions.listed",
			durationMs: performance.now() - listStarted,
			count: persisted.length,
		});
		const existing = persisted[0];
		if (existing) {
			meta.actorSessionId = existing.sessionId;
			log.info({
				event: "agentos.session.reused",
				actorSessionId: meta.actorSessionId,
			});
		} else {
			const createStarted = performance.now();
			meta.actorSessionId = await handle.createSession(harness, {
				cwd: meta.directory,
				env: SESSION_ENV,
			});
			log.info({
				event: "agentos.session.created",
				durationMs: performance.now() - createStarted,
				actorSessionId: meta.actorSessionId,
			});
		}
		if (existing && isHarness(existing.agentType))
			meta.harness = existing.agentType;
	}

	const userId =
		typeof body.messageID === "string"
			? body.messageID
			: ascendingOpenCodeId("msg");
	const userPart = {
		id: ascendingOpenCodeId("prt"),
		sessionID: meta.id,
		messageID: userId,
		type: "text",
		text,
	};
	const user: OpenCodeMessage = {
		info: {
			id: userId,
			sessionID: meta.id,
			role: "user",
			time: { created: now() },
			agent: "build",
			model: { providerID: harness, modelID: "default" },
		},
		parts: [userPart],
	};
	const messages = state.messages.get(meta.id) ?? [];
	messages.push(user);
	state.messages.set(meta.id, messages);
	state.emit({
		type: "message.updated",
		properties: { info: user.info, sessionID: meta.id },
	});
	state.emit({ type: "message.part.updated", properties: { part: userPart } });
	state.statuses.set(meta.id, "busy");
	state.emit({
		type: "session.status",
		properties: { sessionID: meta.id, status: { type: "busy" } },
	});

	const assistantId = ascendingOpenCodeId("msg");
	const partId = ascendingOpenCodeId("prt");
	const connection = handle.connect();
	connection.on("permissionRequest", (payload: any) => {
		const request = payload.request;
		const permission: PermissionRecord = {
			id: request.permissionId,
			sessionID: meta.id,
			actorSessionId: meta.actorSessionId as string,
			description: request.description,
			params: request.params,
		};
		state.permissions.set(permission.id, permission);
		state.emit({
			type: "permission.asked",
			properties: {
				id: permission.id,
				sessionID: meta.id,
				permission: permission.description ?? "AgentOS permission",
				patterns: ["*"],
				metadata: permission.params,
				always: [],
			},
		});
	});

	try {
		const sendStarted = performance.now();
		log.info({
			event: "agentos.prompt.started",
			actorSessionId: meta.actorSessionId,
		});
		const result = await handle.sendPrompt(meta.actorSessionId, text);
		log.info({
			event: "agentos.prompt.completed",
			durationMs: performance.now() - sendStarted,
			responseBytes: Buffer.byteLength(result.text),
		});
		const completed = now();
		const info = assistantInfo(meta, assistantId, userId, completed);
		const part = {
			id: partId,
			sessionID: meta.id,
			messageID: assistantId,
			type: "text",
			text: result.text,
			time: { start: completed, end: completed },
		};
		const assistant = { info, parts: [part] };
		messages.push(assistant);
		state.emit({
			type: "message.updated",
			properties: { info, sessionID: meta.id },
		});
		state.emit({
			type: "message.part.updated",
			properties: { part, delta: result.text },
		});
		log.info({
			event: "prompt.completed",
			durationMs: performance.now() - promptStarted,
			messageId: assistantId,
		});
		return assistant;
	} catch (error) {
		log.error(
			{
				event: "prompt.failed",
				durationMs: performance.now() - promptStarted,
				err: error,
			},
			"Gigacode prompt failed",
		);
		throw error;
	} finally {
		state.statuses.set(meta.id, "idle");
		state.emit({
			type: "session.status",
			properties: { sessionID: meta.id, status: { type: "idle" } },
		});
		state.emit({ type: "session.idle", properties: { sessionID: meta.id } });
		log.info({
			event: "session.idle",
			durationMs: performance.now() - promptStarted,
		});
		const disposeStarted = performance.now();
		try {
			await connection.dispose();
			log.info({
				event: "agentos.connection.disposed",
				durationMs: performance.now() - disposeStarted,
			});
		} catch (error) {
			log.error(
				{ event: "agentos.connection.dispose_failed", err: error },
				"AgentOS connection disposal failed",
			);
			// biome-ignore lint/correctness/noUnsafeFinally: connection disposal failures must propagate instead of being silently dropped.
			throw error;
		}
	}
}

async function runShellCommand(
	state: CompatState,
	client: GigacodeClient,
	meta: SessionMeta,
	body: Record<string, unknown>,
) {
	if (typeof body.command !== "string" || !body.command.trim()) {
		throw new Error("shell command must be a non-empty string");
	}
	if (typeof body.agent !== "string" || !body.agent) {
		throw new Error("shell agent must be a non-empty string");
	}
	const harness = selectedHarness(body, meta.harness);
	if (meta.harness && meta.harness !== harness) {
		throw new Error("change the harness by creating a new Gigacode session");
	}
	meta.harness = harness;
	meta.updatedAt = now();

	const command = body.command;
	const started = now();
	const userId =
		typeof body.messageID === "string"
			? body.messageID
			: ascendingOpenCodeId("msg");
	const userPart = {
		id: ascendingOpenCodeId("prt"),
		sessionID: meta.id,
		messageID: userId,
		type: "text",
		text: "The following tool was executed by the user",
		synthetic: true,
	};
	const user: OpenCodeMessage = {
		info: {
			id: userId,
			sessionID: meta.id,
			role: "user",
			time: { created: started },
			agent: body.agent,
			model: { providerID: harness, modelID: "default" },
		},
		parts: [userPart],
	};

	const assistantId = ascendingOpenCodeId("msg");
	const info = assistantInfo(meta, assistantId, userId) as Record<
		string,
		unknown
	>;
	delete info.finish;
	const toolPart: Record<string, unknown> = {
		id: ascendingOpenCodeId("prt"),
		sessionID: meta.id,
		messageID: assistantId,
		type: "tool",
		tool: "bash",
		callID: id("call"),
		state: {
			status: "running",
			time: { start: started },
			input: { command },
		},
	};
	const assistant: OpenCodeMessage = { info, parts: [toolPart] };
	const messages = state.messages.get(meta.id) ?? [];
	messages.push(user, assistant);
	state.messages.set(meta.id, messages);
	state.emit({
		type: "message.updated",
		properties: { info: user.info, sessionID: meta.id },
	});
	state.emit({ type: "message.part.updated", properties: { part: userPart } });
	state.emit({
		type: "message.updated",
		properties: { info, sessionID: meta.id },
	});
	state.emit({
		type: "message.part.updated",
		properties: { part: toolPart },
	});

	const log = sessionLog(meta.id);
	const executionStarted = performance.now();
	log.info({
		event: "agentos.shell.started",
		commandBytes: Buffer.byteLength(command),
	});
	try {
		const result = await client.vm.getForId(meta.id).exec(command, {
			cwd: meta.directory,
			env: SESSION_ENV,
		});
		const completed = now();
		const output = `${result.stdout}${result.stderr}`;
		info.time = { created: started, completed };
		info.finish = "stop";
		toolPart.state = {
			status: "completed",
			time: { start: started, end: completed },
			input: { command },
			title: "",
			metadata: { output, exitCode: result.exitCode },
			output,
		};
		state.emit({
			type: "message.updated",
			properties: { info, sessionID: meta.id },
		});
		state.emit({
			type: "message.part.updated",
			properties: { part: toolPart },
		});
		log.info({
			event: "agentos.shell.completed",
			durationMs: performance.now() - executionStarted,
			exitCode: result.exitCode,
			outputBytes: Buffer.byteLength(output),
		});
		return assistant;
	} catch (error) {
		const completed = now();
		info.time = { created: started, completed };
		info.finish = "error";
		toolPart.state = {
			status: "error",
			time: { start: started, end: completed },
			input: { command },
			error: error instanceof Error ? error.message : String(error),
		};
		state.emit({
			type: "message.updated",
			properties: { info, sessionID: meta.id },
		});
		state.emit({
			type: "message.part.updated",
			properties: { part: toolPart },
		});
		log.error(
			{
				event: "agentos.shell.failed",
				durationMs: performance.now() - executionStarted,
				err: error,
			},
			"Gigacode shell command failed",
		);
		throw error;
	}
}

async function destroyActor(actorId: string) {
	const response = await fetch(
		`${RIVET_ENDPOINT}/actors/${encodeURIComponent(actorId)}?namespace=default`,
		{ method: "DELETE", signal: AbortSignal.timeout(5_000) },
	);
	if (!response.ok)
		throw new Error(
			`Rivet actor delete failed (${response.status}): ${await response.text()}`,
		);
}

function openUrl(url: string) {
	const [command, args] =
		process.platform === "darwin"
			? ["open", [url]]
			: process.platform === "win32"
				? ["cmd", ["/c", "start", "", url]]
				: ["xdg-open", [url]];
	const child = spawn(command, args, { detached: true, stdio: "ignore" });
	child.unref();
}

function debuggerUrl(actorId?: string) {
	const url = new URL(INSPECTOR_URL);
	url.searchParams.set("u", RIVET_ENDPOINT);
	if (actorId) url.searchParams.set("actorId", actorId);
	return url.toString();
}

async function serveCompat(state: CompatState, runtime: RivetRuntime) {
	const server = createServer(async (req, res) => {
		try {
			if (!req.url || !req.method)
				return errorJson(res, 400, "invalid request");
			if (req.method === "OPTIONS") return json(res, true);
			const url = new URL(req.url, API_ENDPOINT);
			const path = url.pathname.replace(/^\/opencode(?=\/|$)/, "") || "/";

			if (
				(path === "/global/health" || path === "/health") &&
				req.method === "GET"
			) {
				return json(res, {
					healthy: true,
					version: VERSION,
					rivetEndpoint: RIVET_ENDPOINT,
					workspaceRoot: SHARED_DAEMON_ROOT,
					rivetReady: runtime.isReady(),
					hostMountPath: HOST_MOUNT_PATH,
				});
			}
			if (path === "/event" || path === "/global/event") {
				res.writeHead(200, {
					"content-type": "text/event-stream",
					"cache-control": "no-cache",
					connection: "keep-alive",
					"access-control-allow-origin": "*",
				});
				const global = path === "/global/event";
				const directory = directoryFor(req, url);
				state.eventClients.set(res, { global, directory });
				const connected = {
					type: "server.connected",
					properties: {},
				};
				res.write(
					`data: ${JSON.stringify(
						global ? { directory, payload: connected } : connected,
					)}\n\n`,
				);
				const heartbeat = setInterval(
					() => res.write(": heartbeat\n\n"),
					15_000,
				);
				req.on("close", () => {
					clearInterval(heartbeat);
					state.eventClients.delete(res);
				});
				return;
			}
			if (path === "/provider" || path === "/config/providers")
				return json(res, providerPayload());
			if (path === "/provider/auth")
				return json(
					res,
					Object.fromEntries(Object.keys(harnesses).map((name) => [name, []])),
				);
			if (path === "/agent") {
				return json(res, [
					{
						name: "build",
						description: "AgentOS coding harness",
						mode: "primary",
						native: false,
						permission: [],
						options: {},
					},
				]);
			}
			if (path === "/command") return json(res, []);
			if (
				(path === "/config" || path === "/global/config") &&
				req.method === "GET"
			) {
				return json(res, {
					mcp: {},
					agent: {},
					provider: {},
					command: {},
					model: "claude/default",
					username: process.env.USER ?? "gigacode",
				});
			}
			if (
				(path === "/config" || path === "/global/config") &&
				req.method === "PATCH"
			)
				return json(res, await readJson(req));
			if (path === "/path") {
				const directory = directoryFor(req, url);
				return json(res, {
					home: homedir(),
					state: STATE_DIR,
					config: STATE_DIR,
					worktree: directory,
					directory,
				});
			}
			if (path === "/vcs") return json(res, { branch: "main" });
			if (path === "/project" || path === "/project/current") {
				const directory = directoryFor(req, url);
				const project = {
					id: "gigacode-local",
					worktree: directory,
					vcs: "git",
					name: "gigacode",
					time: { created: now(), updated: now() },
				};
				return json(
					res,
					path === "/project" && req.method === "GET" ? [project] : project,
				);
			}

			if (path === "/session" && req.method === "GET") {
				await syncSessions(state, runtime);
				return json(res, [...state.sessions.values()].map(sessionValue));
			}
			if (path === "/session" && req.method === "POST") {
				await syncSessions(state, runtime);
				if (state.sessions.size >= MAX_SESSIONS)
					throw new Error(
						`session limit reached (${MAX_SESSIONS}); delete a session before creating another`,
					);
				const body = await readJson(req);
				const directory = directoryFor(req, url);
				const client = await runtime.client();
				const actorStarted = performance.now();
				const handle = await client.vm.create(id("gigacode"), {
					input: actorCreateInput(directory),
				});
				const actorId = await handle.resolve();
				const actorDurationMs = performance.now() - actorStarted;
				const timestamp = now();
				const meta: SessionMeta = {
					id: actorId,
					directory,
					title:
						typeof body.title === "string"
							? body.title
							: `New session - ${new Date(timestamp).toISOString()}`,
					createdAt: timestamp,
					updatedAt: timestamp,
				};
				state.sessions.set(actorId, meta);
				state.statuses.set(actorId, "idle");
				await saveSessionMetadata(state);
				const log = sessionLog(actorId);
				log.info({
					event: "rivet.actor.resolved",
					durationMs: actorDurationMs,
				});
				log.info({ event: "session.created" });
				state.emit({
					type: "session.created",
					properties: { info: sessionValue(meta) },
				});
				return json(res, sessionValue(meta));
			}
			if (path === "/session/status") {
				return json(
					res,
					Object.fromEntries(
						[...state.statuses].map(([key, value]) => [key, { type: value }]),
					),
				);
			}

			const sessionMatch = path.match(/^\/session\/([^/]+)(.*)$/);
			if (sessionMatch) {
				const sessionId = decodeURIComponent(sessionMatch[1] as string);
				const suffix = sessionMatch[2] as string;
				await syncSessions(state, runtime);
				const meta = state.sessions.get(sessionId);
				if (!meta) return errorJson(res, 404, "session not found");
				if (suffix === "" && req.method === "GET")
					return json(res, sessionValue(meta));
				if (suffix === "" && req.method === "PATCH") {
					const body = await readJson(req);
					if (typeof body.title === "string") meta.title = body.title;
					meta.updatedAt = now();
					await saveSessionMetadata(state);
					state.emit({
						type: "session.updated",
						properties: { info: sessionValue(meta) },
					});
					return json(res, sessionValue(meta));
				}
				if (suffix === "" && req.method === "DELETE") {
					state.deletedSessions.add(sessionId);
					state.sessions.delete(sessionId);
					state.messages.delete(sessionId);
					await saveSessionMetadata(state);
					state.emit({
						type: "session.deleted",
						properties: { info: sessionValue(meta) },
					});
					sessionLog(sessionId).info({ event: "session.deleted" });
					closeSessionLog(sessionId);
					void destroyActor(sessionId).catch((error) => {
						console.error(
							`Rivet actor cleanup did not complete for ${sessionId}`,
							error,
						);
					});
					return json(res, true);
				}
				if (suffix === "/message" && req.method === "GET")
					return json(res, state.messages.get(sessionId) ?? []);
				const messageMatch = suffix.match(/^\/message\/([^/]+)$/);
				if (messageMatch && req.method === "GET") {
					const messageId = decodeURIComponent(messageMatch[1] as string);
					const message = (state.messages.get(sessionId) ?? []).find(
						(item) => item.info.id === messageId,
					);
					return message
						? json(res, message)
						: errorJson(res, 404, "message not found");
				}
				if (suffix === "/init" && req.method === "POST") {
					const body = await readJson(req);
					const harness = selectedHarness(body, meta.harness);
					if (meta.harness && meta.harness !== harness) {
						return errorJson(
							res,
							400,
							"change the harness by creating a new Gigacode session",
						);
					}
					meta.harness = harness;
					return json(res, true);
				}
				if (
					(suffix === "/message" || suffix === "/prompt_async") &&
					req.method === "POST"
				) {
					const body = await readJson(req);
					const client = await runtime.client();
					const promise = runPrompt(state, client, meta, body).catch(
						(error) => {
							console.error("gigacode prompt failed", error);
							state.emit({
								type: "session.error",
								properties: { sessionID: sessionId, error: String(error) },
							});
						},
					);
					if (suffix === "/prompt_async") {
						void promise;
						return json(res, true);
					}
					const result = await promise;
					if (!result) return errorJson(res, 500, "prompt failed");
					return json(res, result);
				}
				if (suffix === "/shell" && req.method === "POST") {
					const body = await readJson(req);
					const client = await runtime.client();
					const message = await runShellCommand(state, client, meta, body);
					return json(res, message.info);
				}
				if (suffix === "/abort" && req.method === "POST") {
					const client = await runtime.client();
					if (meta.actorSessionId)
						await client.vm
							.getForId(sessionId)
							.closeSession(meta.actorSessionId);
					meta.actorSessionId = undefined;
					state.statuses.set(sessionId, "idle");
					return json(res, true);
				}
				if (["/children", "/diff", "/todo"].includes(suffix))
					return json(res, []);
				if (suffix === "/summarize" && req.method === "POST")
					return json(res, true);
			}

			if (path === "/permission")
				return json(
					res,
					[...state.permissions.values()].map((item) => ({
						id: item.id,
						sessionID: item.sessionID,
						permission: item.description ?? "AgentOS permission",
						patterns: ["*"],
						metadata: item.params,
						always: [],
					})),
				);
			const permissionMatch = path.match(/^\/permission\/([^/]+)\/reply$/);
			if (permissionMatch && req.method === "POST") {
				const permissionId = decodeURIComponent(permissionMatch[1] as string);
				const permission = state.permissions.get(permissionId);
				if (!permission) return errorJson(res, 404, "permission not found");
				const body = await readJson(req);
				const client = await runtime.client();
				const reply =
					body.reply === "always"
						? "always"
						: body.reply === "once"
							? "once"
							: "reject";
				await client.vm
					.getForId(permission.sessionID)
					.respondPermission(permission.actorSessionId, permission.id, reply);
				state.permissions.delete(permissionId);
				return json(res, true);
			}

			if (["/mcp", "/session/status"].includes(path)) return json(res, {});
			if (
				[
					"/lsp",
					"/formatter",
					"/skill",
					"/experimental/resource",
					"/question",
				].includes(path)
			)
				return json(res, []);
			if (
				path.startsWith("/tui/") ||
				path === "/global/dispose" ||
				path === "/instance/dispose"
			)
				return json(res, true);
			return errorJson(
				res,
				404,
				`unsupported OpenCode route: ${req.method} ${path}`,
			);
		} catch (error) {
			console.error("gigacode request failed", error);
			return errorJson(
				res,
				500,
				error instanceof Error ? error.message : String(error),
			);
		}
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(API_PORT, HOST, resolve);
	});
	return server;
}

async function writePid() {
	await mkdir(STATE_DIR, { recursive: true });
	await writeFile(PID_FILE, `${process.pid}\n`, { mode: 0o600 });
}

async function readPid(): Promise<number | undefined> {
	try {
		const value = Number((await readFile(PID_FILE, "utf8")).trim());
		return Number.isInteger(value) && value > 0 ? value : undefined;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

function processExists(pid: number) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ESRCH") return false;
		if (code === "EPERM") return true;
		throw error;
	}
}

type DaemonHealth = {
	healthy: true;
	version: string;
	rivetEndpoint: string;
	rivetReady?: boolean;
	workspaceRoot?: string;
};

async function daemonHealth(): Promise<DaemonHealth | undefined> {
	try {
		const response = await fetch(`${API_ENDPOINT}/global/health`, {
			signal: AbortSignal.timeout(1_000),
		});
		if (!response.ok) return undefined;
		return (await response.json()) as DaemonHealth;
	} catch (error) {
		if (process.env.GIGACODE_DEBUG)
			console.error("Gigacode health check failed", error);
		return undefined;
	}
}

async function healthy() {
	return Boolean(await daemonHealth());
}

async function startDaemon(detached: boolean) {
	const running = await daemonHealth();
	if (running) return;
	if (!detached) return runDaemon();
	await mkdir(STATE_DIR, { recursive: true });
	const log = await open(LOG_FILE, "a", 0o600);
	const script = process.argv[1];
	if (!script)
		throw new Error(
			"cannot autospawn Gigacode: entrypoint path is unavailable",
		);
	const child = spawn(
		process.execPath,
		[...process.execArgv, script, "daemon"],
		{
			detached: true,
			stdio: ["ignore", log.fd, log.fd],
			env: process.env,
		},
	);
	child.unref();
	await log.close();
	for (let attempt = 0; attempt < 600; attempt++) {
		if (await healthy()) return;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error(`Gigacode daemon did not become healthy; see ${LOG_FILE}`);
}

async function runDaemon() {
	if (await healthy())
		throw new Error(`Gigacode daemon is already running at ${API_ENDPOINT}`);
	await writePid();
	try {
		const state = new CompatState();
		await loadSessionMetadata(state);
		const runtime = new RivetRuntime();
		const server = await serveCompat(state, runtime);
		void runtime.start().catch((error) => {
			console.error("Gigacode Rivet runtime failed to initialize", error);
		});
		let shuttingDown = false;
		const exitCleanly = () => {
			if (shuttingDown) return;
			shuttingDown = true;
			closeAllSessionLogs();
			server.close();
			server.closeAllConnections();
			runtime
				.shutdown()
				.catch((error) => console.error("failed to stop RivetKit", error))
				.finally(() => process.exit(0));
		};
		process.once("SIGINT", exitCleanly);
		process.once("SIGTERM", exitCleanly);
		console.log(`Gigacode OpenCode API: ${API_ENDPOINT}`);
		console.log(`Gigacode Rivet engine: ${RIVET_ENDPOINT}`);
		console.warn(
			`Gigacode local sandbox has read-write host access at ${HOST_MOUNT_PATH}; this is not a security boundary.`,
		);
		await new Promise<void>((resolve) => server.once("close", resolve));
	} finally {
		await rm(PID_FILE, { force: true });
	}
}

async function stopDaemon() {
	const pid = await readPid();
	if (!pid || !processExists(pid)) {
		await rm(PID_FILE, { force: true });
		console.log("Gigacode daemon is not running");
		return;
	}
	process.kill(pid, "SIGTERM");
	for (let attempt = 0; attempt < 50 && processExists(pid); attempt++) {
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	console.log(`Stopped Gigacode daemon (${pid})`);
}

async function runClient(args: string[]) {
	await startDaemon(true);
	const attachUrl = `${API_ENDPOINT}/opencode`;
	const configured = process.env.GIGACODE_OPENCODE_BIN;
	const command = configured ?? "opencode";
	const opencodeArgs =
		args[0] === "run"
			? ["run", "--attach", attachUrl, ...args.slice(1)]
			: ["attach", attachUrl, ...args];
	const child = spawn(command, opencodeArgs, {
		stdio: "inherit",
	});
	const status = await new Promise<number | null>((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", resolve);
	}).catch(async (error: NodeJS.ErrnoException) => {
		if (!configured && error.code === "ENOENT") {
			const fallback = spawn("npx", ["--yes", "opencode-ai", ...opencodeArgs], {
				stdio: "inherit",
			});
			return await new Promise<number | null>((resolve, reject) => {
				fallback.once("error", reject);
				fallback.once("exit", resolve);
			});
		}
		throw error;
	});
	if (status !== 0) throw new Error(`OpenCode exited with status ${status}`);
}

async function runShell(args: string[]): Promise<number> {
	await startDaemon(true);
	for (let attempt = 0; attempt < 300; attempt++) {
		if ((await daemonHealth())?.rivetReady) break;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	if (!(await daemonHealth())?.rivetReady)
		throw new Error("Gigacode Rivet runtime did not become ready");
	const [{ createClient: createRivetClient }, { attachShell }] =
		await Promise.all([
			importModule("@rivet-dev/agentos/client"),
			importModule("@rivet-dev/agentos/node"),
		]);
	const client = createRivetClient({ endpoint: RIVET_ENDPOINT });
	const directory = process.cwd();
	const handle = await client.vm.create(id("gigacode-shell"), {
		input: actorCreateInput(directory),
	});
	const actorId = await handle.resolve();
	let connection: ReturnType<typeof handle.connect>;
	try {
		connection = handle.connect();
	} catch (error) {
		await destroyActor(actorId);
		throw error;
	}
	const guestArgs = args[0] === "--" ? args.slice(1) : args;
	const command = guestArgs[0] ?? "bash";
	const commandArgs =
		guestArgs.length > 0
			? guestArgs.slice(1)
			: ["--input-backend", "minimal", "-i"];
	let shellError: unknown;
	let exitCode: number | undefined;

	try {
		exitCode = await attachShell(connection, {
			command,
			args: commandArgs,
			cwd: directory,
			env: SESSION_ENV,
		});
	} catch (error) {
		shellError = error;
	}
	const cleanup = await Promise.allSettled([
		Promise.resolve().then(() => connection.dispose()),
		Promise.resolve().then(() => destroyActor(actorId)),
	]);
	const failures = cleanup.flatMap((result) =>
		result.status === "rejected" ? [result.reason] : [],
	);
	if (shellError !== undefined) {
		for (const failure of failures) {
			console.error("Gigacode shell cleanup failed", failure);
		}
		throw shellError;
	}
	if (failures.length > 0) throw failures[0];
	if (exitCode === undefined) {
		throw new Error("Gigacode shell exited without an exit code");
	}
	return exitCode;
}

function usage() {
	console.log(
		`Gigacode ${VERSION}\n\nUsage:\n  gigacode [OpenCode args...]\n  gigacode shell [command [args...]]\n  gigacode daemon [start|status|stop]\n  gigacode debugger [actorID]\n`,
	);
}

export async function main(argv = process.argv.slice(2)) {
	const [command, subcommand] = argv;
	if (command === "--help" || command === "-h" || command === "help")
		return usage();
	if (command === "--version" || command === "-V") return console.log(VERSION);
	if (command === "daemon") {
		if (subcommand === "start") return startDaemon(true);
		if (subcommand === "status") {
			let pid = await readPid();
			if (pid && !processExists(pid)) {
				await rm(PID_FILE, { force: true });
				pid = undefined;
			}
			console.log(
				JSON.stringify(
					{
						running: await healthy(),
						pid,
						apiEndpoint: API_ENDPOINT,
						rivetEndpoint: RIVET_ENDPOINT,
					},
					null,
					2,
				),
			);
			return;
		}
		if (subcommand === "stop") return stopDaemon();
		if (subcommand) throw new Error(`unknown daemon command: ${subcommand}`);
		return runDaemon();
	}
	if (command === "debugger") {
		await startDaemon(true);
		const url = debuggerUrl(subcommand);
		openUrl(url);
		console.log(url);
		return;
	}
	if (command === "shell") {
		process.exitCode = await runShell(argv.slice(1));
		return;
	}
	return runClient(argv);
}

if (import.meta.url === pathToFileURL(process.argv[1] as string).href) {
	main().catch((error) => {
		console.error(error instanceof Error ? error.message : error);
		process.exit(1);
	});
}
