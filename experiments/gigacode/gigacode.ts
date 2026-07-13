#!/usr/bin/env -S node --import tsx

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { type Dirent, existsSync, realpathSync, statSync } from "node:fs";
import {
	mkdir,
	open,
	readdir,
	readFile,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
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
const RIVET_STORAGE_PATH = resolve(
	process.env.RIVETKIT_STORAGE_PATH ?? join(STATE_DIR, "engine-v1"),
);
process.env.RIVETKIT_STORAGE_PATH = RIVET_STORAGE_PATH;
const PID_FILE = join(STATE_DIR, "daemon.pid");
const LOG_FILE = join(STATE_DIR, "daemon.log");
const LEGACY_SESSION_METADATA_FILE = join(STATE_DIR, "sessions.json");
const MESSAGE_STORE_FILE = join(STATE_DIR, "messages.json");
const MODEL_CACHE_FILE = join(STATE_DIR, "models.json");
const SESSION_LOG_DIR = join(STATE_DIR, "session-logs");
const COORDINATOR_NAME = "coordinator";
const COORDINATOR_KEY = "global";
const RUNNER_NAME = "default";
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_SESSIONS = 1_000;
const MAX_EVENTS = 4_096;
const MAX_PROMPT_QUEUE_PER_SESSION = boundedInteger(
	"GIGACODE_MAX_PROMPT_QUEUE_PER_SESSION",
	64,
);
const MAX_MESSAGES_PER_SESSION = boundedInteger(
	"GIGACODE_MAX_MESSAGES_PER_SESSION",
	10_000,
);
const MAX_MESSAGE_STORE_BYTES = boundedInteger(
	"GIGACODE_MAX_MESSAGE_STORE_BYTES",
	64 * 1024 * 1024,
);
const MAX_FS_FIND_SCAN = boundedInteger("GIGACODE_MAX_FS_FIND_SCAN", 50_000);
const MAX_FS_FIND_RESULTS = boundedInteger("GIGACODE_MAX_FS_FIND_RESULTS", 200);
const MAX_HARNESS_HANDOFF_BYTES = boundedInteger(
	"GIGACODE_MAX_HARNESS_HANDOFF_BYTES",
	64 * 1024,
);
const CANCEL_QUIESCE_TIMEOUT_MS = boundedInteger(
	"GIGACODE_CANCEL_QUIESCE_TIMEOUT_MS",
	30_000,
);
const STARTUP_TIMEOUT_MS = boundedInteger(
	"GIGACODE_STARTUP_TIMEOUT_MS",
	120_000,
);
const MAX_SESSION_ENV_ENTRIES = 128;
const MAX_SESSION_ENV_BYTES = 64 * 1024;
const MAX_PI_CONFIG_BYTES = 64 * 1024;
const MAX_MODEL_CACHE_BYTES = 1024 * 1024;
const VERSION = "0.0.1";
const WORKSPACE_MOUNT_PATH = "/workspace";
const DEFAULT_DIRECTORY = canonicalDirectory(
	process.env.GIGACODE_WORKSPACE ?? process.cwd(),
);
function localSandboxInstructions(directory: string) {
	return `
Gigacode is a local AgentOS VM experiment, not a security boundary.
The host project ${directory} is mounted read-write at ${WORKSPACE_MOUNT_PATH},
which is your working directory.

Use your normal shell and execution tools for commands; they execute inside the
local AgentOS VM, not Docker. Writes under ${WORKSPACE_MOUNT_PATH} affect the
real project immediately, subject to the daemon user's operating-system
permissions. Other host directories are not mounted into this VM.
`.trim();
}

function startupLog(message: string, startedAt?: number): void {
	const elapsed =
		startedAt === undefined
			? ""
			: ` (${Math.round(performance.now() - startedAt)} ms)`;
	console.log(`[gigacode] ${message}${elapsed}`);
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

type SessionMeta = {
	id: string;
	actorId?: string;
	directory: string;
	title: string;
	createdAt: number;
	updatedAt: number;
	harness?: Harness;
	model?: string;
	actorSessionId?: string;
	needsTranscriptHandoff?: boolean;
};
type OpenCodeMessage = {
	info: Record<string, unknown>;
	parts: Record<string, unknown>[];
};
type PromptJob = {
	body: Record<string, unknown>;
	text: string;
	harness: Harness;
	requestedModel: string;
	cancelled: boolean;
	started: boolean;
	user: OpenCodeMessage;
	assistant: OpenCodeMessage;
	cancelSignal: Promise<void>;
	cancel: () => void;
	resolve: (message: OpenCodeMessage) => void;
};
type PromptQueue = {
	jobs: PromptJob[];
	running: boolean;
};
type PermissionRecord = {
	id: string;
	sessionID: string;
	actorSessionId: string;
	messageID: string;
	createdAt: number;
	description?: string;
	params: Record<string, unknown>;
};
type AgentModel = {
	id: string;
	name: string;
	family?: string;
};
type AgentModelCatalog = {
	defaultModel: string;
	models: AgentModel[];
};
type ModelCache = {
	version: 1;
	updatedAt: number;
	providers: Partial<Record<Harness, AgentModelCatalog>>;
};

class CompatState {
	readonly sessions = new Map<string, SessionMeta>();
	readonly messages = new Map<string, OpenCodeMessage[]>();
	readonly statuses = new Map<string, "idle" | "busy">();
	readonly permissions = new Map<string, PermissionRecord>();
	readonly promptQueues = new Map<string, PromptQueue>();
	readonly cancellationBarriers = new Map<string, Promise<void>>();
	readonly activeShells = new Set<string>();
	readonly activeShellPids = new Map<string, number>();
	readonly eventClients = new Map<
		ServerResponse,
		{ global: boolean; directory: string }
	>();
	readonly events: Array<{ id: number; payload: unknown }> = [];
	messageSaveTail: Promise<void> = Promise.resolve();
	sessionSyncTail?: Promise<void>;
	sessionsInitialized = false;
	messagesLoaded = false;
	nextId = 1;

	emit(payload: unknown) {
		const eventId = this.nextId++;
		const identified =
			payload && typeof payload === "object" && !Array.isArray(payload)
				? { ...(payload as Record<string, unknown>), id: String(eventId) }
				: payload;
		const item = { id: eventId, payload: identified };
		this.events.push(item);
		if (this.events.length > MAX_EVENTS) this.events.shift();
		const directory = this.eventDirectory(identified);
		for (const [client, subscription] of this.eventClients) {
			if (!subscription.global && subscription.directory !== directory)
				continue;
			const data = subscription.global
				? { directory, payload: identified }
				: identified;
			client.write(`id: ${item.id}\ndata: ${JSON.stringify(data)}\n\n`);
		}
	}

	replay(
		client: ServerResponse,
		subscription: { global: boolean; directory: string },
		afterId: number,
	): void {
		for (const item of this.events) {
			if (item.id <= afterId) continue;
			const directory = this.eventDirectory(item.payload);
			if (!subscription.global && subscription.directory !== directory)
				continue;
			const data = subscription.global
				? { directory, payload: item.payload }
				: item.payload;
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

async function readLegacySessionMetadata(): Promise<SessionMeta[]> {
	let raw: string;
	try {
		raw = await readFile(LEGACY_SESSION_METADATA_FILE, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const value: unknown = JSON.parse(raw);
	if (!Array.isArray(value))
		throw new Error("Gigacode session metadata is not an array");
	const sessions: SessionMeta[] = [];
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
		sessions.push(meta as SessionMeta);
	}
	return sessions;
}

async function loadMessages(state: CompatState): Promise<void> {
	let raw: string;
	try {
		raw = await readFile(MESSAGE_STORE_FILE, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	if (Buffer.byteLength(raw) > MAX_MESSAGE_STORE_BYTES) {
		throw new Error(
			`Gigacode message store exceeds ${MAX_MESSAGE_STORE_BYTES} bytes; delete old sessions or raise GIGACODE_MAX_MESSAGE_STORE_BYTES`,
		);
	}
	const value: unknown = JSON.parse(raw);
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("Gigacode message store is not an object");
	}
	for (const [sessionId, messages] of Object.entries(value)) {
		if (!state.sessions.has(sessionId) || !Array.isArray(messages)) continue;
		state.messages.set(
			sessionId,
			messages
				.filter((message): message is OpenCodeMessage =>
					Boolean(
						message &&
							typeof message === "object" &&
							(message as OpenCodeMessage).info &&
							Array.isArray((message as OpenCodeMessage).parts),
					),
				)
				.slice(0, MAX_MESSAGES_PER_SESSION),
		);
	}
}

function saveMessages(state: CompatState): Promise<void> {
	const save = state.messageSaveTail.then(async () => {
		const raw = `${JSON.stringify(Object.fromEntries(state.messages), null, 2)}\n`;
		if (Buffer.byteLength(raw) > MAX_MESSAGE_STORE_BYTES) {
			throw new Error(
				`Gigacode message store would exceed ${MAX_MESSAGE_STORE_BYTES} bytes; delete old sessions or raise GIGACODE_MAX_MESSAGE_STORE_BYTES`,
			);
		}
		await mkdir(STATE_DIR, { recursive: true });
		const temporary = `${MESSAGE_STORE_FILE}.${process.pid}.tmp`;
		await writeFile(temporary, raw, { mode: 0o600 });
		await rename(temporary, MESSAGE_STORE_FILE);
	});
	state.messageSaveTail = save.catch(() => undefined);
	return save;
}

function actorCreateInput(directory: string) {
	return {
		options: {
			additionalInstructions: localSandboxInstructions(directory),
			mounts: [
				{
					path: WORKSPACE_MOUNT_PATH,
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

function canonicalDirectory(directory: string): string {
	const absolute = resolve(directory);
	const canonical = realpathSync(absolute);
	if (!statSync(canonical).isDirectory()) {
		throw new Error(`workspace is not a directory: ${canonical}`);
	}
	return canonical;
}

function workspaceKey(directory: string): string {
	return `cwd-${createHash("sha256").update(directory).digest("hex")}`;
}

function boundedPort(name: string, fallback: number): number {
	const raw = process.env[name];
	const value = raw === undefined ? fallback : Number(raw);
	if (!Number.isInteger(value) || value < 1 || value > 65_535) {
		throw new Error(`${name} must be an integer from 1 through 65535`);
	}
	return value;
}

function boundedInteger(name: string, fallback: number): number {
	const raw = process.env[name];
	const value = raw === undefined ? fallback : Number(raw);
	if (!Number.isSafeInteger(value) || value < 1) {
		throw new Error(`${name} must be a positive safe integer`);
	}
	return value;
}

function now() {
	return Date.now();
}

async function withinTimeout<T>(
	promise: Promise<T>,
	timeoutMs: number,
	label: string,
): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() =>
						reject(
							new Error(
								`${label} timed out after ${timeoutMs}ms; raise GIGACODE_CANCEL_QUIESCE_TIMEOUT_MS if this harness needs longer`,
							),
						),
					timeoutMs,
				);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

function id(prefix: string) {
	return `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
}

function runtimeActorId(meta: SessionMeta): string {
	return meta.actorId ?? meta.id;
}

function sessionFromCoordinatorRow(row: Record<string, unknown>): SessionMeta {
	if (
		typeof row.id !== "string" ||
		typeof row.actorId !== "string" ||
		typeof row.directory !== "string" ||
		typeof row.title !== "string" ||
		typeof row.createdAt !== "number" ||
		typeof row.updatedAt !== "number"
	) {
		throw new Error("Gigacode coordinator returned invalid session metadata");
	}
	return {
		id: row.id,
		actorId: row.actorId,
		directory: row.directory,
		title: row.title,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		...(isHarness(row.harness) ? { harness: row.harness } : {}),
		...(typeof row.model === "string" ? { model: row.model } : {}),
		...(typeof row.actorSessionId === "string"
			? { actorSessionId: row.actorSessionId }
			: {}),
		...(row.needsTranscriptHandoff ? { needsTranscriptHandoff: true } : {}),
	};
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

function noContent(res: ServerResponse) {
	res.writeHead(204, {
		"access-control-allow-origin": "*",
		"access-control-allow-headers":
			"content-type,last-event-id,x-opencode-directory",
		"access-control-allow-methods": "GET,POST,PATCH,DELETE,OPTIONS",
	});
	res.end();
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
		url.searchParams.get("location[directory]") ??
		url.searchParams.get("location.directory") ??
		(typeof req.headers["x-opencode-directory"] === "string"
			? req.headers["x-opencode-directory"]
			: DEFAULT_DIRECTORY);
	return canonicalDirectory(requested);
}

function providerPayload(cache?: ModelCache) {
	const all = Object.entries(harnesses).map(([name, entry]) => ({
		id: name,
		name: entry.label,
		source: "env",
		env: [],
		options: {},
		models: Object.fromEntries(
			(
				cache?.providers[name as Harness]?.models ?? [
					{ id: "default", name: entry.label },
				]
			).map((model) => [
				model.id,
				{
					id: model.id,
					providerID: name,
					name: model.name,
					family: model.family ?? name,
					status: "active",
					api: { id: model.id, url: "", npm: "@ai-sdk/openai-compatible" },
					capabilities: {
						temperature: false,
						reasoning: true,
						attachment: true,
						toolcall: true,
						input: {
							text: true,
							audio: false,
							image: true,
							video: false,
							pdf: true,
						},
						output: {
							text: true,
							audio: false,
							image: false,
							video: false,
							pdf: false,
						},
						interleaved: false,
					},
					cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
					attachment: true,
					reasoning: true,
					temperature: false,
					tool_call: true,
					limit: { context: 1_000_000, output: 1_000_000 },
					options: {},
					headers: {},
					release_date: "1970-01-01",
				},
			]),
		),
	}));
	return {
		all,
		providers: all,
		default: Object.fromEntries(
			Object.keys(harnesses).map((name) => [
				name,
				cache?.providers[name as Harness]?.defaultModel ?? "default",
			]),
		),
		connected: Object.keys(harnesses),
	};
}

function modelOptionValues(option: Record<string, unknown>): AgentModel[] {
	const legacy = Array.isArray(option.allowedValues)
		? option.allowedValues
		: [];
	const legacyModels = legacy.flatMap((value) => {
		if (!value || typeof value !== "object") return [];
		const record = value as Record<string, unknown>;
		if (typeof record.id !== "string") return [];
		return [
			{
				id: record.id,
				name: typeof record.label === "string" ? record.label : record.id,
			},
		];
	});
	if (legacyModels.length > 0) return legacyModels;

	const stable = Array.isArray(option.options) ? option.options : [];
	return stable.flatMap((value) => {
		if (!value || typeof value !== "object") return [];
		const record = value as Record<string, unknown>;
		if (typeof record.value === "string") {
			return [
				{
					id: record.value,
					name: typeof record.name === "string" ? record.name : record.value,
				},
			];
		}
		if (!Array.isArray(record.options)) return [];
		const family =
			typeof record.name === "string"
				? record.name
				: typeof record.group === "string"
					? record.group
					: undefined;
		return record.options.flatMap((nested) => {
			if (!nested || typeof nested !== "object") return [];
			const item = nested as Record<string, unknown>;
			if (typeof item.value !== "string") return [];
			return [
				{
					id: item.value,
					name: typeof item.name === "string" ? item.name : item.value,
					...(family ? { family } : {}),
				},
			];
		});
	});
}

function catalogFromConfigOptions(
	value: unknown,
): AgentModelCatalog | undefined {
	if (!Array.isArray(value)) return undefined;
	const option = value.find((entry) => {
		if (!entry || typeof entry !== "object") return false;
		const record = entry as Record<string, unknown>;
		return (
			record.category === "model" ||
			record.id === "model" ||
			record.id === "models"
		);
	}) as Record<string, unknown> | undefined;
	if (!option) return undefined;
	const models = modelOptionValues(option);
	const currentValue =
		typeof option.currentValue === "string" ? option.currentValue : undefined;
	if (models.length === 0 && currentValue) {
		models.push({ id: currentValue, name: currentValue });
	}
	if (models.length === 0) return undefined;
	const deduplicated = [
		...new Map(models.map((model) => [model.id, model])).values(),
	];
	return {
		models: deduplicated,
		defaultModel:
			currentValue && deduplicated.some((model) => model.id === currentValue)
				? currentValue
				: deduplicated[0].id,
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
			? {
					providerID: meta.harness,
					model: {
						id: meta.model ?? "default",
						providerID: meta.harness,
					},
					agent: "build",
				}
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
		modelID: meta.model ?? "default",
		providerID: meta.harness ?? "claude",
		mode: "build",
		agent: "build",
		path: { cwd: meta.directory, root: meta.directory },
		cost: 0,
		tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
		finish: "stop",
	};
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
	const configureDeadline = Date.now() + 30_000;
	while (true) {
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
		if (configureResponse.ok) break;
		const body = await configureResponse.text();
		const namespacePending =
			(configureResponse.status === 400 || configureResponse.status === 404) &&
			body.includes('"group":"namespace"') &&
			body.includes('"code":"not_found"');
		if (!namespacePending || Date.now() >= configureDeadline) {
			throw new Error(
				`Rivet runner configuration failed (${configureResponse.status}): ${body}`,
			);
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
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
	#coordinator?: GigacodeHandle;
	#connections = new Map<string, Promise<any>>();
	#actorTurnTails = new Map<string, Promise<void>>();
	#registry?: { shutdown(): Promise<void> };
	#ready = false;
	#started?: Promise<void>;
	#startupStage = "waiting to start RivetKit";

	start(): Promise<void> {
		this.#started ??= this.#initialize();
		return this.#started;
	}

	isReady(): boolean {
		return this.#ready;
	}

	startupStage(): string {
		return this.#startupStage;
	}

	#setStartupStage(stage: string, startedAt?: number): void {
		this.#startupStage = stage;
		startupLog(stage, startedAt);
	}

	async client(): Promise<GigacodeClient> {
		await this.start();
		if (!this.#client) throw new Error("Gigacode Rivet client is unavailable");
		return this.#client;
	}

	async workspace(directory: string): Promise<{
		handle: GigacodeHandle;
		actorId: string;
	}> {
		const canonical = canonicalDirectory(directory);
		const client = await this.client();
		const handle = client.vm.getOrCreate(workspaceKey(canonical), {
			createWithInput: actorCreateInput(canonical),
		});
		return { handle, actorId: await handle.resolve() };
	}

	async listSessions(): Promise<SessionMeta[]> {
		const rows = (await (
			await this.#coordinatorHandle()
		).listSessions()) as Array<Record<string, unknown>>;
		return rows.map(sessionFromCoordinatorRow);
	}

	connection(actorId: string): Promise<any> {
		let pending = this.#connections.get(actorId);
		if (!pending) {
			pending = (async () => {
				const client = await this.client();
				const connection = client.vm.getForId(actorId).connect();
				// Keep one subscription for each actor-wide event alive for the daemon's
				// lifetime. Per-request listeners come and go without racing a subscribe.
				connection.on("sessionEvent", () => {});
				connection.on("promptResult", () => {});
				connection.on("permissionRequest", () => {});
				connection.on("processOutput", () => {});
				await connection.ready;
				await connection.exists(WORKSPACE_MOUNT_PATH);
				return connection;
			})().catch((error) => {
				this.#connections.delete(actorId);
				throw error;
			});
			this.#connections.set(actorId, pending);
		}
		return pending;
	}

	async withActorTurn<T>(actorId: string, run: () => Promise<T>): Promise<T> {
		const previous = this.#actorTurnTails.get(actorId) ?? Promise.resolve();
		let release = () => {};
		const current = new Promise<void>((resolve) => {
			release = resolve;
		});
		const tail = previous.then(() => current);
		this.#actorTurnTails.set(actorId, tail);
		await previous;
		try {
			return await run();
		} finally {
			release();
			if (this.#actorTurnTails.get(actorId) === tail) {
				this.#actorTurnTails.delete(actorId);
			}
		}
	}

	async saveSession(meta: SessionMeta): Promise<void> {
		await (await this.#coordinatorHandle()).putSession({
			...meta,
			actorSessionId: meta.actorSessionId ?? null,
			harness: meta.harness ?? null,
			model: meta.model ?? null,
			needsTranscriptHandoff: meta.needsTranscriptHandoff ? 1 : 0,
		});
	}

	async deleteSession(sessionId: string): Promise<boolean> {
		return Boolean(
			await (await this.#coordinatorHandle()).deleteSession(sessionId),
		);
	}

	async #coordinatorHandle(): Promise<GigacodeHandle> {
		if (!this.#coordinator) {
			const client = await this.client();
			this.#coordinator = client[COORDINATOR_NAME].getOrCreate(COORDINATOR_KEY);
			await this.#coordinator.resolve();
		}
		return this.#coordinator;
	}

	async shutdown(): Promise<void> {
		const connections = [...this.#connections.values()];
		this.#connections.clear();
		await Promise.allSettled(
			connections.map(async (pending) => (await pending).dispose()),
		);
		await this.#registry?.shutdown();
		await stopRivetEngine();
	}

	async #initialize(): Promise<void> {
		const dependencyStarted = performance.now();
		this.#setStartupStage("loading AgentOS and RivetKit modules");
		const [
			agentos,
			clientModule,
			rivetkit,
			rivetDatabase,
			claude,
			codex,
			opencode,
			pi,
		] = await Promise.all([
			importModule("@rivet-dev/agentos"),
			importModule("@rivet-dev/agentos/client"),
			importModule("rivetkit"),
			importModule("rivetkit/db"),
			importModule("@agentos-software/claude-code"),
			importModule("@agentos-software/codex"),
			importModule("@agentos-software/opencode"),
			importModule("@agentos-software/pi"),
		]);
		this.#setStartupStage(
			"loaded AgentOS and RivetKit modules",
			dependencyStarted,
		);
		const softwareStarted = performance.now();
		this.#setStartupStage("resolving AgentOS software packages");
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
		this.#setStartupStage(
			"resolved AgentOS software packages",
			softwareStarted,
		);
		const actorOptions = {
			software,
			defaultSoftware: stableSoftwareDirectory ? false : undefined,
			loopbackExemptPorts: loopbackExemptPorts(),
			permissions: NETWORK_PERMISSION
				? { network: NETWORK_PERMISSION }
				: undefined,
			mounts: hostCredentialMounts(),
		};
		const coordinator = rivetkit.actor({
			db: rivetDatabase.db({
				onMigrate: async (db: any) => {
					await db.execute(`
						CREATE TABLE IF NOT EXISTS workspaces (
							directory TEXT PRIMARY KEY,
							actor_id TEXT NOT NULL,
							created_at INTEGER NOT NULL,
							updated_at INTEGER NOT NULL
						);
						CREATE UNIQUE INDEX IF NOT EXISTS workspaces_actor_id
							ON workspaces(actor_id);
						CREATE TABLE IF NOT EXISTS sessions (
							id TEXT PRIMARY KEY,
							directory TEXT NOT NULL,
							actor_id TEXT NOT NULL,
							title TEXT NOT NULL,
							created_at INTEGER NOT NULL,
							updated_at INTEGER NOT NULL,
							harness TEXT,
							model TEXT,
							actor_session_id TEXT,
							needs_transcript_handoff INTEGER NOT NULL DEFAULT 0
						);
						CREATE INDEX IF NOT EXISTS sessions_directory_updated
							ON sessions(directory, updated_at DESC);
					`);
				},
			}),
			actions: {
				listSessions: async (c: any) =>
					await c.db.execute(`
						SELECT id, directory, actor_id AS actorId, title,
							created_at AS createdAt, updated_at AS updatedAt,
							harness, model, actor_session_id AS actorSessionId,
							needs_transcript_handoff AS needsTranscriptHandoff
						FROM sessions
						ORDER BY updated_at DESC
						LIMIT ${MAX_SESSIONS}
					`),
				putSession: async (c: any, meta: Record<string, unknown>) => {
					const existing = await c.db.execute(
						"SELECT id FROM sessions WHERE id = ? LIMIT 1",
						meta.id,
					);
					if (existing.length === 0) {
						const [{ count = 0 } = {}] = await c.db.execute(
							"SELECT COUNT(*) AS count FROM sessions",
						);
						if (Number(count) >= MAX_SESSIONS) {
							throw new Error(
								`session limit reached (${MAX_SESSIONS}); delete a session before creating another`,
							);
						}
					}
					await c.db.execute(
						`INSERT INTO workspaces (directory, actor_id, created_at, updated_at)
						 VALUES (?, ?, ?, ?)
						 ON CONFLICT(directory) DO UPDATE SET
							actor_id = excluded.actor_id,
							updated_at = excluded.updated_at`,
						meta.directory,
						meta.actorId,
						meta.createdAt,
						meta.updatedAt,
					);
					await c.db.execute(
						`INSERT INTO sessions (
							id, directory, actor_id, title, created_at, updated_at,
							harness, model, actor_session_id, needs_transcript_handoff
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
						ON CONFLICT(id) DO UPDATE SET
							directory = excluded.directory,
							actor_id = excluded.actor_id,
							title = excluded.title,
							updated_at = excluded.updated_at,
							harness = excluded.harness,
							model = excluded.model,
							actor_session_id = excluded.actor_session_id,
							needs_transcript_handoff = excluded.needs_transcript_handoff`,
						meta.id,
						meta.directory,
						meta.actorId,
						meta.title,
						meta.createdAt,
						meta.updatedAt,
						meta.harness,
						meta.model,
						meta.actorSessionId,
						meta.needsTranscriptHandoff,
					);
				},
				deleteSession: async (c: any, sessionId: string) => {
					const deleted = await c.db.execute(
						"DELETE FROM sessions WHERE id = ? RETURNING id",
						sessionId,
					);
					return deleted.length > 0;
				},
			},
		});
		for (let attempt = 1; attempt <= 2; attempt++) {
			const engineStarted = performance.now();
			this.#setStartupStage(
				`starting Rivet engine on ${HOST}:${RIVET_PORT} (attempt ${attempt}/2)`,
			);
			const vm = agentos.agentOS(actorOptions);
			const catalog = agentos.agentOS(actorOptions);
			const registry = agentos.setup({
				use: { vm, catalog, coordinator },
				startEngine: true,
				engineHost: HOST,
				enginePort: RIVET_PORT,
				shutdown: { disableSignalHandlers: true, gracePeriodMs: 30_000 },
			});
			this.#registry = registry;
			try {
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
					throw new Error(
						`Rivet engine did not become ready at ${RIVET_ENDPOINT}`,
					);
				this.#setStartupStage("Rivet engine is healthy", engineStarted);
				const runnerStarted = performance.now();
				this.#setStartupStage("configuring the local Rivet runner");
				await ensureRunnerReady();
				this.#setStartupStage("local Rivet runner is ready", runnerStarted);
				this.#client = clientModule.createClient({ endpoint: RIVET_ENDPOINT });
				const coordinatorStarted = performance.now();
				this.#setStartupStage("starting the SQLite session coordinator");
				this.#coordinator =
					this.#client[COORDINATOR_NAME].getOrCreate(COORDINATOR_KEY);
				await this.#coordinator.resolve();
				this.#setStartupStage(
					"SQLite session coordinator is ready",
					coordinatorStarted,
				);
				this.#ready = true;
				this.#setStartupStage("Rivet runtime is ready");
				return;
			} catch (error) {
				await registry
					.shutdown()
					.catch((shutdownError: unknown) =>
						console.error(
							"failed to reset RivetKit after startup",
							shutdownError,
						),
					);
				await stopRivetEngine();
				this.#registry = undefined;
				if (
					attempt === 2 ||
					!(error instanceof Error) ||
					!error.message.startsWith("Rivet engine did not become ready")
				) {
					this.#setStartupStage(`Rivet startup failed: ${String(error)}`);
					throw error;
				}
				startupLog("cold Rivet start failed; retrying once");
			}
		}
	}
}

class GlobalModelCatalog {
	#cache?: ModelCache;
	#loaded?: Promise<void>;
	#refreshing?: Promise<ModelCache>;
	#startupStage = "waiting to load the model catalog";

	constructor(private readonly runtime: RivetRuntime) {}

	start(): void {
		void this.#load()
			.then(() => this.refresh())
			.catch((error) =>
				console.error("Gigacode model catalog refresh failed", error),
			);
	}

	startupStage(): string {
		return this.#startupStage;
	}

	#setStartupStage(stage: string, startedAt?: number): void {
		this.#startupStage = stage;
		startupLog(stage, startedAt);
	}

	async payload(): Promise<ReturnType<typeof providerPayload>> {
		await this.#load();
		if (!this.#cache) await this.refresh();
		return providerPayload(this.#cache);
	}

	refresh(): Promise<ModelCache> {
		this.#refreshing ??= this.#refresh().finally(() => {
			this.#refreshing = undefined;
		});
		return this.#refreshing;
	}

	async #load(): Promise<void> {
		this.#loaded ??= (async () => {
			let raw: string;
			try {
				raw = await readFile(MODEL_CACHE_FILE, "utf8");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") {
					this.#setStartupStage(
						"no model cache found; /provider will wait for discovery",
					);
					return;
				}
				throw error;
			}
			if (Buffer.byteLength(raw) > MAX_MODEL_CACHE_BYTES) {
				console.warn(
					`ignoring oversized Gigacode model cache at ${MODEL_CACHE_FILE}`,
				);
				return;
			}
			try {
				const parsed = JSON.parse(raw) as Partial<ModelCache>;
				if (
					parsed.version === 1 &&
					typeof parsed.updatedAt === "number" &&
					parsed.providers &&
					typeof parsed.providers === "object"
				) {
					this.#cache = parsed as ModelCache;
					this.#setStartupStage("loaded the cached model catalog");
				}
			} catch (error) {
				console.warn(`ignoring invalid Gigacode model cache: ${String(error)}`);
			}
		})();
		await this.#loaded;
	}

	async #refresh(): Promise<ModelCache> {
		await this.#load();
		const startedAt = performance.now();
		this.#setStartupStage("discovering models from AgentOS harnesses");
		const client = await this.runtime.client();
		const handle = client.catalog.getOrCreate("global");
		const providers: Partial<Record<Harness, AgentModelCatalog>> = {
			...this.#cache?.providers,
		};
		for (const [agentType, harness] of Object.entries(harnesses) as Array<
			[Harness, (typeof harnesses)[Harness]]
		>) {
			try {
				if (agentType === "pi") await preparePiSession(handle);
				const configOptions = await handle.probeAgentConfig(agentType, {
					cwd: "/",
					env: SESSION_ENV,
				});
				providers[agentType] = catalogFromConfigOptions(configOptions) ?? {
					defaultModel: "default",
					models: [{ id: "default", name: harness.label }],
				};
			} catch (error) {
				console.warn(`model probe failed for ${agentType}: ${String(error)}`);
				providers[agentType] ??= {
					defaultModel: "default",
					models: [{ id: "default", name: harness.label }],
				};
			}
		}
		const next: ModelCache = { version: 1, updatedAt: now(), providers };
		await mkdir(STATE_DIR, { recursive: true });
		const temporary = `${MODEL_CACHE_FILE}.${process.pid}.tmp`;
		await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, {
			mode: 0o600,
		});
		await rename(temporary, MODEL_CACHE_FILE);
		this.#cache = next;
		this.#setStartupStage("model catalog is ready", startedAt);
		return next;
	}
}

async function syncSessions(state: CompatState, runtime: RivetRuntime) {
	state.sessionSyncTail ??= (async () => {
		let sessions = await runtime.listSessions();
		if (sessions.length === 0) {
			const legacy = await readLegacySessionMetadata();
			if (legacy.length > 0) {
				for (const old of legacy) {
					let directory: string;
					try {
						directory = canonicalDirectory(old.directory);
					} catch (error) {
						console.error(
							`skipping legacy Gigacode session ${old.id}: invalid workspace`,
							error,
						);
						continue;
					}
					const { actorId } = await runtime.workspace(directory);
					const migrated: SessionMeta = {
						...old,
						directory,
						actorId,
						actorSessionId: undefined,
						needsTranscriptHandoff: Boolean(old.actorSessionId),
					};
					await runtime.saveSession(migrated);
				}
				await rename(
					LEGACY_SESSION_METADATA_FILE,
					`${LEGACY_SESSION_METADATA_FILE}.migrated`,
				);
				console.warn(
					`migrated ${legacy.length} legacy Gigacode sessions into the coordinator actor`,
				);
				sessions = await runtime.listSessions();
			}
		}
		if (sessions.length >= Math.floor(MAX_SESSIONS * 0.9)) {
			console.warn(
				`gigacode session count is near limit (${sessions.length}/${MAX_SESSIONS})`,
			);
		}
		if (!state.sessionsInitialized) {
			for (const session of sessions) {
				if (!session.actorSessionId) continue;
				session.actorSessionId = undefined;
				session.needsTranscriptHandoff = true;
				await runtime.saveSession(session);
			}
			state.sessionsInitialized = true;
		}
		const active = new Set(sessions.map((session) => session.id));
		for (const session of sessions) {
			const cached = state.sessions.get(session.id);
			if (cached) Object.assign(cached, session);
			else state.sessions.set(session.id, session);
			state.statuses.set(session.id, state.statuses.get(session.id) ?? "idle");
		}
		for (const sessionId of [...state.sessions.keys()]) {
			if (active.has(sessionId)) continue;
			state.sessions.delete(sessionId);
			state.messages.delete(sessionId);
			state.statuses.delete(sessionId);
		}
		if (!state.messagesLoaded) {
			await loadMessages(state);
			state.messagesLoaded = true;
		}
	})().finally(() => {
		state.sessionSyncTail = undefined;
	});
	await state.sessionSyncTail;
}

function extractText(body: Record<string, unknown>) {
	const parts = Array.isArray(body.parts) ? body.parts : [];
	return parts
		.map((part) => {
			if (!part || typeof part !== "object") return "";
			const value = part as Record<string, unknown>;
			if (typeof value.text === "string") return value.text;
			if (value.type === "file") {
				const source =
					value.source && typeof value.source === "object"
						? (value.source as Record<string, unknown>)
						: undefined;
				const location =
					(typeof source?.path === "string" && source.path) ||
					(typeof value.filename === "string" && value.filename) ||
					(typeof value.url === "string" && value.url);
				return location ? `[Attached file: ${location}]` : "[Attached file]";
			}
			if (value.type === "agent" && typeof value.name === "string") {
				return `[Requested agent: ${value.name}]`;
			}
			if (value.type === "subtask" && typeof value.prompt === "string") {
				return value.prompt;
			}
			return "";
		})
		.filter(Boolean)
		.join("\n");
}

function locationValue(directory: string) {
	return {
		directory,
		project: { id: "gigacode-local", directory },
	};
}

async function findFileSystemEntries(
	directory: string,
	query: string,
	type: string | null,
	requestedLimit: string | null,
) {
	const parsedLimit = Number(requestedLimit);
	const limit =
		Number.isSafeInteger(parsedLimit) && parsedLimit > 0
			? Math.min(parsedLimit, MAX_FS_FIND_RESULTS)
			: Math.min(50, MAX_FS_FIND_RESULTS);
	const root = resolve(directory);
	const pending = [root];
	const matches: Array<{ path: string; type: "file" | "directory" }> = [];
	const needle = query.toLocaleLowerCase();
	let scanned = 0;
	const excludedDirectories = new Set([
		".git",
		".jj",
		".turbo",
		"node_modules",
		"target",
	]);
	while (pending.length > 0 && matches.length < limit) {
		const current = pending.shift() as string;
		let entries: Dirent[];
		try {
			entries = await readdir(current, { withFileTypes: true });
		} catch (error) {
			if (current === root) throw error;
			console.warn(
				`skipping unreadable file-search directory ${current}`,
				error,
			);
			continue;
		}
		for (const entry of entries) {
			scanned += 1;
			if (scanned > MAX_FS_FIND_SCAN) {
				throw new Error(
					`file search exceeded ${MAX_FS_FIND_SCAN} entries; narrow the query or raise GIGACODE_MAX_FS_FIND_SCAN`,
				);
			}
			const isDirectory = entry.isDirectory();
			if (isDirectory && excludedDirectories.has(entry.name)) continue;
			if (!isDirectory && !entry.isFile()) continue;
			const absolute = join(current, entry.name);
			const relative = absolute.slice(root.length + 1);
			if (isDirectory) pending.push(absolute);
			const entryType = isDirectory ? "directory" : "file";
			if (type && type !== entryType) continue;
			if (needle && !relative.toLocaleLowerCase().includes(needle)) continue;
			matches.push({ path: relative, type: entryType });
			if (matches.length >= limit) break;
		}
	}
	return matches;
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

function selectedModel(
	body: Record<string, unknown>,
	fallback?: string,
): string {
	const model =
		body.model && typeof body.model === "object"
			? (body.model as Record<string, unknown>)
			: {};
	const candidate = body.modelID ?? model.modelID;
	return typeof candidate === "string" && candidate
		? candidate
		: (fallback ?? "default");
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

class TurnCancelledError extends Error {
	constructor() {
		super("The user cancelled this turn");
		this.name = "TurnCancelledError";
	}
}

function structuredUnknownError(error: unknown) {
	return {
		name: "UnknownError",
		data: { message: error instanceof Error ? error.message : String(error) },
	};
}

function structuredAbortedError() {
	return {
		name: "MessageAbortedError",
		data: { message: "The user cancelled this turn" },
	};
}

function updateAssistantFailure(
	state: CompatState,
	meta: SessionMeta,
	job: PromptJob,
	error: unknown,
): void {
	const info = job.assistant.info;
	const completed = now();
	info.time = {
		...((info.time as Record<string, unknown> | undefined) ?? {}),
		completed,
	};
	delete info.finish;
	info.error =
		error instanceof TurnCancelledError
			? structuredAbortedError()
			: structuredUnknownError(error);
	for (const part of job.assistant.parts) {
		if (part.time && typeof part.time === "object") {
			part.time = { ...(part.time as Record<string, unknown>), end: completed };
		}
	}
	state.emit({
		type: "message.updated",
		properties: { sessionID: meta.id, info },
	});
	state.emit({
		type: "session.error",
		properties: { sessionID: meta.id, error: info.error },
	});
}

function enqueuePrompt(
	state: CompatState,
	runtime: RivetRuntime,
	meta: SessionMeta,
	body: Record<string, unknown>,
): { accepted: Promise<void>; completion: Promise<OpenCodeMessage> } {
	const text = extractText(body);
	if (!text) throw new Error("prompt must contain at least one text part");
	if (state.activeShells.has(meta.id)) {
		throw new Error("session is busy running a shell command");
	}
	const existingQueue = state.promptQueues.get(meta.id);
	if ((existingQueue?.jobs.length ?? 0) >= MAX_PROMPT_QUEUE_PER_SESSION) {
		throw new Error(
			`prompt queue reached ${MAX_PROMPT_QUEUE_PER_SESSION} turns; wait for work to finish or raise GIGACODE_MAX_PROMPT_QUEUE_PER_SESSION`,
		);
	}
	const harness = selectedHarness(
		body,
		existingQueue?.jobs.at(-1)?.harness ?? meta.harness,
	);
	if (!meta.harness) meta.harness = harness;
	const requestedModel = selectedModel(
		body,
		existingQueue?.jobs.at(-1)?.requestedModel ?? meta.model,
	);
	meta.updatedAt = now();

	const messages = state.messages.get(meta.id) ?? [];
	if (messages.length + 2 > MAX_MESSAGES_PER_SESSION) {
		throw new Error(
			`session reached ${MAX_MESSAGES_PER_SESSION} messages; create a new session or raise GIGACODE_MAX_MESSAGES_PER_SESSION`,
		);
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
			model: { providerID: harness, modelID: requestedModel },
		},
		parts: [userPart],
	};
	const assistantId = ascendingOpenCodeId("msg");
	const assistantInfoValue = assistantInfo(meta, assistantId, userId) as Record<
		string,
		unknown
	>;
	assistantInfoValue.providerID = harness;
	assistantInfoValue.modelID = requestedModel;
	delete assistantInfoValue.finish;
	const assistant: OpenCodeMessage = {
		info: assistantInfoValue,
		parts: [],
	};

	let resolveCompletion!: (message: OpenCodeMessage) => void;
	let cancelJob!: () => void;
	const completion = new Promise<OpenCodeMessage>((resolve) => {
		resolveCompletion = resolve;
	});
	const cancelSignal = new Promise<void>((resolve) => {
		cancelJob = resolve;
	});
	const job: PromptJob = {
		body,
		text,
		harness,
		requestedModel,
		cancelled: false,
		started: false,
		user,
		assistant,
		cancelSignal,
		cancel: cancelJob,
		resolve: resolveCompletion,
	};
	const queue = existingQueue ?? { jobs: [], running: false };
	queue.jobs.push(job);
	state.promptQueues.set(meta.id, queue);
	messages.push(user, assistant);
	state.messages.set(meta.id, messages);
	state.emit({
		type: "message.updated",
		properties: { sessionID: meta.id, info: user.info },
	});
	state.emit({
		type: "message.part.updated",
		properties: { sessionID: meta.id, part: userPart, time: now() },
	});
	state.emit({
		type: "message.updated",
		properties: { sessionID: meta.id, info: assistant.info },
	});
	if (state.statuses.get(meta.id) !== "busy") {
		state.statuses.set(meta.id, "busy");
		state.emit({
			type: "session.status",
			properties: { sessionID: meta.id, status: { type: "busy" } },
		});
	}
	const accepted = Promise.all([
		runtime.saveSession(meta),
		saveMessages(state),
	]).then(() => undefined);
	if (!queue.running) {
		queue.running = true;
		void drainPromptQueue(state, runtime, meta, queue);
	}
	return { accepted, completion };
}

async function drainPromptQueue(
	state: CompatState,
	runtime: RivetRuntime,
	meta: SessionMeta,
	queue: PromptQueue,
): Promise<void> {
	try {
		while (queue.jobs.length > 0) {
			const job = queue.jobs[0] as PromptJob;
			job.started = true;
			try {
				if (job.cancelled) throw new TurnCancelledError();
				if (job.cancelled) throw new TurnCancelledError();
				await runPrompt(state, runtime, meta, job);
			} catch (error) {
				const normalized = job.cancelled ? new TurnCancelledError() : error;
				updateAssistantFailure(state, meta, job, normalized);
				sessionLog(meta.id).error(
					{ event: "prompt.failed", err: normalized },
					"Gigacode prompt failed",
				);
			} finally {
				queue.jobs.shift();
				await saveMessages(state).catch((error) =>
					console.error(`failed to persist messages for ${meta.id}`, error),
				);
				job.resolve(job.assistant);
			}
		}
	} finally {
		queue.running = false;
		if (state.promptQueues.get(meta.id) === queue) {
			state.promptQueues.delete(meta.id);
		}
		if (state.sessions.has(meta.id)) {
			state.statuses.set(meta.id, "idle");
			state.emit({
				type: "session.status",
				properties: { sessionID: meta.id, status: { type: "idle" } },
			});
			state.emit({
				type: "session.idle",
				properties: { sessionID: meta.id },
			});
			sessionLog(meta.id).info({ event: "session.idle" });
		}
	}
}

async function abortPromptQueue(
	state: CompatState,
	runtime: RivetRuntime,
	meta: SessionMeta,
): Promise<boolean> {
	const queue = state.promptQueues.get(meta.id);
	for (const job of queue?.jobs ?? []) {
		job.cancelled = true;
		job.cancel();
	}
	for (const [permissionId, permission] of state.permissions) {
		if (permission.sessionID !== meta.id) continue;
		state.permissions.delete(permissionId);
		state.emit({
			type: "permission.replied",
			properties: {
				sessionID: meta.id,
				requestID: permissionId,
				reply: "reject",
			},
		});
	}
	const active =
		Boolean(queue?.jobs.some((job) => job.started)) ||
		state.activeShells.has(meta.id);
	if (active && !state.cancellationBarriers.has(meta.id)) {
		const actorId = runtimeActorId(meta);
		const actorSessionId = meta.actorSessionId;
		const shellPid = state.activeShellPids.get(meta.id);
		const barrier = withinTimeout(
			(async () => {
				const client = await runtime.client();
				const handle = client.vm.getForId(actorId);
				const cancellations: Promise<unknown>[] = [];
				if (actorSessionId) {
					cancellations.push(handle.cancelSession(actorSessionId));
				}
				if (shellPid !== undefined) {
					cancellations.push(handle.killProcess(shellPid));
				}
				await Promise.all(cancellations);
				sessionLog(meta.id).info({
					event: "agentos.turn.cancelled",
					actorSessionId,
					shellPid,
				});
			})(),
			CANCEL_QUIESCE_TIMEOUT_MS,
			`AgentOS cancellation for ${meta.id}`,
		);
		state.cancellationBarriers.set(meta.id, barrier);
		void barrier.catch((error) => {
			sessionLog(meta.id).error(
				{ event: "agentos.turn.cancel_failed", err: error },
				"AgentOS cancellation failed",
			);
		});
		sessionLog(meta.id).info({
			event: "agentos.turn.cancel_started",
			actorId,
			actorSessionId,
			shellPid,
		});
	}
	return active || Boolean(queue?.jobs.length);
}

function acpContentText(value: unknown): string {
	if (!value || typeof value !== "object") return "";
	const content = value as Record<string, unknown>;
	return typeof content.text === "string" ? content.text : "";
}

function acpToolOutput(value: unknown): string {
	if (!Array.isArray(value)) return "";
	return value
		.map((item) => {
			if (!item || typeof item !== "object") return "";
			const record = item as Record<string, unknown>;
			return acpContentText(record.content) || acpContentText(record);
		})
		.filter(Boolean)
		.join("\n");
}

function updateStreamingPart(
	state: CompatState,
	meta: SessionMeta,
	job: PromptJob,
	type: "text" | "reasoning",
	delta: string,
): void {
	if (!delta) return;
	const assistantId = job.assistant.info.id as string;
	let part = job.assistant.parts.find((candidate) => candidate.type === type);
	if (!part) {
		part = {
			id: ascendingOpenCodeId("prt"),
			sessionID: meta.id,
			messageID: assistantId,
			type,
			text: "",
			time: { start: now() },
		};
		job.assistant.parts.push(part);
	}
	part.text = `${typeof part.text === "string" ? part.text : ""}${delta}`;
	state.emit({
		type: "message.part.updated",
		properties: { sessionID: meta.id, part, delta, time: now() },
	});
}

function updateStreamingTool(
	state: CompatState,
	meta: SessionMeta,
	job: PromptJob,
	update: Record<string, unknown>,
): void {
	const callId =
		typeof update.toolCallId === "string" && update.toolCallId
			? update.toolCallId
			: id("call");
	let part = job.assistant.parts.find(
		(candidate) => candidate.type === "tool" && candidate.callID === callId,
	);
	const timestamp = now();
	const previousState =
		part?.state && typeof part.state === "object"
			? (part.state as Record<string, unknown>)
			: undefined;
	const input =
		update.rawInput && typeof update.rawInput === "object"
			? (update.rawInput as Record<string, unknown>)
			: ((previousState?.input as Record<string, unknown> | undefined) ?? {});
	const title =
		typeof update.title === "string"
			? update.title
			: typeof part?.tool === "string"
				? part.tool
				: "tool";
	const started =
		(previousState?.time as { start?: number } | undefined)?.start ?? timestamp;
	const output =
		acpToolOutput(update.content) ||
		(typeof update.rawOutput === "string"
			? update.rawOutput
			: update.rawOutput === undefined
				? ""
				: JSON.stringify(update.rawOutput));
	const status = String(update.status ?? "pending");
	let toolState: Record<string, unknown>;
	if (status === "completed") {
		toolState = {
			status: "completed",
			input,
			output,
			title,
			metadata: {},
			time: { start: started, end: timestamp },
		};
	} else if (status === "failed") {
		toolState = {
			status: "error",
			input,
			error: output || `${title} failed`,
			metadata: {},
			time: { start: started, end: timestamp },
		};
	} else if (status === "in_progress") {
		toolState = {
			status: "running",
			input,
			title,
			metadata: output ? { output } : {},
			time: { start: started },
		};
	} else {
		toolState = { status: "pending", input, raw: JSON.stringify(input) };
	}
	if (!part) {
		part = {
			id: ascendingOpenCodeId("prt"),
			sessionID: meta.id,
			messageID: job.assistant.info.id,
			type: "tool",
			callID: callId,
			tool: title,
			state: toolState,
		};
		job.assistant.parts.push(part);
	} else {
		part.tool = title;
		part.state = toolState;
	}
	state.emit({
		type: "message.part.updated",
		properties: { sessionID: meta.id, part, time: timestamp },
	});
}

function applySessionEvent(
	state: CompatState,
	meta: SessionMeta,
	job: PromptJob,
	payload: unknown,
): void {
	if (!payload || typeof payload !== "object") return;
	const wrapper = payload as Record<string, unknown>;
	if (
		typeof wrapper.sessionId === "string" &&
		wrapper.sessionId !== meta.actorSessionId
	)
		return;
	const event =
		wrapper.event && typeof wrapper.event === "object"
			? (wrapper.event as Record<string, unknown>)
			: undefined;
	if (!event || event.method !== "session/update") return;
	const params =
		event.params && typeof event.params === "object"
			? (event.params as Record<string, unknown>)
			: undefined;
	const update =
		params?.update && typeof params.update === "object"
			? (params.update as Record<string, unknown>)
			: undefined;
	if (!update) return;
	switch (update.sessionUpdate) {
		case "agent_message_chunk":
			updateStreamingPart(
				state,
				meta,
				job,
				"text",
				acpContentText(update.content),
			);
			break;
		case "agent_thought_chunk":
			updateStreamingPart(
				state,
				meta,
				job,
				"reasoning",
				acpContentText(update.content),
			);
			break;
		case "tool_call":
		case "tool_call_update":
			updateStreamingTool(state, meta, job, update);
			break;
	}
}

function harnessHandoffPrompt(
	state: CompatState,
	meta: SessionMeta,
	currentText: string,
): string {
	const priorMessages = (state.messages.get(meta.id) ?? []).slice(0, -2);
	const transcript = priorMessages
		.map((message) => {
			const role = message.info.role === "assistant" ? "Assistant" : "User";
			const content = message.parts
				.map((part) => {
					if (typeof part.text === "string") return part.text;
					if (
						part.type !== "tool" ||
						!part.state ||
						typeof part.state !== "object"
					)
						return "";
					const toolState = part.state as Record<string, unknown>;
					return typeof toolState.output === "string"
						? `[Tool output: ${toolState.output}]`
						: typeof toolState.error === "string"
							? `[Tool error: ${toolState.error}]`
							: "";
				})
				.filter(Boolean)
				.join("\n");
			return content ? `${role}: ${content}` : "";
		})
		.filter(Boolean)
		.join("\n\n");
	const boundedTranscript =
		Buffer.byteLength(transcript) <= MAX_HARNESS_HANDOFF_BYTES
			? transcript
			: Buffer.from(transcript)
					.subarray(-MAX_HARNESS_HANDOFF_BYTES)
					.toString("utf8");
	return [
		"You are taking over an existing Gigacode conversation from another AgentOS harness.",
		"Use the bounded transcript below as context, then answer the current request. Do not restate the transcript.",
		boundedTranscript
			? `\n<conversation>\n${boundedTranscript}\n</conversation>`
			: "",
		`\nCurrent request:\n${currentText}`,
	]
		.filter(Boolean)
		.join("\n");
}

async function deactivateOtherActorSessions(
	state: CompatState,
	runtime: RivetRuntime,
	handle: GigacodeHandle,
	meta: SessionMeta,
): Promise<void> {
	for (const other of state.sessions.values()) {
		if (
			other.id === meta.id ||
			other.actorId !== meta.actorId ||
			!other.actorSessionId
		) {
			continue;
		}
		const actorSessionId = other.actorSessionId;
		await handle.closeSession(actorSessionId);
		other.actorSessionId = undefined;
		other.needsTranscriptHandoff = true;
		other.updatedAt = now();
		await runtime.saveSession(other);
		sessionLog(other.id).info({
			event: "agentos.session.deactivated",
			actorSessionId,
			activatedSessionId: meta.id,
		});
	}
}

async function runPromptInActor(
	state: CompatState,
	runtime: RivetRuntime,
	meta: SessionMeta,
	job: PromptJob,
) {
	const client = await runtime.client();
	const { text, harness, requestedModel } = job;
	const cancellationBarrier = state.cancellationBarriers.get(meta.id);
	if (cancellationBarrier) {
		try {
			await cancellationBarrier;
		} finally {
			if (state.cancellationBarriers.get(meta.id) === cancellationBarrier) {
				state.cancellationBarriers.delete(meta.id);
			}
		}
	}
	let promptText = text;
	meta.updatedAt = now();
	const handle = client.vm.getForId(runtimeActorId(meta));
	const log = sessionLog(meta.id);
	const promptStarted = performance.now();
	log.info({
		event: "prompt.received",
		harness,
		textBytes: Buffer.byteLength(text),
	});
	await deactivateOtherActorSessions(state, runtime, handle, meta);
	if (meta.actorSessionId && meta.harness && meta.harness !== harness) {
		const previousHarness = meta.harness;
		await handle.closeSession(meta.actorSessionId);
		meta.actorSessionId = undefined;
		meta.model = undefined;
		meta.harness = harness;
		promptText = harnessHandoffPrompt(state, meta, text);
		delete meta.needsTranscriptHandoff;
		await runtime.saveSession(meta);
		log.info({
			event: "agentos.session.harness_switched",
			from: previousHarness,
			to: harness,
			handoffBytes: Buffer.byteLength(promptText),
		});
	} else {
		meta.harness = harness;
	}
	if (meta.needsTranscriptHandoff) {
		promptText = harnessHandoffPrompt(state, meta, text);
		delete meta.needsTranscriptHandoff;
		await runtime.saveSession(meta);
		log.info({
			event: "agentos.session.transcript_handoff",
			handoffBytes: Buffer.byteLength(promptText),
		});
	}
	if (!meta.actorSessionId) {
		if (harness === "pi") {
			const started = performance.now();
			await preparePiSession(handle);
			log.info({
				event: "pi.configuration.prepared",
				durationMs: performance.now() - started,
			});
		}
		const createStarted = performance.now();
		meta.actorSessionId = await handle.createSession(harness, {
			cwd: WORKSPACE_MOUNT_PATH,
			env: SESSION_ENV,
		});
		log.info({
			event: "agentos.session.created",
			durationMs: performance.now() - createStarted,
			actorSessionId: meta.actorSessionId,
		});
		await runtime.saveSession(meta);
	}
	if (requestedModel !== "default" && meta.model !== requestedModel) {
		const response = await handle.setSessionModel(
			meta.actorSessionId as string,
			requestedModel,
		);
		if (response?.error) {
			throw new Error(
				`failed to select ${harness} model ${requestedModel}: ${response.error.message ?? "unknown ACP error"}`,
			);
		}
		meta.model = requestedModel;
		await runtime.saveSession(meta);
		log.info({
			event: "agentos.session.model.selected",
			model: requestedModel,
		});
	} else if (!meta.model) {
		meta.model = requestedModel;
	}
	if (job.cancelled) throw new TurnCancelledError();
	const userId = job.user.info.id as string;
	const assistantId = job.assistant.info.id as string;
	const connection = await runtime.connection(runtimeActorId(meta));
	const unsubscribeSessionEvents = connection.on(
		"sessionEvent",
		(payload: unknown) => {
			try {
				applySessionEvent(state, meta, job, payload);
			} catch (error) {
				log.error(
					{ event: "agentos.session_event.invalid", err: error },
					"Failed to translate an AgentOS session event",
				);
			}
		},
	);
	const unsubscribePermissions = connection.on(
		"permissionRequest",
		(payload: any) => {
			if (payload?.sessionId !== meta.actorSessionId) return;
			const request = payload.request;
			const permission: PermissionRecord = {
				id: request.permissionId,
				sessionID: meta.id,
				actorSessionId: meta.actorSessionId as string,
				messageID: assistantId,
				createdAt: now(),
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
		},
	);
	let unsubscribePromptResult = () => {};

	try {
		const sendStarted = performance.now();
		const promptRequestId = id("prompt");
		const promptResult = new Promise<any>((resolve, reject) => {
			unsubscribePromptResult = connection.on(
				"promptResult",
				(payload: unknown) => {
					if (!payload || typeof payload !== "object") return;
					const value = payload as Record<string, unknown>;
					if (value.requestId !== promptRequestId) return;
					if (typeof value.error === "string" && value.error) {
						reject(new Error(value.error));
						return;
					}
					resolve(value.result);
				},
			);
		});
		log.info({
			event: "agentos.prompt.started",
			actorSessionId: meta.actorSessionId,
		});
		await handle.sendPromptAsync(
			meta.actorSessionId,
			promptText,
			promptRequestId,
		);
		const result = await Promise.race([
			promptResult,
			job.cancelSignal.then(() => {
				throw new TurnCancelledError();
			}),
		]);
		if (job.cancelled) throw new TurnCancelledError();
		if (result.response?.error) {
			throw new Error(
				`AgentOS prompt failed: ${result.response.error.message ?? "unknown ACP error"}`,
			);
		}
		log.info({
			event: "agentos.prompt.completed",
			durationMs: performance.now() - sendStarted,
			responseBytes: Buffer.byteLength(result.text),
		});
		const completed = now();
		const info = job.assistant.info;
		Object.assign(info, assistantInfo(meta, assistantId, userId, completed));
		let part = job.assistant.parts.find(
			(candidate) => candidate.type === "text",
		);
		const streamedText = typeof part?.text === "string" ? part.text : "";
		const delta = result.text.startsWith(streamedText)
			? result.text.slice(streamedText.length)
			: undefined;
		if (!part) {
			part = {
				id: ascendingOpenCodeId("prt"),
				sessionID: meta.id,
				messageID: assistantId,
				type: "text",
				text: result.text,
				time: { start: completed, end: completed },
			};
			job.assistant.parts.push(part);
		} else {
			part.text = result.text;
			part.time = {
				...((part.time as Record<string, unknown> | undefined) ?? {
					start: completed,
				}),
				end: completed,
			};
		}
		for (const reasoning of job.assistant.parts.filter(
			(candidate) => candidate.type === "reasoning",
		)) {
			reasoning.time = {
				...((reasoning.time as Record<string, unknown> | undefined) ?? {
					start: completed,
				}),
				end: completed,
			};
		}
		state.emit({
			type: "message.updated",
			properties: { info, sessionID: meta.id },
		});
		state.emit({
			type: "message.part.updated",
			properties: {
				sessionID: meta.id,
				part,
				...(delta ? { delta } : {}),
				time: completed,
			},
		});
		log.info({
			event: "prompt.completed",
			durationMs: performance.now() - promptStarted,
			messageId: assistantId,
		});
		return job.assistant;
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
		unsubscribePromptResult();
		unsubscribePermissions();
		unsubscribeSessionEvents();
	}
}

async function runPrompt(
	state: CompatState,
	runtime: RivetRuntime,
	meta: SessionMeta,
	job: PromptJob,
) {
	return await runtime.withActorTurn(runtimeActorId(meta), () =>
		runPromptInActor(state, runtime, meta, job),
	);
}

async function runShellCommand(
	state: CompatState,
	runtime: RivetRuntime,
	meta: SessionMeta,
	body: Record<string, unknown>,
) {
	if (state.promptQueues.has(meta.id) || state.activeShells.has(meta.id)) {
		throw new Error("session is busy");
	}
	if (typeof body.command !== "string" || !body.command.trim()) {
		throw new Error("shell command must be a non-empty string");
	}
	if (typeof body.agent !== "string" || !body.agent) {
		throw new Error("shell agent must be a non-empty string");
	}
	const harness = selectedHarness(body, meta.harness);
	if (!meta.harness) meta.harness = harness;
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
	if (messages.length + 2 > MAX_MESSAGES_PER_SESSION) {
		throw new Error(
			`session reached ${MAX_MESSAGES_PER_SESSION} messages; create a new session or raise GIGACODE_MAX_MESSAGES_PER_SESSION`,
		);
	}
	messages.push(user, assistant);
	state.messages.set(meta.id, messages);
	state.activeShells.add(meta.id);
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
	const connection = await runtime.connection(runtimeActorId(meta));
	const processOutput = new Map<
		number,
		{ stdout: Buffer[]; stderr: Buffer[] }
	>();
	const unsubscribeProcessOutput = connection.on(
		"processOutput",
		(payload: unknown) => {
			if (!payload || typeof payload !== "object") return;
			const value = payload as Record<string, unknown>;
			if (typeof value.pid !== "number") return;
			const chunks = processOutput.get(value.pid) ?? { stdout: [], stderr: [] };
			let data: Buffer;
			try {
				data = Buffer.from(value.data as Uint8Array);
			} catch (error) {
				log.error(
					{ event: "agentos.shell.output_invalid", err: error },
					"Failed to decode shell output",
				);
				return;
			}
			if (value.stream === "stderr") chunks.stderr.push(data);
			else chunks.stdout.push(data);
			processOutput.set(value.pid, chunks);
		},
	);
	try {
		await Promise.all([runtime.saveSession(meta), saveMessages(state)]);
		const spawned = await connection.spawn("sh", ["-lc", command], {
			cwd: WORKSPACE_MOUNT_PATH,
			env: SESSION_ENV,
		});
		state.activeShellPids.set(meta.id, spawned.pid);
		state.statuses.set(meta.id, "busy");
		state.emit({
			type: "session.status",
			properties: { sessionID: meta.id, status: { type: "busy" } },
		});
		const exitCode = await connection.waitProcess(spawned.pid);
		const chunks = processOutput.get(spawned.pid) ?? {
			stdout: [],
			stderr: [],
		};
		const result = {
			stdout: Buffer.concat(chunks.stdout).toString("utf8"),
			stderr: Buffer.concat(chunks.stderr).toString("utf8"),
			exitCode,
		};
		const completed = now();
		const output = `${result.stdout}${result.stderr}`;
		info.time = { created: started, completed };
		if (result.exitCode === 0) {
			info.finish = "stop";
			toolPart.state = {
				status: "completed",
				time: { start: started, end: completed },
				input: { command },
				title: "",
				metadata: { output, exitCode: result.exitCode },
				output,
			};
		} else {
			info.finish = "error";
			info.error = structuredUnknownError(
				new Error(`shell command exited with status ${result.exitCode}`),
			);
			toolPart.state = {
				status: "error",
				time: { start: started, end: completed },
				input: { command },
				metadata: { output, exitCode: result.exitCode },
				error: output || `Command exited with status ${result.exitCode}`,
			};
		}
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
	} finally {
		state.activeShellPids.delete(meta.id);
		state.activeShells.delete(meta.id);
		if (!state.promptQueues.has(meta.id) && state.sessions.has(meta.id)) {
			state.statuses.set(meta.id, "idle");
			state.emit({
				type: "session.status",
				properties: { sessionID: meta.id, status: { type: "idle" } },
			});
			state.emit({
				type: "session.idle",
				properties: { sessionID: meta.id },
			});
		}
		await saveMessages(state).catch((error) =>
			console.error(`failed to persist shell messages for ${meta.id}`, error),
		);
		unsubscribeProcessOutput();
	}
}

function openUrl(url: string) {
	const [command, args] =
		process.platform === "darwin"
			? ["open", [url]]
			: process.platform === "win32"
				? ["cmd", ["/c", "start", "", url]]
				: ["xdg-open", [url]];
	const child = spawn(command, args, { detached: true, stdio: "ignore" });
	child.once("error", (error) =>
		console.error(`failed to open Gigacode debugger URL ${url}`, error),
	);
	child.unref();
}

function debuggerUrl(actorId?: string) {
	const url = new URL(INSPECTOR_URL);
	url.searchParams.set("u", RIVET_ENDPOINT);
	if (actorId) url.searchParams.set("actorId", actorId);
	return url.toString();
}

async function serveCompat(
	state: CompatState,
	runtime: RivetRuntime,
	modelCatalog: GlobalModelCatalog,
) {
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
					workspaceRoot: WORKSPACE_MOUNT_PATH,
					rivetReady: runtime.isReady(),
					rivetStartupStage: runtime.startupStage(),
					modelCatalogStage: modelCatalog.startupStage(),
					workspaceMountPath: WORKSPACE_MOUNT_PATH,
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
				const subscription = { global, directory };
				state.eventClients.set(res, subscription);
				const lastEventId = Number(req.headers["last-event-id"] ?? 0);
				const connected = {
					id: String(Math.max(0, state.nextId - 1)),
					type: "server.connected",
					properties: {},
				};
				res.write(
					`data: ${JSON.stringify(
						global ? { directory, payload: connected } : connected,
					)}\n\n`,
				);
				if (Number.isSafeInteger(lastEventId) && lastEventId > 0) {
					state.replay(res, subscription, lastEventId);
				}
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
				return json(res, await modelCatalog.payload());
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
			const commands = [
				{
					name: "gigacode-debugger",
					description: "Open this AgentOS actor in the Rivet inspector",
					template: "",
					hints: [],
					source: "command",
				},
			];
			if (path === "/command") return json(res, commands);
			if (path === "/api/command") {
				const directory = directoryFor(req, url);
				return json(res, {
					location: locationValue(directory),
					data: commands.map(
						({ hints: _hints, source: _source, ...command }) => command,
					),
				});
			}
			if (path === "/api/fs/find" && req.method === "GET") {
				const directory = directoryFor(req, url);
				const query = url.searchParams.get("query");
				if (query === null) return errorJson(res, 400, "query is required");
				return json(res, {
					location: locationValue(directory),
					data: await findFileSystemEntries(
						directory,
						query,
						url.searchParams.get("type"),
						url.searchParams.get("limit"),
					),
				});
			}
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
					share: "disabled",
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
			if (path === "/vcs/diff" || path === "/vcs/status") return json(res, []);
			if (path === "/vcs/diff/raw") return json(res, "");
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
			const projectDirectoriesMatch = path.match(
				/^\/project\/([^/]+)\/directories$/,
			);
			if (projectDirectoriesMatch && req.method === "GET") {
				return json(res, [
					{ directory: directoryFor(req, url), strategy: "local" },
				]);
			}
			const projectCopyRefreshMatch = path.match(
				/^\/experimental\/project\/([^/]+)\/copy\/refresh$/,
			);
			if (projectCopyRefreshMatch && req.method === "POST") {
				return noContent(res);
			}

			if (path === "/session" && req.method === "GET") {
				await syncSessions(state, runtime);
				const directory = directoryFor(req, url);
				return json(
					res,
					[...state.sessions.values()]
						.filter((session) => session.directory === directory)
						.sort((left, right) => right.updatedAt - left.updatedAt)
						.map(sessionValue),
				);
			}
			if (path === "/session" && req.method === "POST") {
				await syncSessions(state, runtime);
				if (state.sessions.size >= MAX_SESSIONS)
					throw new Error(
						`session limit reached (${MAX_SESSIONS}); delete a session before creating another`,
					);
				const body = await readJson(req);
				const directory = directoryFor(req, url);
				const actorStarted = performance.now();
				const { actorId } = await runtime.workspace(directory);
				const actorDurationMs = performance.now() - actorStarted;
				const timestamp = now();
				const meta: SessionMeta = {
					id: id("ses"),
					actorId,
					directory,
					title:
						typeof body.title === "string"
							? body.title
							: `New session - ${new Date(timestamp).toISOString()}`,
					createdAt: timestamp,
					updatedAt: timestamp,
				};
				state.sessions.set(meta.id, meta);
				state.statuses.set(meta.id, "idle");
				await runtime.saveSession(meta);
				const log = sessionLog(meta.id);
				log.info({
					event: "rivet.actor.resolved",
					actorId,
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
				await syncSessions(state, runtime);
				const directory = directoryFor(req, url);
				return json(
					res,
					Object.fromEntries(
						[...state.statuses]
							.filter(
								([key]) => state.sessions.get(key)?.directory === directory,
							)
							.map(([key, value]) => [key, { type: value }]),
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
					await runtime.saveSession(meta);
					state.emit({
						type: "session.updated",
						properties: { info: sessionValue(meta) },
					});
					return json(res, sessionValue(meta));
				}
				if (suffix === "" && req.method === "DELETE") {
					await abortPromptQueue(state, runtime, meta).catch((error) =>
						console.error(
							`failed to abort deleted session ${sessionId}`,
							error,
						),
					);
					if (meta.actorSessionId) {
						const client = await runtime.client();
						await client.vm
							.getForId(runtimeActorId(meta))
							.closeSession(meta.actorSessionId)
							.catch((error: unknown) =>
								console.error(
									`failed to close AgentOS session ${meta.actorSessionId}`,
									error,
								),
							);
					}
					state.emit({
						type: "session.deleted",
						properties: { sessionID: sessionId, info: sessionValue(meta) },
					});
					state.sessions.delete(sessionId);
					state.messages.delete(sessionId);
					state.statuses.delete(sessionId);
					state.cancellationBarriers.delete(sessionId);
					for (const [permissionId, permission] of state.permissions) {
						if (permission.sessionID === sessionId)
							state.permissions.delete(permissionId);
					}
					await Promise.all([
						runtime.deleteSession(sessionId),
						saveMessages(state),
					]);
					sessionLog(sessionId).info({ event: "session.deleted" });
					closeSessionLog(sessionId);
					return json(res, true);
				}
				if (suffix === "/message" && req.method === "GET") {
					const messages = state.messages.get(sessionId) ?? [];
					const requestedLimit = Number(url.searchParams.get("limit"));
					const limit =
						Number.isSafeInteger(requestedLimit) && requestedLimit > 0
							? Math.min(requestedLimit, MAX_MESSAGES_PER_SESSION)
							: messages.length;
					return json(res, messages.slice(-limit));
				}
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
					const submitted = enqueuePrompt(state, runtime, meta, {
						...body,
						agent: "build",
						parts: [
							{
								type: "text",
								text: "Analyze this project and create or update AGENTS.md with concise, project-specific instructions for coding agents.",
							},
						],
					});
					await submitted.accepted;
					void submitted.completion;
					return json(res, true);
				}
				if (suffix === "/command" && req.method === "POST") {
					const body = await readJson(req);
					if (body.command !== "gigacode-debugger") {
						return errorJson(
							res,
							400,
							`unsupported Gigacode command: ${String(body.command ?? "")}`,
						);
					}
					const completed = now();
					const messageId = ascendingOpenCodeId("msg");
					const parentId =
						typeof body.messageID === "string"
							? body.messageID
							: ascendingOpenCodeId("msg");
					const info = assistantInfo(meta, messageId, parentId, completed);
					const inspector = debuggerUrl(sessionId);
					const part = {
						id: ascendingOpenCodeId("prt"),
						sessionID: sessionId,
						messageID: messageId,
						type: "text",
						text: `Rivet inspector: ${inspector}`,
						time: { start: completed, end: completed },
					};
					const message = { info, parts: [part] };
					const messages = state.messages.get(sessionId) ?? [];
					messages.push(message);
					state.messages.set(sessionId, messages);
					state.emit({
						type: "command.executed",
						properties: {
							name: body.command,
							sessionID: sessionId,
							arguments:
								typeof body.arguments === "string" ? body.arguments : "",
							messageID: messageId,
						},
					});
					state.emit({
						type: "message.updated",
						properties: { sessionID: sessionId, info },
					});
					state.emit({
						type: "message.part.updated",
						properties: { sessionID: sessionId, part, time: completed },
					});
					await saveMessages(state);
					if (process.env.GIGACODE_DISABLE_OPEN_URL !== "1") openUrl(inspector);
					return json(res, message);
				}
				if (
					(suffix === "/message" || suffix === "/prompt_async") &&
					req.method === "POST"
				) {
					const body = await readJson(req);
					const submitted = enqueuePrompt(state, runtime, meta, body);
					await submitted.accepted;
					if (suffix === "/prompt_async") {
						return noContent(res);
					}
					return json(res, await submitted.completion);
				}
				if (suffix === "/shell" && req.method === "POST") {
					const body = await readJson(req);
					const message = await runShellCommand(state, runtime, meta, body);
					return json(res, message.info);
				}
				if (suffix === "/abort" && req.method === "POST") {
					return json(res, await abortPromptQueue(state, runtime, meta));
				}
				const legacyPermissionMatch = suffix.match(/^\/permissions\/([^/]+)$/);
				if (legacyPermissionMatch && req.method === "POST") {
					const permissionId = decodeURIComponent(
						legacyPermissionMatch[1] as string,
					);
					const permission = state.permissions.get(permissionId);
					if (!permission || permission.sessionID !== sessionId)
						return errorJson(res, 404, "permission not found");
					const body = await readJson(req);
					const reply =
						body.response === "always"
							? "always"
							: body.response === "once"
								? "once"
								: "reject";
					const client = await runtime.client();
					await client.vm
						.getForId(runtimeActorId(meta))
						.respondPermission(permission.actorSessionId, permission.id, reply);
					state.permissions.delete(permissionId);
					state.emit({
						type: "permission.replied",
						properties: {
							sessionID: sessionId,
							requestID: permissionId,
							reply,
						},
					});
					return json(res, true);
				}
				if (["/children", "/diff", "/todo"].includes(suffix))
					return json(res, []);
				if (suffix === "/summarize" && req.method === "POST")
					return errorJson(
						res,
						501,
						"AgentOS does not yet expose conversation compaction",
					);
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
				const permissionSession = state.sessions.get(permission.sessionID);
				if (!permissionSession) return errorJson(res, 404, "session not found");
				const reply =
					body.reply === "always"
						? "always"
						: body.reply === "once"
							? "once"
							: "reject";
				await client.vm
					.getForId(runtimeActorId(permissionSession))
					.respondPermission(permission.actorSessionId, permission.id, reply);
				state.permissions.delete(permissionId);
				state.emit({
					type: "permission.replied",
					properties: {
						sessionID: permission.sessionID,
						requestID: permissionId,
						reply,
					},
				});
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

async function gigacodeEnginePids(): Promise<number[]> {
	if (process.platform !== "linux") return [];
	const entries = await readdir("/proc", { withFileTypes: true }).catch(
		() => [],
	);
	const storageMarker = `RIVETKIT_STORAGE_PATH=${RIVET_STORAGE_PATH}`;
	const portMarker = `RIVET__GUARD__PORT=${RIVET_PORT}`;
	const matches = await Promise.all(
		entries.flatMap((entry) => {
			if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) return [];
			const pid = Number(entry.name);
			if (pid === process.pid) return [];
			return [
				Promise.all([
					readFile(`/proc/${pid}/comm`, "utf8"),
					readFile(`/proc/${pid}/environ`, "utf8"),
				])
					.then(([comm, environment]) => {
						const variables = environment.split("\0");
						return comm.trim() === "rivet-engine" &&
							variables.includes(storageMarker) &&
							variables.includes(portMarker)
							? pid
							: undefined;
					})
					.catch(() => undefined),
			];
		}),
	);
	return matches.filter((pid): pid is number => pid !== undefined);
}

async function stopRivetEngine(): Promise<void> {
	let pids = await gigacodeEnginePids();
	for (const pid of pids) {
		try {
			process.kill(pid, "SIGTERM");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
		}
	}
	const deadline = Date.now() + 5_000;
	while (pids.some(processExists) && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	pids = pids.filter(processExists);
	for (const pid of pids) {
		try {
			process.kill(pid, "SIGKILL");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
		}
	}
}

type DaemonHealth = {
	healthy: true;
	version: string;
	rivetEndpoint: string;
	rivetReady?: boolean;
	rivetStartupStage?: string;
	modelCatalogStage?: string;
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

async function printStartupLogUntil(
	startOffset: number,
	ready: Promise<Response>,
): Promise<void> {
	const log = await open(LOG_FILE, "r");
	let offset = startOffset;
	let pending = "";
	let settled = false;
	const settlement = ready.then(
		() => {
			settled = true;
		},
		() => {
			settled = true;
		},
	);
	const printAvailable = async () => {
		const { size } = await log.stat();
		while (offset < size) {
			const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, size - offset));
			const { bytesRead } = await log.read(
				buffer,
				0,
				buffer.length,
				offset,
			);
			if (bytesRead === 0) break;
			offset += bytesRead;
			pending += buffer.subarray(0, bytesRead).toString("utf8");
			const lines = pending.split("\n");
			pending = lines.pop() ?? "";
			for (const line of lines) {
				if (line.startsWith("[gigacode]")) console.error(line);
			}
		}
	};
	try {
		while (!settled) {
			await printAvailable();
			await Promise.race([
				settlement,
				new Promise((resolve) => setTimeout(resolve, 100)),
			]);
		}
		await printAvailable();
		if (pending.startsWith("[gigacode]")) console.error(pending);
		const response = await ready;
		if (!response.ok) {
			throw new Error(
				`Gigacode provider bootstrap failed (${response.status}); see ${LOG_FILE}`,
			);
		}
		await response.arrayBuffer();
	} finally {
		await log.close();
	}
}

async function startDaemon(detached: boolean): Promise<number | undefined> {
	const running = await daemonHealth();
	if (running) return;
	if (!detached) {
		await runDaemon();
		return;
	}
	await mkdir(STATE_DIR, { recursive: true });
	console.error(`[gigacode] starting the local daemon; log: ${LOG_FILE}`);
	const log = await open(LOG_FILE, "a", 0o600);
	const startupLogOffset = (await log.stat()).size;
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
		const health = await daemonHealth();
		if (health) {
			console.error(
				`[gigacode] OpenCode API is ready; ${health.rivetStartupStage ?? "Rivet startup is continuing in the background"}`,
			);
			return startupLogOffset;
		}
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
		const runtime = new RivetRuntime();
		const modelCatalog = new GlobalModelCatalog(runtime);
		const server = await serveCompat(state, runtime, modelCatalog);
		void runtime.start().catch((error) => {
			console.error("Gigacode Rivet runtime failed to initialize", error);
		});
		modelCatalog.start();
		let shuttingDown = false;
		const exitCleanly = () => {
			if (shuttingDown) return;
			shuttingDown = true;
			void (async () => {
				for (const meta of state.sessions.values()) {
					if (!state.promptQueues.has(meta.id)) continue;
					await abortPromptQueue(state, runtime, meta).catch((error) =>
						console.error(`failed to cancel active turn for ${meta.id}`, error),
					);
				}
				if (state.messagesLoaded) {
					await saveMessages(state).catch((error) =>
						console.error("failed to persist Gigacode state", error),
					);
				}
				closeAllSessionLogs();
				server.close();
				server.closeAllConnections();
				await runtime
					.shutdown()
					.catch((error) => console.error("failed to stop RivetKit", error));
				process.exit(0);
			})();
		};
		process.once("SIGINT", exitCleanly);
		process.once("SIGTERM", exitCleanly);
		startupLog(`OpenCode API is listening at ${API_ENDPOINT}`);
		startupLog(`Rivet engine will listen at ${RIVET_ENDPOINT}`);
		console.warn(
			`[gigacode] each active host project is mounted read-write at ${WORKSPACE_MOUNT_PATH}; this is not a security boundary`,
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
	const startupLogOffset = await startDaemon(true);
	if (startupLogOffset !== undefined) {
		const providerReady = fetch(`${API_ENDPOINT}/opencode/provider`, {
			signal: AbortSignal.timeout(STARTUP_TIMEOUT_MS),
		});
		await printStartupLogUntil(startupLogOffset, providerReady);
	}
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
	const directory = canonicalDirectory(process.cwd());
	const handle = client.vm.getOrCreate(workspaceKey(directory), {
		createWithInput: actorCreateInput(directory),
	});
	await handle.resolve();
	const connection = handle.connect();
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
			cwd: WORKSPACE_MOUNT_PATH,
			env: SESSION_ENV,
		});
	} catch (error) {
		shellError = error;
	}
	const cleanup = await Promise.allSettled([
		Promise.resolve().then(() => connection.dispose()),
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
			const health = await daemonHealth();
			console.log(
				JSON.stringify(
					{
						running: Boolean(health),
						pid,
						apiEndpoint: API_ENDPOINT,
						rivetEndpoint: RIVET_ENDPOINT,
						rivetReady: health?.rivetReady ?? false,
						rivetStartupStage: health?.rivetStartupStage,
						modelCatalogStage: health?.modelCatalogStage,
						startupLog: LOG_FILE,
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
