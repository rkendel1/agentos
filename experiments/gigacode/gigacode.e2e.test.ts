import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import {
	mkdir,
	mkdtemp,
	open,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { resolve } from "node:path";
import { type Fixture, LLMock } from "@copilotkit/llmock";
import { createOpencodeClient } from "@opencode-ai/sdk";
import { createOpencodeClient as createV2OpencodeClient } from "@opencode-ai/sdk/v2";
import { createClient } from "@rivet-dev/agentos/client";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { TmuxTerminal } from "./tmux-terminal";

const ROOT = resolve(import.meta.dirname, "../..");
const ENTRYPOINT = resolve(import.meta.dirname, "gigacode.ts");
const TSX_IMPORT = createRequire(import.meta.url).resolve("tsx");
const OPENCODE_BIN = resolve(import.meta.dirname, "node_modules/.bin/opencode");
const GLOBAL_GIGACODE_BIN = resolve(homedir(), ".local/bin/gigacode");
const RESPONSE_TEXT = "GIGACODE_E2E_OK";
const QUEUE_FIRST_RESPONSE = "GIGACODE_QUEUE_FIRST_OK";
const QUEUE_SECOND_RESPONSE = "GIGACODE_QUEUE_SECOND_OK";
const CANCEL_FOLLOWUP_RESPONSE = "GIGACODE_CANCEL_FOLLOWUP_OK";
const TOOL_FINAL_RESPONSE = "GIGACODE_TOOL_FINAL_OK";
const TUI_QUEUE_FIRST_RESPONSE = "GIGACODE_TUI_QUEUE_FIRST_OK";
const TUI_QUEUE_SECOND_RESPONSE = "GIGACODE_TUI_QUEUE_SECOND_OK";
const MAX_DAEMON_LOG_BYTES = 1024 * 1024;

type RunningDaemon = {
	apiUrl: string;
	env: NodeJS.ProcessEnv;
	logs: () => string;
	stateDir: string;
};

type StartedGigacode = {
	cliOutput: string;
	daemon: RunningDaemon;
};

async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolveReady, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolveReady);
	});
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("could not allocate a local test port");
	}
	await new Promise<void>((resolveClosed, reject) =>
		server.close((error) => (error ? reject(error) : resolveClosed())),
	);
	return address.port;
}

function appendLog(current: string, chunk: Buffer): string {
	const next = current + chunk.toString("utf8");
	return next.length > MAX_DAEMON_LOG_BYTES
		? next.slice(-MAX_DAEMON_LOG_BYTES)
		: next;
}

async function within<T>(
	promise: Promise<T>,
	label: string,
	daemon: RunningDaemon,
	timeoutMs = 30_000,
): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<T>((_, reject) => {
				timer = setTimeout(
					() =>
						reject(
							new Error(
								`${label} timed out after ${timeoutMs}ms:\n${daemon.logs()}`,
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

async function startGigacode(mockUrl: string): Promise<StartedGigacode> {
	const apiPort = await freePort();
	const rivetPort = await freePort();
	const stateDir = await mkdtemp(resolve(tmpdir(), "gigacode-e2e-"));
	const claudeConfigDir = resolve(stateDir, "host-claude");
	const codexHome = resolve(stateDir, "host-codex");
	const piHome = resolve(stateDir, "host-pi");
	await mkdir(claudeConfigDir);
	await mkdir(codexHome);
	await mkdir(piHome);
	await writeFile(
		resolve(claudeConfigDir, ".credentials.json"),
		`${JSON.stringify({
			gigacodeTest: "claude-host-credentials",
			claudeAiOauth: {
				accessToken: "sk-ant-oat01-gigacode-e2e",
				refreshToken: "sk-ant-ort01-gigacode-e2e",
				expiresAt: Date.now() + 60 * 60 * 1_000,
				scopes: ["user:inference"],
				subscriptionType: "max",
				rateLimitTier: null,
			},
		})}\n`,
	);
	await writeFile(
		resolve(codexHome, "auth.json"),
		'{"gigacodeTest":"codex-host-credentials"}\n',
	);
	await writeFile(
		resolve(piHome, "settings.json"),
		'{"gigacodeTest":"pi-host-configuration"}\n',
	);
	const pluginPath =
		process.env.AGENTOS_PLUGIN_BIN ??
		resolve(ROOT, "target/debug/libagentos_actor_plugin.so");
	const sidecarPath =
		process.env.AGENTOS_SIDECAR_BIN ??
		resolve(ROOT, "target/debug/agentos-sidecar");
	for (const path of [pluginPath, sidecarPath]) {
		if (!existsSync(path)) {
			throw new Error(
				`Gigacode E2E requires ${path}; build the native AgentOS artifacts first`,
			);
		}
	}

	const mockPort = Number(new URL(mockUrl).port);
	const env: NodeJS.ProcessEnv = {
		...process.env,
		AGENTOS_PLUGIN_BIN: pluginPath,
		AGENTOS_SIDECAR_BIN: sidecarPath,
		GIGACODE_PORT: String(apiPort),
		GIGACODE_RIVET_PORT: String(rivetPort),
		GIGACODE_STATE_DIR: stateDir,
		GIGACODE_WORKSPACE: ROOT,
		GIGACODE_SOFTWARE_DIR: resolve(homedir(), ".local/share/gigacode/software"),
		GIGACODE_LOOPBACK_EXEMPT_PORTS: String(mockPort),
		GIGACODE_NETWORK_PERMISSION: "allow",
		GIGACODE_CLAUDE_CONFIG_DIR: claudeConfigDir,
		GIGACODE_CODEX_HOME: codexHome,
		GIGACODE_PI_HOME: piHome,
		GIGACODE_OPENCODE_BIN: OPENCODE_BIN,
		GIGACODE_DISABLE_OPEN_URL: "1",
		GIGACODE_SESSION_ENV_JSON: JSON.stringify({
			ANTHROPIC_BASE_URL: mockUrl,
			CLAUDE_CODE_TRACE_ADAPTER_MESSAGES:
				process.env.GIGACODE_E2E_TRACE === "1" ? "1" : "0",
			GIGACODE_TUI_SHELL_VALUE: "GIGACODE_TUI_SHELL_OK",
		}),
		GIGACODE_PI_API_KEY: "mock-key",
		GIGACODE_PI_BASE_URL: mockUrl,
	};
	const daemon: RunningDaemon = {
		apiUrl: `http://127.0.0.1:${apiPort}/opencode`,
		env,
		logs: () => {
			try {
				return readFileSync(resolve(stateDir, "daemon.log"), "utf8");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
				throw error;
			}
		},
		stateDir,
	};
	const child = spawn(
		process.execPath,
		[
			"--import",
			TSX_IMPORT,
			ENTRYPOINT,
			"run",
			"--model",
			"claude/default",
			"Return the deterministic test response.",
		],
		{
			cwd: ROOT,
			stdio: ["ignore", "pipe", "pipe"],
			env,
		},
	);
	let output = "";
	child.stdout?.on("data", (chunk: Buffer) => {
		output = appendLog(output, chunk);
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		output = appendLog(output, chunk);
	});

	const status = await within(
		new Promise<number | null>((resolveExit, reject) => {
			child.once("error", reject);
			child.once("exit", resolveExit);
		}),
		"gigacode run with daemon autospawn",
		daemon,
		120_000,
	).catch((error) => {
		child.kill("SIGKILL");
		return stopDaemon(daemon).then(
			() => Promise.reject(error),
			(cleanupError) =>
				Promise.reject(
					new Error(
						`${String(error)}\nstartup cleanup failed: ${String(cleanupError)}`,
					),
				),
		);
	});
	if (status !== 0) {
		const error = new Error(
			`gigacode run exited with status ${status}:\n${output}\n${daemon.logs()}`,
		);
		await stopDaemon(daemon).catch((cleanupError) => {
			error.message += `\nstartup cleanup failed: ${String(cleanupError)}`;
		});
		throw error;
	}
	const health = await fetch(`${daemon.apiUrl}/global/health`, {
		signal: AbortSignal.timeout(1_000),
	});
	if (!health.ok) {
		const error = new Error(
			`Gigacode client exited without a healthy daemon:\n${output}\n${daemon.logs()}`,
		);
		await stopDaemon(daemon).catch((cleanupError) => {
			error.message += `\nstartup cleanup failed: ${String(cleanupError)}`;
		});
		throw error;
	}
	return { cliOutput: output, daemon };
}

async function stopDaemon(daemon: RunningDaemon | undefined): Promise<void> {
	if (!daemon) return;
	await terminateDaemon(daemon);
	await rm(daemon.stateDir, { recursive: true, force: true });
}

async function terminateDaemon(daemon: RunningDaemon): Promise<void> {
	const health = await fetch(`${daemon.apiUrl}/global/health`)
		.then((response) => response.json() as Promise<{ rivetEndpoint?: string }>)
		.catch(() => undefined);
	const pid = Number(
		(await readFile(resolve(daemon.stateDir, "daemon.pid"), "utf8")).trim(),
	);
	process.kill(pid, "SIGTERM");
	const deadline = Date.now() + 30_000;
	while (Date.now() < deadline) {
		try {
			process.kill(pid, 0);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ESRCH") break;
			throw error;
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	try {
		process.kill(pid, 0);
		throw new Error(`Gigacode daemon shutdown timed out:\n${daemon.logs()}`);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
	}
	if (health?.rivetEndpoint) {
		const engine = await fetch(`${health.rivetEndpoint}/health`, {
			signal: AbortSignal.timeout(1_000),
		}).catch(() => undefined);
		if (engine?.ok) {
			throw new Error(
				`Gigacode daemon exited but its Rivet engine remained at ${health.rivetEndpoint}`,
			);
		}
	}
}

async function restartDaemon(daemon: RunningDaemon): Promise<void> {
	await terminateDaemon(daemon);
	const log = await open(resolve(daemon.stateDir, "daemon.log"), "a", 0o600);
	const child = spawn(
		process.execPath,
		["--import", TSX_IMPORT, ENTRYPOINT, "daemon"],
		{
			cwd: ROOT,
			detached: true,
			stdio: ["ignore", log.fd, log.fd],
			env: daemon.env,
		},
	);
	child.unref();
	await log.close();
	const deadline = Date.now() + 60_000;
	while (Date.now() < deadline) {
		try {
			const response = await fetch(`${daemon.apiUrl}/global/health`, {
				signal: AbortSignal.timeout(1_000),
			});
			if (response.ok) return;
		} catch {
			// The old socket may still be closing or the restarted engine is starting.
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error(`Gigacode daemon did not restart:\n${daemon.logs()}`);
}

async function readSessionLog(
	daemon: RunningDaemon,
	sessionId: string,
	ready: (records: Array<Record<string, unknown>>) => boolean = () => true,
): Promise<Array<Record<string, unknown>>> {
	const path = resolve(daemon.stateDir, "session-logs", `${sessionId}.jsonl`);
	const deadline = Date.now() + 10_000;
	let raw = "";
	while (Date.now() < deadline) {
		try {
			raw = await readFile(path, "utf8");
			if (raw.trim()) {
				const records = raw
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line) as Record<string, unknown>);
				if (ready(records)) return records;
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error(`session log was not written at ${path}:\n${raw}`);
}

async function activeActorIds(daemon: RunningDaemon): Promise<string[]> {
	const healthResponse = await fetch(`${daemon.apiUrl}/global/health`);
	if (!healthResponse.ok) {
		throw new Error(`Gigacode health failed: ${healthResponse.status}`);
	}
	const health = (await healthResponse.json()) as { rivetEndpoint: string };
	const response = await fetch(
		`${health.rivetEndpoint}/actors?namespace=default&name=vm`,
	);
	if (!response.ok) {
		throw new Error(`Rivet actor list failed: ${response.status}`);
	}
	const body = (await response.json()) as {
		actors?: Array<{ actor_id: string; destroy_ts?: number | null }>;
	};
	return (body.actors ?? [])
		.filter((actor) => !actor.destroy_ts)
		.map((actor) => actor.actor_id)
		.sort();
}

async function sessionActorId(
	daemon: RunningDaemon,
	sessionId: string,
): Promise<string> {
	const records = await readSessionLog(daemon, sessionId, (items) =>
		items.some(
			(record) =>
				record.event === "rivet.actor.resolved" &&
				typeof record.actorId === "string",
		),
	);
	const actorId = records.find(
		(record) => record.event === "rivet.actor.resolved",
	)?.actorId;
	if (typeof actorId !== "string") {
		throw new Error(`session ${sessionId} did not log its workspace actor ID`);
	}
	return actorId;
}

async function waitForCondition(
	condition: () => Promise<boolean> | boolean,
	label: string,
	daemon: RunningDaemon,
	timeoutMs = 90_000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await condition()) return;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error(`${label} timed out after ${timeoutMs}ms:\n${daemon.logs()}`);
}

async function postPromptAsync(
	daemon: RunningDaemon,
	sessionId: string,
	text: string,
): Promise<Response> {
	return fetch(`${daemon.apiUrl}/session/${sessionId}/prompt_async`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			model: { providerID: "claude", modelID: "default" },
			parts: [{ type: "text", text }],
		}),
	});
}

async function readSseUntil(
	response: Response,
	predicate: (value: unknown) => boolean,
	timeoutMs = 10_000,
): Promise<Array<{ id?: string; value: unknown }>> {
	if (!response.body) throw new Error("SSE response has no body");
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	const records: Array<{ id?: string; value: unknown }> = [];
	let buffer = "";
	const deadline = Date.now() + timeoutMs;
	try {
		while (Date.now() < deadline) {
			const remaining = deadline - Date.now();
			let timer: NodeJS.Timeout | undefined;
			const result = await Promise.race([
				reader.read(),
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() => reject(new Error("SSE read timed out")),
						remaining,
					);
				}),
			]).finally(() => {
				if (timer) clearTimeout(timer);
			});
			if (result.done) break;
			buffer += decoder.decode(result.value, { stream: true });
			for (;;) {
				const boundary = buffer.indexOf("\n\n");
				if (boundary === -1) break;
				const block = buffer.slice(0, boundary);
				buffer = buffer.slice(boundary + 2);
				const data = block
					.split("\n")
					.filter((line) => line.startsWith("data:"))
					.map((line) => line.slice(5).trimStart())
					.join("\n");
				if (!data) continue;
				const id = block
					.split("\n")
					.find((line) => line.startsWith("id:"))
					?.slice(3)
					.trim();
				const value: unknown = JSON.parse(data);
				records.push({ ...(id ? { id } : {}), value });
				if (predicate(value)) return records;
			}
		}
		throw new Error(
			`SSE predicate was not satisfied: ${JSON.stringify(records)}`,
		);
	} finally {
		await reader.cancel().catch(() => undefined);
	}
}

describe("Gigacode OpenCode remote API", () => {
	let mock: LLMock;
	let daemon: RunningDaemon;
	let cliOutput: string;
	let cliSessionId: string;
	let sdkSessionId: string;
	let piModelID: string;
	let piModelName: string;

	beforeAll(async () => {
		const fixtures: Fixture[] = [
			{
				match: {
					predicate: (request) =>
						request.messages.at(-1)?.role === "tool" &&
						JSON.stringify(request.messages).includes("GIGACODE_TOOL_STREAM"),
				},
				response: { content: TOOL_FINAL_RESPONSE },
			},
			{
				match: { userMessage: "GIGACODE_TOOL_STREAM" },
				response: {
					toolCalls: [
						{
							name: "Bash",
							arguments: '{"command":"printf GIGACODE_TOOL_EXECUTION_OK"}',
						},
					],
				},
			},
			{
				match: { userMessage: "GIGACODE_QUEUE_FIRST" },
				response: { content: QUEUE_FIRST_RESPONSE },
				latency: 750,
			},
			{
				match: { userMessage: "GIGACODE_QUEUE_SECOND" },
				response: { content: QUEUE_SECOND_RESPONSE },
			},
			{
				match: { userMessage: "GIGACODE_CANCEL_SLOW" },
				response: { content: "THIS_RESPONSE_MUST_BE_CANCELLED" },
				latency: 10_000,
			},
			{
				match: { userMessage: "GIGACODE_TUI_CANCEL" },
				response: { content: "THIS_TUI_RESPONSE_MUST_BE_CANCELLED" },
				latency: 10_000,
			},
			{
				match: { userMessage: "GIGACODE_TUI_QUEUE_FIRST" },
				response: { content: TUI_QUEUE_FIRST_RESPONSE },
				latency: 2_000,
			},
			{
				match: { userMessage: "GIGACODE_TUI_QUEUE_SECOND" },
				response: { content: TUI_QUEUE_SECOND_RESPONSE },
			},
			{
				match: {
					predicate: (request) =>
						JSON.stringify(request.messages.at(-1)).includes(
							"GIGACODE_CANCEL_FOLLOWUP",
						),
				},
				response: { content: CANCEL_FOLLOWUP_RESPONSE },
			},
			{
				match: { predicate: () => true },
				response: { content: RESPONSE_TEXT },
			},
		];
		mock = new LLMock({ port: 0, logLevel: "silent" });
		mock.addFixtures(fixtures);
		const mockUrl = await mock.start();
		({ cliOutput, daemon } = await startGigacode(mockUrl));
		const sessions = (await (
			await fetch(
				`${daemon.apiUrl}/session?directory=${encodeURIComponent(ROOT)}`,
			)
		).json()) as Array<{ id: string }>;
		cliSessionId = sessions[0]?.id as string;
	}, 90_000);

	afterAll(async () => {
		await stopDaemon(daemon);
		await mock?.stop();
	}, 45_000);

	test("autospawns the daemon and prompts through the Gigacode CLI", async () => {
		expect(cliOutput).toContain(RESPONSE_TEXT);
		expect(cliOutput).toContain("[gigacode] starting the local daemon; log:");
		expect(cliOutput).toContain(
			"[gigacode] loading AgentOS and RivetKit modules",
		);
		expect(cliOutput).toContain(
			"[gigacode] SQLite session coordinator is ready",
		);
		expect(cliOutput).toContain(
			"[gigacode] discovering models from AgentOS harnesses",
		);
		expect(cliOutput).not.toContain('"service":"gigacode"');
		const startupOutput = daemon.logs();
		expect(startupOutput).toContain("[gigacode] OpenCode API is listening at");
		expect(startupOutput).toContain(
			"[gigacode] loading AgentOS and RivetKit modules",
		);
		expect(startupOutput).toContain(
			"[gigacode] SQLite session coordinator is ready",
		);
		expect(startupOutput).toContain(
			"[gigacode] discovering models from AgentOS harnesses",
		);
		expect(mock.getRequests().length).toBeGreaterThan(0);
		const client = createOpencodeClient({ baseUrl: daemon.apiUrl });
		const listed = await within(
			client.session.list(),
			"CLI session.list",
			daemon,
		);
		expect(listed.error).toBeUndefined();
		expect(listed.data).toHaveLength(1);
		expect(
			(listed.data?.[0] as { providerID?: string } | undefined)?.providerID,
		).toBe("claude");
		expect(listed.data?.[0]?.id).toBe(cliSessionId);
	}, 90_000);

	test("serves the exact v2 SDK bootstrap, file search, and debugger command", async () => {
		const client = createV2OpencodeClient({
			baseUrl: daemon.apiUrl,
			directory: ROOT,
		});
		const health = await within(
			client.global.health(),
			"v2 global.health",
			daemon,
		);
		expect(health.error).toBeUndefined();
		expect(health.data?.healthy).toBe(true);
		const providers = await within(
			client.provider.list(),
			"v2 provider.list",
			daemon,
		);
		expect(providers.error).toBeUndefined();
		expect(providers.data?.all).toHaveLength(4);
		expect(providers.data?.all[0]?.source).toBe("env");
		const files = await within(
			client.v2.fs.find({
				location: { directory: ROOT },
				query: "gigacode.ts",
				type: "file",
				limit: "10",
			}),
			"v2 fs.find",
			daemon,
		);
		expect(files.error).toBeUndefined();
		expect(files.data?.data.map((entry) => entry.path)).toContain(
			"experiments/gigacode/gigacode.ts",
		);
		const commands = await within(
			client.command.list(),
			"v2 command.list",
			daemon,
		);
		expect(commands.data).toContainEqual(
			expect.objectContaining({ name: "gigacode-debugger" }),
		);
		const sessions = await client.session.list();
		const commandSessionId = sessions.data?.[0]?.id;
		expect(commandSessionId).toBeTruthy();
		const executed = await fetch(
			`${daemon.apiUrl}/session/${commandSessionId}/command`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					command: "gigacode-debugger",
					arguments: "",
				}),
			},
		);
		expect(executed.ok, await executed.clone().text()).toBe(true);
		expect(await executed.text()).toContain("Rivet inspector");
		const diff = await fetch(`${daemon.apiUrl}/vcs/diff?mode=git`);
		expect(diff.ok).toBe(true);
		expect(await diff.json()).toEqual([]);
	}, 30_000);

	test("replays SSE events by ID and filters session events by directory", async () => {
		const sessions = (await (
			await fetch(
				`${daemon.apiUrl}/session?directory=${encodeURIComponent(ROOT)}`,
			)
		).json()) as Array<{ id: string }>;
		const rootSessionId = sessions[0]?.id;
		expect(rootSessionId).toBeTruthy();
		const eventUrl = `${daemon.apiUrl}/event?directory=${encodeURIComponent(ROOT)}`;
		const firstResponse = await fetch(eventUrl);
		const firstEvents = readSseUntil(firstResponse, (value) => {
			const event = value as {
				type?: string;
				properties?: { info?: { title?: string } };
			};
			return (
				event.type === "session.updated" &&
				event.properties?.info?.title === "SSE first"
			);
		});
		await fetch(`${daemon.apiUrl}/session/${rootSessionId}`, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ title: "SSE first" }),
		});
		const firstRecords = await firstEvents;
		const firstUpdated = firstRecords.find((record) => {
			const event = record.value as { type?: string };
			return event.type === "session.updated";
		});
		expect(firstUpdated?.id).toBeTruthy();
		expect((firstUpdated?.value as { id?: string } | undefined)?.id).toBe(
			firstUpdated?.id,
		);

		await fetch(`${daemon.apiUrl}/session/${rootSessionId}`, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ title: "SSE replayed" }),
		});
		const replayResponse = await fetch(eventUrl, {
			headers: { "last-event-id": firstUpdated?.id as string },
		});
		const replayed = await readSseUntil(replayResponse, (value) => {
			const event = value as {
				type?: string;
				properties?: { info?: { title?: string } };
			};
			return (
				event.type === "session.updated" &&
				event.properties?.info?.title === "SSE replayed"
			);
		});
		expect(
			replayed.some(
				(record) => Number(record.id) > Number(firstUpdated?.id as string),
			),
		).toBe(true);

		const otherDirectory = resolve(daemon.stateDir, "sse-other");
		await mkdir(otherDirectory);
		const otherSession = (await (
			await fetch(
				`${daemon.apiUrl}/session?directory=${encodeURIComponent(otherDirectory)}`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ title: "SSE other" }),
				},
			)
		).json()) as { id: string };
		const filteredResponse = await fetch(eventUrl);
		const filteredEvents = readSseUntil(filteredResponse, (value) => {
			const event = value as {
				type?: string;
				properties?: { info?: { title?: string } };
			};
			return (
				event.type === "session.updated" &&
				event.properties?.info?.title === "SSE root final"
			);
		});
		await fetch(`${daemon.apiUrl}/session/${otherSession.id}`, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ title: "SSE must be filtered" }),
		});
		await fetch(`${daemon.apiUrl}/session/${rootSessionId}`, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ title: "SSE root final" }),
		});
		const filtered = await filteredEvents;
		expect(JSON.stringify(filtered)).not.toContain("SSE must be filtered");
		const removed = await fetch(`${daemon.apiUrl}/session/${otherSession.id}`, {
			method: "DELETE",
		});
		expect(removed.ok).toBe(true);
	}, 60_000);

	test("opens a shell in the cwd workspace actor without creating another", async () => {
		const actorsBefore = await activeActorIds(daemon);
		const child = spawn(
			process.execPath,
			["--import", TSX_IMPORT, ENTRYPOINT, "shell"],
			{
				cwd: ROOT,
				stdio: ["pipe", "pipe", "pipe"],
				env: daemon.env,
			},
		);
		let output = "";
		child.stdout?.on("data", (chunk: Buffer) => {
			output = appendLog(output, chunk);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			output = appendLog(output, chunk);
		});
		child.stdin?.end("printf 'GIGACODE_SHELL_OK\\n'\nexit\n");
		const status = await within(
			new Promise<number | null>((resolveExit, reject) => {
				child.once("error", reject);
				child.once("exit", resolveExit);
			}),
			"gigacode shell",
			daemon,
			90_000,
		);
		expect(status, output).toBe(0);
		expect(output).toContain("GIGACODE_SHELL_OK");

		const deadline = Date.now() + 10_000;
		let actorsAfter = await activeActorIds(daemon);
		while (
			Date.now() < deadline &&
			JSON.stringify(actorsAfter) !== JSON.stringify(actorsBefore)
		) {
			await new Promise((resolve) => setTimeout(resolve, 100));
			actorsAfter = await activeActorIds(daemon);
		}
		expect(actorsAfter).toEqual(actorsBefore);
	}, 120_000);

	test("lists harnesses, creates and lists a Rivet actor, and prompts through AgentOS", async () => {
		const client = createOpencodeClient({ baseUrl: daemon.apiUrl });
		const healthResponse = await fetch(`${daemon.apiUrl}/global/health`);
		expect(healthResponse.ok).toBe(true);
		const health = (await healthResponse.json()) as {
			rivetEndpoint: string;
			workspaceRoot: string;
			rivetStartupStage: string;
			modelCatalogStage: string;
		};
		expect(health).toMatchObject({
			workspaceRoot: "/workspace",
			rivetStartupStage: "Rivet runtime is ready",
		});

		const providers = await within(
			client.provider.list(),
			"provider.list",
			daemon,
		);
		expect(providers.error).toBeUndefined();
		const readyHealth = (await (
			await fetch(`${daemon.apiUrl}/global/health`)
		).json()) as { modelCatalogStage: string };
		expect(readyHealth.modelCatalogStage).toBe("model catalog is ready");
		expect(providers.data?.all.map((provider) => provider.id).sort()).toEqual([
			"claude",
			"codex",
			"opencode",
			"pi",
		]);
		const piProvider = providers.data?.all.find(
			(provider) => provider.id === "pi",
		) as
			| { models?: Record<string, { id?: string; name?: string }> }
			| undefined;
		const piModels = Object.values(piProvider?.models ?? {});
		expect(piModels.length, daemon.logs()).toBeGreaterThan(1);
		expect(piModels.some((model) => model.id?.startsWith("anthropic/"))).toBe(
			true,
		);
		const piTestModel =
			piModels.find(
				(model) => model.id === "anthropic/claude-3-5-haiku-latest",
			) ??
			piModels.find((model) => model.id?.startsWith("anthropic/")) ??
			piModels[0];
		piModelID = piTestModel?.id as string;
		piModelName = piTestModel?.name as string;
		expect(piModelID).toBeTruthy();
		expect(piModelName).toBeTruthy();
		const cache = JSON.parse(
			await readFile(resolve(daemon.stateDir, "models.json"), "utf8"),
		) as { version?: number; providers?: Record<string, unknown> };
		expect(cache.version).toBe(1);
		expect(Object.keys(cache.providers ?? {}).sort()).toEqual([
			"claude",
			"codex",
			"opencode",
			"pi",
		]);

		const initial = await within(
			client.session.list(),
			"initial session.list",
			daemon,
		);
		expect(initial.error).toBeUndefined();
		expect(initial.data?.map((session) => session.id)).toEqual([cliSessionId]);

		const created = await within(
			client.session.create({ body: { title: "LLMock E2E" } }),
			"session.create",
			daemon,
			60_000,
		);
		expect(created.error, daemon.logs()).toBeUndefined();
		const sessionId = created.data?.id;
		expect(sessionId).toBeTruthy();
		sdkSessionId = sessionId as string;
		const sdkActorId = await sessionActorId(daemon, sdkSessionId);
		const cliActorId = await sessionActorId(daemon, cliSessionId);
		expect(sdkSessionId).not.toBe(sdkActorId);
		expect(sdkActorId).toBe(cliActorId);

		const listed = await within(
			client.session.list(),
			"populated session.list",
			daemon,
		);
		expect(listed.data?.map((session) => session.id)).toContain(sessionId);
		const coordinators = (await (
			await fetch(
				`${health.rivetEndpoint}/actors?namespace=default&name=coordinator`,
			)
		).json()) as {
			actors?: Array<{ actor_id: string; destroy_ts?: number | null }>;
		};
		const coordinatorId = coordinators.actors?.find(
			(actor) => !actor.destroy_ts,
		)?.actor_id;
		expect(coordinatorId).toBeTruthy();
		const coordinatorSessions = await createClient<any>({
			endpoint: health.rivetEndpoint,
		})
			.coordinator.getForId(coordinatorId as string)
			.listSessions();
		expect(
			coordinatorSessions.map((session: { id: string }) => session.id),
		).toEqual(expect.arrayContaining([cliSessionId, sdkSessionId]));

		const actor = createClient<any>({
			endpoint: health.rivetEndpoint,
		}).vm.getForId(sdkActorId);
		expect(
			new TextDecoder().decode(
				await actor.readFile("/home/agentos/.claude/.credentials.json"),
			),
		).toContain("claude-host-credentials");
		expect(
			new TextDecoder().decode(
				await actor.readFile("/home/agentos/.codex/auth.json"),
			),
		).toContain("codex-host-credentials");
		expect(
			new TextDecoder().decode(
				await actor.readFile("/home/agentos/.pi/settings.json"),
			),
		).toContain("pi-host-configuration");
		expect(
			new TextDecoder().decode(
				await actor.readFile("/workspace/experiments/gigacode/package.json"),
			),
		).toContain("@rivet-dev/agentos-experiment-gigacode");
		await expect(actor.readFile("/host/etc/hosts")).rejects.toThrow();
		await actor.writeFile(
			"/home/agentos/.codex/gigacode-write-through",
			"credential refresh persistence",
		);
		expect(
			await readFile(
				resolve(daemon.stateDir, "host-codex/gigacode-write-through"),
				"utf8",
			),
		).toBe("credential refresh persistence");

		for (const turn of ["first", "second"]) {
			const prompted = await within(
				client.session.prompt({
					path: { id: sessionId as string },
					body: {
						model: { providerID: "claude", modelID: "default" },
						parts: [
							{
								type: "text",
								text: `Return the deterministic test response for the ${turn} turn.`,
							},
						],
					},
				}),
				`${turn} session.prompt`,
				daemon,
				60_000,
			).catch((error) => {
				throw new Error(
					`${String(error)}\nLLMock requests: ${JSON.stringify(mock.getRequests())}`,
				);
			});
			expect(prompted.error).toBeUndefined();
			expect(JSON.stringify(prompted.data)).toContain(RESPONSE_TEXT);
		}
		expect(mock.getRequests().length).toBeGreaterThan(0);

		const messages = await within(
			client.session.messages({ path: { id: sessionId as string } }),
			"session.messages",
			daemon,
		);
		expect(messages.error).toBeUndefined();
		expect(messages.data?.map((message) => message.info.role)).toEqual([
			"user",
			"assistant",
			"user",
			"assistant",
		]);
		const messageIds =
			messages.data?.map((message) => message.info.id as string) ?? [];
		expect(messageIds).toEqual([...messageIds].sort());
		expect(
			messageIds.every((id) => /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/.test(id)),
		).toBe(true);
		const records = await readSessionLog(
			daemon,
			sdkSessionId,
			(items) =>
				items.filter((record) => record.event === "prompt.completed").length ===
				2,
		);
		expect(
			records.filter((record) => record.event === "prompt.completed"),
		).toHaveLength(2);
		expect(
			records.filter((record) => record.event === "agentos.session.created"),
		).toHaveLength(1);
	}, 180_000);

	test("queues promptAsync turns in FIFO order and reports busy until both finish", async () => {
		const client = createOpencodeClient({ baseUrl: daemon.apiUrl });
		const created = await within(
			client.session.create({ body: { title: "FIFO E2E" } }),
			"FIFO session.create",
			daemon,
			60_000,
		);
		const sessionId = created.data?.id as string;
		const first = await postPromptAsync(
			daemon,
			sessionId,
			"GIGACODE_QUEUE_FIRST",
		);
		expect(first.status, await first.clone().text()).toBe(204);
		const second = await postPromptAsync(
			daemon,
			sessionId,
			"GIGACODE_QUEUE_SECOND",
		);
		expect(second.status, await second.clone().text()).toBe(204);

		const earlyStatus = (await (
			await fetch(`${daemon.apiUrl}/session/status`)
		).json()) as Record<string, { type: string }>;
		expect(earlyStatus[sessionId]?.type).toBe("busy");
		const earlyMessages = (await (
			await fetch(`${daemon.apiUrl}/session/${sessionId}/message`)
		).json()) as Array<{ info: { role: string }; parts: unknown[] }>;
		expect(earlyMessages.map((message) => message.info.role)).toEqual([
			"user",
			"assistant",
			"user",
			"assistant",
		]);
		expect(earlyMessages[1]?.parts).toEqual([]);
		expect(earlyMessages[3]?.parts).toEqual([]);

		await waitForCondition(
			async () => {
				const statuses = (await (
					await fetch(`${daemon.apiUrl}/session/status`)
				).json()) as Record<string, { type: string }>;
				return statuses[sessionId]?.type === "idle";
			},
			"FIFO session idle",
			daemon,
			120_000,
		);
		const completed = (await (
			await fetch(`${daemon.apiUrl}/session/${sessionId}/message`)
		).json()) as Array<{
			info: { id: string; role: string };
			parts: Array<{ type?: string; text?: string }>;
		}>;
		expect(completed[1]?.parts.map((part) => part.text).join("")).toContain(
			QUEUE_FIRST_RESPONSE,
		);
		expect(completed[3]?.parts.map((part) => part.text).join("")).toContain(
			QUEUE_SECOND_RESPONSE,
		);
		const log = await readSessionLog(
			daemon,
			sessionId,
			(records) =>
				records.filter((record) => record.event === "prompt.completed")
					.length === 2,
		);
		const completedPrompts = log.filter(
			(record) => record.event === "prompt.completed",
		);
		expect(completedPrompts).toHaveLength(2);
		expect(completedPrompts[0]?.messageId).toBe(completed[1]?.info.id);
		expect(completedPrompts[1]?.messageId).toBe(completed[3]?.info.id);
	}, 180_000);

	test("streams a tool call, answers its permission, and records the result", async () => {
		const client = createOpencodeClient({ baseUrl: daemon.apiUrl });
		const created = await within(
			client.session.create({ body: { title: "Tool and permission E2E" } }),
			"tool session.create",
			daemon,
			60_000,
		);
		const sessionId = created.data?.id as string;
		const prompt = client.session.prompt({
			path: { id: sessionId },
			body: {
				model: { providerID: "claude", modelID: "default" },
				parts: [{ type: "text", text: "GIGACODE_TOOL_STREAM" }],
			},
		});
		let permissionId = "";
		await waitForCondition(
			async () => {
				const response = await fetch(`${daemon.apiUrl}/permission`);
				const permissions = (await response.json()) as Array<{
					id: string;
					sessionID: string;
				}>;
				permissionId =
					permissions.find((item) => item.sessionID === sessionId)?.id ?? "";
				return Boolean(permissionId);
			},
			"tool permission request",
			daemon,
			90_000,
		);
		const reply = await fetch(
			`${daemon.apiUrl}/permission/${encodeURIComponent(permissionId)}/reply`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ reply: "once" }),
			},
		);
		expect(reply.ok, await reply.clone().text()).toBe(true);
		const result = await within(prompt, "tool session.prompt", daemon, 90_000);
		expect(result.error, daemon.logs()).toBeUndefined();
		expect(JSON.stringify(result.data)).toContain(TOOL_FINAL_RESPONSE);
		const messages = await within(
			client.session.messages({ path: { id: sessionId } }),
			"tool session.messages",
			daemon,
		);
		const assistant = messages.data?.[1];
		expect(assistant?.parts.some((part) => part.type === "tool")).toBe(true);
		expect(JSON.stringify(assistant)).toContain("GIGACODE_TOOL_EXECUTION_OK");
		expect(JSON.stringify(assistant)).toContain(TOOL_FINAL_RESPONSE);
		const pending = await fetch(`${daemon.apiUrl}/permission`).then(
			(response) => response.json() as Promise<Array<{ sessionID: string }>>,
		);
		expect(pending.some((item) => item.sessionID === sessionId)).toBe(false);
	}, 180_000);

	test("cancels an active turn and resumes the same AgentOS session", async () => {
		const client = createOpencodeClient({ baseUrl: daemon.apiUrl });
		const created = await within(
			client.session.create({ body: { title: "Cancellation E2E" } }),
			"cancel session.create",
			daemon,
			60_000,
		);
		const sessionId = created.data?.id as string;
		const requestCount = mock.getRequests().length;
		const submitted = await postPromptAsync(
			daemon,
			sessionId,
			"GIGACODE_CANCEL_SLOW",
		);
		expect(submitted.status, await submitted.clone().text()).toBe(204);
		await waitForCondition(
			() =>
				mock.getRequests().length > requestCount &&
				JSON.stringify(mock.getRequests().slice(requestCount)).includes(
					"GIGACODE_CANCEL_SLOW",
				),
			"slow LLMock request",
			daemon,
			90_000,
		);
		const aborted = await within(
			client.session.abort({ path: { id: sessionId } }),
			"session.abort",
			daemon,
		);
		expect(aborted.error).toBeUndefined();
		expect(aborted.data).toBe(true);
		await waitForCondition(
			async () => {
				const statuses = (await (
					await fetch(`${daemon.apiUrl}/session/status`)
				).json()) as Record<string, { type: string }>;
				return statuses[sessionId]?.type === "idle";
			},
			"cancelled session idle",
			daemon,
			30_000,
		);
		let messages = (await (
			await fetch(`${daemon.apiUrl}/session/${sessionId}/message`)
		).json()) as Array<{ info: { role: string; error?: { name?: string } } }>;
		expect(messages[1]?.info.error?.name).toBe("MessageAbortedError");

		const resumed = await within(
			client.session.prompt({
				path: { id: sessionId },
				body: {
					model: { providerID: "claude", modelID: "default" },
					parts: [{ type: "text", text: "GIGACODE_CANCEL_FOLLOWUP" }],
				},
			}),
			"post-cancel session.prompt",
			daemon,
			90_000,
		);
		expect(resumed.error, daemon.logs()).toBeUndefined();
		const resumedJson = JSON.stringify(resumed.data);
		if (!resumedJson.includes(CANCEL_FOLLOWUP_RESPONSE)) {
			const recentMockMessages = mock
				.getRequests()
				.slice(-4)
				.map((request) => ({
					fixture: request.response.fixture?.match,
					messages: request.body?.messages?.slice(-3),
				}));
			throw new Error(
				`post-cancel response was ${resumedJson}\nLLMock messages: ${JSON.stringify(recentMockMessages)}\n${daemon.logs()}`,
			);
		}
		messages = (await (
			await fetch(`${daemon.apiUrl}/session/${sessionId}/message`)
		).json()) as Array<{ info: { role: string; error?: { name?: string } } }>;
		expect(messages.map((message) => message.info.role)).toEqual([
			"user",
			"assistant",
			"user",
			"assistant",
		]);
		const log = await readSessionLog(daemon, sessionId, (records) =>
			records.some((record) => record.event === "prompt.completed"),
		);
		expect(
			log.filter((record) => record.event === "agentos.session.created"),
		).toHaveLength(1);
		expect(log).toContainEqual(
			expect.objectContaining({
				event: "agentos.turn.cancel_started",
			}),
		);
		expect(log).toContainEqual(
			expect.objectContaining({
				event: "agentos.turn.cancelled",
			}),
		);
		expect(
			log.some(
				(record) => record.event === "agentos.session.transcript_handoff",
			),
		).toBe(false);
	}, 180_000);

	test("resumes a logical session after a daemon restart", async () => {
		const beforeClient = createOpencodeClient({ baseUrl: daemon.apiUrl });
		const persistedBefore = await within(
			beforeClient.session.messages({ path: { id: sdkSessionId } }),
			"pre-restart session.messages",
			daemon,
		);
		expect(persistedBefore.error).toBeUndefined();
		const before = await readSessionLog(daemon, sdkSessionId);
		const createdBefore = before.filter(
			(record) => record.event === "agentos.session.created",
		);
		expect(createdBefore.length).toBeGreaterThan(0);

		await restartDaemon(daemon);
		const client = createOpencodeClient({ baseUrl: daemon.apiUrl });
		const providerStarted = performance.now();
		const warmProviders = await within(
			client.provider.list(),
			"warm provider.list",
			daemon,
			2_000,
		);
		expect(warmProviders.error).toBeUndefined();
		expect(performance.now() - providerStarted).toBeLessThan(1_000);
		const listed = await within(
			client.session.list(),
			"resumed session.list",
			daemon,
		);
		expect(listed.data?.map((session) => session.id)).toContain(sdkSessionId);
		const persistedAfter = await within(
			client.session.messages({ path: { id: sdkSessionId } }),
			"post-restart session.messages",
			daemon,
		);
		expect(persistedAfter.data).toEqual(persistedBefore.data);

		const prompted = await within(
			client.session.prompt({
				path: { id: sdkSessionId },
				body: {
					model: { providerID: "claude", modelID: "default" },
					parts: [
						{
							type: "text",
							text: "Return the deterministic response after resuming.",
						},
					],
				},
			}),
			"resumed session.prompt",
			daemon,
			90_000,
		);
		expect(prompted.error, daemon.logs()).toBeUndefined();
		expect(JSON.stringify(prompted.data)).toContain(RESPONSE_TEXT);

		const after = await readSessionLog(
			daemon,
			sdkSessionId,
			(items) =>
				items.filter((record) => record.event === "prompt.completed").length ===
				3,
		);
		const promptStarts = after.filter(
			(record) => record.event === "agentos.prompt.started",
		);
		const createdAfter = after.filter(
			(record) => record.event === "agentos.session.created",
		);
		expect(createdAfter).toHaveLength(createdBefore.length + 1);
		expect(promptStarts.at(-1)?.actorSessionId).toBe(
			createdAfter.at(-1)?.actorSessionId,
		);
		expect(after).toContainEqual(
			expect.objectContaining({
				event: "agentos.session.transcript_handoff",
			}),
		);
		expect(
			after.filter((record) => record.event === "prompt.completed"),
		).toHaveLength(3);
	}, 180_000);

	test("prompts Pi through the OpenCode SDK", async () => {
		const client = createOpencodeClient({ baseUrl: daemon.apiUrl });
		const created = await within(
			client.session.create({ body: { title: "Pi SDK E2E" } }),
			"Pi session.create",
			daemon,
			60_000,
		);
		expect(created.error).toBeUndefined();
		const sessionId = created.data?.id as string;
		const prompted = await within(
			client.session.prompt({
				path: { id: sessionId },
				body: {
					model: { providerID: "pi", modelID: piModelID },
					parts: [
						{ type: "text", text: "Return the deterministic test response." },
					],
				},
			}),
			"Pi session.prompt",
			daemon,
			90_000,
		);
		expect(prompted.error, daemon.logs()).toBeUndefined();
		expect(JSON.stringify(prompted.data)).toContain(RESPONSE_TEXT);
		const records = await readSessionLog(daemon, sessionId);
		expect(records).toContainEqual(
			expect.objectContaining({
				event: "agentos.session.model.selected",
				model: piModelID,
			}),
		);
	}, 120_000);

	test("switches harnesses in one OpenCode session with a bounded transcript handoff", async () => {
		const client = createOpencodeClient({ baseUrl: daemon.apiUrl });
		const created = await within(
			client.session.create({ body: { title: "Harness handoff E2E" } }),
			"handoff session.create",
			daemon,
			60_000,
		);
		const sessionId = created.data?.id as string;
		const claude = await within(
			client.session.prompt({
				path: { id: sessionId },
				body: {
					model: { providerID: "claude", modelID: "default" },
					parts: [{ type: "text", text: "GIGACODE_HANDOFF_CLAUDE" }],
				},
			}),
			"pre-handoff Claude prompt",
			daemon,
			90_000,
		);
		expect(claude.error).toBeUndefined();
		const pi = await within(
			client.session.prompt({
				path: { id: sessionId },
				body: {
					model: { providerID: "pi", modelID: piModelID },
					parts: [{ type: "text", text: "GIGACODE_HANDOFF_PI" }],
				},
			}),
			"Claude-to-Pi handoff prompt",
			daemon,
			120_000,
		);
		expect(pi.error, daemon.logs()).toBeUndefined();
		expect(JSON.stringify(pi.data)).toContain(RESPONSE_TEXT);
		const log = await readSessionLog(daemon, sessionId, (records) =>
			records.some(
				(record) => record.event === "agentos.session.harness_switched",
			),
		);
		expect(log).toContainEqual(
			expect.objectContaining({
				event: "agentos.session.harness_switched",
				from: "claude",
				to: "pi",
			}),
		);
		expect(
			log.filter((record) => record.event === "agentos.session.created"),
		).toHaveLength(2);
	}, 180_000);

	test("runs shell mode commands through the OpenCode SDK", async () => {
		const client = createOpencodeClient({ baseUrl: daemon.apiUrl });
		const created = await within(
			client.session.create({ body: { title: "Shell SDK E2E" } }),
			"shell session.create",
			daemon,
			60_000,
		);
		const sessionId = created.data?.id as string;
		const shell = await within(
			client.session.shell({
				path: { id: sessionId },
				body: {
					agent: "build",
					model: { providerID: "claude", modelID: "default" },
					command: "printf GIGACODE_SDK_SHELL_OK && pwd",
				},
			}),
			"session.shell",
			daemon,
			90_000,
		);
		expect(shell.error, daemon.logs()).toBeUndefined();
		expect(shell.data?.role).toBe("assistant");
		const messages = await within(
			client.session.messages({ path: { id: sessionId } }),
			"shell session.messages",
			daemon,
		);
		expect(messages.data?.map((message) => message.info.role)).toEqual([
			"user",
			"assistant",
		]);
		const tool = messages.data?.[1]?.parts[0];
		expect(JSON.stringify(tool)).toContain("GIGACODE_SDK_SHELL_OK");
		expect(JSON.stringify(tool)).toContain("/workspace");
		expect(tool).toMatchObject({
			type: "tool",
			tool: "bash",
			state: { status: "completed" },
		});

		const failed = await within(
			client.session.shell({
				path: { id: sessionId },
				body: {
					agent: "build",
					model: { providerID: "claude", modelID: "default" },
					command: "printf GIGACODE_EXPECTED_FAILURE >&2; exit 7",
				},
			}),
			"failed session.shell",
			daemon,
			30_000,
		);
		expect(failed.error).toBeUndefined();
		const afterFailure = await within(
			client.session.messages({ path: { id: sessionId } }),
			"failed shell session.messages",
			daemon,
		);
		expect(afterFailure.data?.[3]?.parts[0]).toMatchObject({
			type: "tool",
			state: { status: "error" },
		});
		expect(JSON.stringify(afterFailure.data?.[3])).toContain(
			"GIGACODE_EXPECTED_FAILURE",
		);
	}, 120_000);

	test("cancels a long shell command and runs another command in the same session", async () => {
		const client = createOpencodeClient({ baseUrl: daemon.apiUrl });
		const created = await within(
			client.session.create({ body: { title: "Shell cancellation E2E" } }),
			"shell cancel session.create",
			daemon,
			60_000,
		);
		const sessionId = created.data?.id as string;
		const running = fetch(`${daemon.apiUrl}/session/${sessionId}/shell`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				agent: "build",
				model: { providerID: "claude", modelID: "default" },
				command: "exec sleep 30",
			}),
		});
		await waitForCondition(
			async () => {
				const statuses = (await (
					await fetch(`${daemon.apiUrl}/session/status`)
				).json()) as Record<string, { type: string }>;
				return statuses[sessionId]?.type === "busy";
			},
			"shell busy status",
			daemon,
			30_000,
		);
		const aborted = await within(
			client.session.abort({ path: { id: sessionId } }),
			"shell session.abort",
			daemon,
			30_000,
		);
		expect(aborted.data).toBe(true);
		const cancelledResponse = await within(
			running,
			"cancelled shell response",
			daemon,
			30_000,
		);
		expect(cancelledResponse.ok, await cancelledResponse.clone().text()).toBe(
			true,
		);
		const resumed = await within(
			client.session.shell({
				path: { id: sessionId },
				body: {
					agent: "build",
					model: { providerID: "claude", modelID: "default" },
					command: "printf GIGACODE_AFTER_SHELL_CANCEL",
				},
			}),
			"post-cancel session.shell",
			daemon,
			30_000,
		);
		expect(resumed.error).toBeUndefined();
		const messages = await within(
			client.session.messages({ path: { id: sessionId } }),
			"post-cancel shell messages",
			daemon,
		);
		expect(JSON.stringify(messages.data)).toContain(
			"GIGACODE_AFTER_SHELL_CANCEL",
		);
	}, 120_000);

	test("uses one daemon and one actor per cwd for multiple sessions", async () => {
		const pidBefore = Number(
			(await readFile(resolve(daemon.stateDir, "daemon.pid"), "utf8")).trim(),
		);
		const otherWorkspace = resolve(daemon.stateDir, "other-workspace");
		await mkdir(otherWorkspace);
		await writeFile(
			resolve(otherWorkspace, "workspace-marker.txt"),
			"WORKSPACE_TWO",
		);
		const response = await fetch(
			`${daemon.apiUrl}/session?directory=${encodeURIComponent(otherWorkspace)}`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ title: "Second workspace" }),
			},
		);
		expect(response.ok, await response.clone().text()).toBe(true);
		const session = (await response.json()) as {
			id: string;
			directory: string;
		};
		expect(session.directory).toBe(otherWorkspace);
		const actorsAfterFirst = await activeActorIds(daemon);
		const secondResponse = await fetch(
			`${daemon.apiUrl}/session?directory=${encodeURIComponent(otherWorkspace)}`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ title: "Second session, same workspace" }),
			},
		);
		expect(secondResponse.ok, await secondResponse.clone().text()).toBe(true);
		const secondSession = (await secondResponse.json()) as { id: string };
		const actorsAfterSecond = await activeActorIds(daemon);
		expect(actorsAfterSecond).toEqual(actorsAfterFirst);
		const actorId = await sessionActorId(daemon, session.id);
		expect(await sessionActorId(daemon, secondSession.id)).toBe(actorId);
		const health = (await (
			await fetch(`${daemon.apiUrl}/global/health`)
		).json()) as { workspaceRoot: string };
		expect(health.workspaceRoot).toBe("/workspace");
		const pidAfter = Number(
			(await readFile(resolve(daemon.stateDir, "daemon.pid"), "utf8")).trim(),
		);
		expect(pidAfter).toBe(pidBefore);
		const actor = createClient<any>({
			endpoint: `http://127.0.0.1:${daemon.env.GIGACODE_RIVET_PORT}`,
		}).vm.getForId(actorId);
		expect(
			new TextDecoder().decode(
				await actor.readFile("/workspace/workspace-marker.txt"),
			),
		).toBe("WORKSPACE_TWO");
		await expect(
			actor.readFile("/workspace/experiments/gigacode/package.json"),
		).rejects.toThrow();
		for (const sessionId of [session.id, secondSession.id]) {
			const deleted = await fetch(`${daemon.apiUrl}/session/${sessionId}`, {
				method: "DELETE",
			});
			expect(deleted.ok).toBe(true);
		}
		expect(await activeActorIds(daemon)).toEqual(actorsAfterSecond);
	}, 120_000);

	test("keeps three Claude turns ordered in the real OpenCode TUI", async () => {
		const terminal = await TmuxTerminal.launch({
			command: [GLOBAL_GIGACODE_BIN],
			cwd: ROOT,
			env: daemon.env,
		});
		try {
			await terminal.waitForText("Build · Claude Code Claude Code", {
				timeoutMs: 30_000,
			});
			const prompts = ["ORDER_USER_1", "ORDER_USER_2", "ORDER_USER_3"];
			for (const [index, prompt] of prompts.entries()) {
				await terminal.type(prompt);
				await terminal.press("Enter");
				await terminal.waitForTextOccurrences(RESPONSE_TEXT, index + 1, {
					timeoutMs: 120_000,
				});
				await terminal.waitForTextAbsent("esc interrupt", {
					timeoutMs: 30_000,
				});
				const snapshot = await terminal.snapshot(`claude-turn-${index + 1}`);
				console.log(
					`\n--- terminal snapshot: ${snapshot.label} ---\n${snapshot.text}\n`,
				);
			}
			const snapshot = await terminal.snapshot("claude-three-turn-order");
			const responseIndexes: number[] = [];
			let responseIndex = snapshot.text.indexOf(RESPONSE_TEXT);
			while (responseIndex !== -1) {
				responseIndexes.push(responseIndex);
				responseIndex = snapshot.text.indexOf(
					RESPONSE_TEXT,
					responseIndex + RESPONSE_TEXT.length,
				);
			}
			const promptIndexes = prompts.map((prompt) =>
				snapshot.text.indexOf(prompt),
			);
			expect(responseIndexes).toHaveLength(3);
			expect(promptIndexes.every((index) => index >= 0)).toBe(true);
			expect([
				promptIndexes[0],
				responseIndexes[0],
				promptIndexes[1],
				responseIndexes[1],
				promptIndexes[2],
				responseIndexes[2],
			]).toEqual(
				[
					promptIndexes[0],
					responseIndexes[0],
					promptIndexes[1],
					responseIndexes[1],
					promptIndexes[2],
					responseIndexes[2],
				].toSorted((left, right) => left - right),
			);
			expect(snapshot.text).not.toContain("esc interrupt");

			await terminal.type("/gigacode-debugger");
			await terminal.press("Enter");
			// The first Enter accepts the custom command from autocomplete; the
			// second submits it, matching OpenCode 1.17.18's real TUI behavior.
			await terminal.press("Enter");
			await terminal.waitForText("Rivet inspector", { timeoutMs: 30_000 });
			const debuggerSnapshot = await terminal.snapshot("debugger-command");
			console.log(
				`\n--- terminal snapshot: ${debuggerSnapshot.label} ---\n${debuggerSnapshot.text}\n`,
			);
			expect(debuggerSnapshot.text).toContain("Rivet inspector");

			await terminal.type("/diff");
			await terminal.press("Enter");
			await new Promise((resolve) => setTimeout(resolve, 500));
			const diffSnapshot = await terminal.snapshot("empty-diff");
			console.log(
				`\n--- terminal snapshot: ${diffSnapshot.label} ---\n${diffSnapshot.text}\n`,
			);
			expect(diffSnapshot.text).not.toContain("panic:");
		} finally {
			await terminal.close();
		}
	}, 180_000);

	test("cancels and queues turns through the real OpenCode TUI", async () => {
		const terminal = await TmuxTerminal.launch({
			command: [GLOBAL_GIGACODE_BIN],
			cwd: ROOT,
			env: daemon.env,
		});
		try {
			await terminal.waitForText("Build · Claude Code Claude Code", {
				timeoutMs: 30_000,
			});
			await terminal.type("GIGACODE_TUI_CANCEL");
			await terminal.press("Enter");
			await terminal.waitForText("esc interrupt", { timeoutMs: 90_000 });
			await terminal.press("Escape");
			await terminal.waitForText("esc again to interrupt", {
				timeoutMs: 30_000,
			});
			await terminal.press("Escape");
			await terminal.waitForTextAbsent("esc again to interrupt", {
				timeoutMs: 30_000,
				stableMs: 500,
			});
			const cancelled = await terminal.snapshot("tui-turn-cancelled");
			console.log(
				`\n--- terminal snapshot: ${cancelled.label} ---\n${cancelled.text}\n`,
			);
			expect(cancelled.text).not.toContain(
				"THIS_TUI_RESPONSE_MUST_BE_CANCELLED",
			);

			await terminal.type("GIGACODE_CANCEL_FOLLOWUP");
			await terminal.press("Enter");
			await terminal.waitForText(CANCEL_FOLLOWUP_RESPONSE, {
				timeoutMs: 120_000,
			});
			await terminal.waitForTextAbsent("esc interrupt", { timeoutMs: 30_000 });

			await terminal.type("GIGACODE_TUI_QUEUE_FIRST");
			await terminal.press("Enter");
			await terminal.waitForText("esc interrupt", { timeoutMs: 30_000 });
			await terminal.type("GIGACODE_TUI_QUEUE_SECOND");
			await terminal.press("Enter");
			await terminal.waitForText(TUI_QUEUE_FIRST_RESPONSE, {
				timeoutMs: 120_000,
			});
			await terminal.waitForText(TUI_QUEUE_SECOND_RESPONSE, {
				timeoutMs: 120_000,
			});
			await terminal.waitForTextAbsent("esc interrupt", { timeoutMs: 30_000 });
			const queued = await terminal.snapshot("tui-turns-queued");
			console.log(
				`\n--- terminal snapshot: ${queued.label} ---\n${queued.text}\n`,
			);
			const order = [
				queued.text.indexOf("GIGACODE_TUI_QUEUE_FIRST"),
				queued.text.indexOf(TUI_QUEUE_FIRST_RESPONSE),
				queued.text.indexOf("GIGACODE_TUI_QUEUE_SECOND"),
				queued.text.indexOf(TUI_QUEUE_SECOND_RESPONSE),
			];
			expect(order.every((index) => index >= 0)).toBe(true);
			expect(order).toEqual([...order].sort((left, right) => left - right));
			expect(queued.text).not.toContain("THIS_TUI_RESPONSE_MUST_BE_CANCELLED");
		} finally {
			await terminal.close();
		}
	}, 300_000);

	test("drives the real OpenCode TUI, selects Pi, and receives a response", async () => {
		const terminal = await TmuxTerminal.launch({
			command: [GLOBAL_GIGACODE_BIN],
			cwd: ROOT,
			env: daemon.env,
		});
		const showSnapshot = async (label: string) => {
			const snapshot = await terminal.snapshot(label);
			console.log(`\n--- terminal snapshot: ${label} ---\n${snapshot.text}\n`);
			return snapshot.text;
		};
		try {
			await terminal.waitForText("Ask anything", { timeoutMs: 30_000 });
			expect(await showSnapshot("01-ready")).toContain("Claude Code");

			await terminal.type("/models");
			await terminal.press("Enter");
			await terminal.waitForText("Select model");
			expect(await showSnapshot("02-model-selector")).toContain("Pi");

			await terminal.type(piModelName);
			await terminal.waitForTextAbsent("AI21: Jamba Large 1.7");
			await terminal.waitForText(piModelName);
			expect(await showSnapshot("03-pi-filtered")).toContain(piModelName);
			await terminal.press("Enter");
			await terminal.waitForText(/Build · .* Pi/);
			expect(await showSnapshot("04-pi-selected")).toMatch(/Build · .* Pi/);

			const prompt = "Return the deterministic test response.";
			await terminal.type(prompt);
			await terminal.waitForText(prompt);
			expect(await showSnapshot("05-prompt-entered")).toContain(prompt);
			await terminal.press("Enter");
			await terminal.waitForText(RESPONSE_TEXT, { timeoutMs: 120_000 });
			await terminal.waitForTextAbsent("esc interrupt", { timeoutMs: 30_000 });
			expect(await showSnapshot("06-pi-response")).toContain(RESPONSE_TEXT);
		} finally {
			await terminal.close();
		}
	}, 180_000);

	test("runs ! shell mode in the real OpenCode TUI", async () => {
		const terminal = await TmuxTerminal.launch({
			command: [GLOBAL_GIGACODE_BIN],
			cwd: ROOT,
			env: daemon.env,
		});
		try {
			await terminal.waitForText("Build · Claude Code Claude Code", {
				timeoutMs: 30_000,
			});
			await terminal.type("!printenv GIGACODE_TUI_SHELL_VALUE");
			await terminal.press("Enter");
			await terminal.waitForText("GIGACODE_TUI_SHELL_OK", {
				timeoutMs: 90_000,
			});
			const snapshot = await terminal.snapshot("shell-mode-complete");
			console.log(
				`\n--- terminal snapshot: ${snapshot.label} ---\n${snapshot.text}\n`,
			);
			expect(snapshot.text).toContain("GIGACODE_TUI_SHELL_OK");
		} finally {
			await terminal.close();
		}
	}, 120_000);

	test("deletes SDK and CLI sessions from the coordinator", async () => {
		const client = createOpencodeClient({ baseUrl: daemon.apiUrl });
		const listed = await within(
			client.session.list(),
			"cleanup session.list",
			daemon,
		);
		expect(listed.data?.map((session) => session.id)).toContain(sdkSessionId);
		expect(listed.data?.map((session) => session.id)).toContain(cliSessionId);
		for (const session of listed.data ?? []) {
			const records = await readSessionLog(daemon, session.id);
			expect(records.every((record) => record.sessionId === session.id)).toBe(
				true,
			);
			const events = records.map((record) => record.event);
			expect(
				records.some(
					(record) =>
						record.event === "rivet.actor.resolved" &&
						typeof record.durationMs === "number",
				),
			).toBe(true);
			if (
				events.includes("prompt.completed") ||
				events.includes("agentos.shell.completed")
			) {
				expect(
					records.some(
						(record) =>
							(record.event === "agentos.prompt.completed" ||
								record.event === "agentos.shell.completed") &&
							typeof record.durationMs === "number",
					),
				).toBe(true);
			}
			const removed = await within(
				client.session.delete({ path: { id: session.id } }),
				`session.delete(${session.id})`,
				daemon,
			);
			expect(removed.data).toBe(true);
		}
		const final = await within(
			client.session.list(),
			"final session.list",
			daemon,
		);
		expect(final.data).toEqual([]);
		const health = (await (
			await fetch(`${daemon.apiUrl}/global/health`)
		).json()) as { rivetEndpoint: string };
		const coordinatorActors = (await (
			await fetch(
				`${health.rivetEndpoint}/actors?namespace=default&name=coordinator`,
			)
		).json()) as {
			actors?: Array<{ actor_id: string; destroy_ts?: number | null }>;
		};
		const coordinatorId = coordinatorActors.actors?.find(
			(actor) => !actor.destroy_ts,
		)?.actor_id as string;
		const coordinatorRows = await createClient<any>({
			endpoint: health.rivetEndpoint,
		})
			.coordinator.getForId(coordinatorId)
			.listSessions();
		expect(coordinatorRows).toEqual([]);
		expect((await activeActorIds(daemon)).length).toBeGreaterThan(0);
	}, 60_000);
});
