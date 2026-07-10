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
import { createClient } from "@rivet-dev/agentos/client";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { TmuxTerminal } from "./tmux-terminal";

const ROOT = resolve(import.meta.dirname, "../..");
const ENTRYPOINT = resolve(import.meta.dirname, "gigacode.ts");
const TSX_IMPORT = createRequire(import.meta.url).resolve("tsx");
const OPENCODE_BIN = resolve(import.meta.dirname, "node_modules/.bin/opencode");
const GLOBAL_GIGACODE_BIN = resolve(homedir(), ".local/bin/gigacode");
const RESPONSE_TEXT = "GIGACODE_E2E_OK";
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
		GIGACODE_SESSION_ENV_JSON: JSON.stringify({
			ANTHROPIC_BASE_URL: mockUrl,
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
		throw error;
	});
	if (status !== 0) {
		throw new Error(
			`gigacode run exited with status ${status}:\n${output}\n${daemon.logs()}`,
		);
	}
	const health = await fetch(`${daemon.apiUrl}/global/health`, {
		signal: AbortSignal.timeout(1_000),
	});
	if (!health.ok) {
		throw new Error(
			`Gigacode client exited without a healthy daemon:\n${output}\n${daemon.logs()}`,
		);
	}
	return { cliOutput: output, daemon };
}

async function stopDaemon(daemon: RunningDaemon | undefined): Promise<void> {
	if (!daemon) return;
	await terminateDaemon(daemon);
	await rm(daemon.stateDir, { recursive: true, force: true });
}

async function terminateDaemon(daemon: RunningDaemon): Promise<void> {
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
}

async function restartDaemon(daemon: RunningDaemon): Promise<void> {
	await terminateDaemon(daemon);
	const log = await open(resolve(daemon.stateDir, "daemon.log"), "a", 0o600);
	const child = spawn(GLOBAL_GIGACODE_BIN, ["daemon"], {
		cwd: ROOT,
		detached: true,
		stdio: ["ignore", log.fd, log.fd],
		env: daemon.env,
	});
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

describe("Gigacode OpenCode remote API", () => {
	let mock: LLMock;
	let daemon: RunningDaemon;
	let cliOutput: string;
	let cliSessionId: string;
	let sdkSessionId: string;

	beforeAll(async () => {
		const fixture: Fixture = {
			match: { predicate: () => true },
			response: { content: RESPONSE_TEXT },
		};
		mock = new LLMock({ port: 0, logLevel: "silent" });
		mock.addFixtures([fixture]);
		const mockUrl = await mock.start();
		({ cliOutput, daemon } = await startGigacode(mockUrl));
	}, 90_000);

	afterAll(async () => {
		await stopDaemon(daemon);
		await mock?.stop();
	}, 45_000);

	test("autospawns the daemon and prompts through the Gigacode CLI", async () => {
		expect(cliOutput).toContain(RESPONSE_TEXT);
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
		cliSessionId = listed.data?.[0]?.id as string;
		expect(cliSessionId).toBeTruthy();
	}, 90_000);

	test("opens a shell in a temporary actor and destroys it on exit", async () => {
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
		};
		expect(health).toMatchObject({ workspaceRoot: "/" });

		const providers = await within(
			client.provider.list(),
			"provider.list",
			daemon,
		);
		expect(providers.error).toBeUndefined();
		expect(providers.data?.all.map((provider) => provider.id).sort()).toEqual([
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

		const listed = await within(
			client.session.list(),
			"populated session.list",
			daemon,
		);
		expect(listed.data?.map((session) => session.id)).toContain(sessionId);

		const actor = createClient<any>({
			endpoint: health.rivetEndpoint,
		}).vm.getForId(sessionId as string);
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
				await actor.readFile(`${ROOT}/experiments/gigacode/package.json`),
			),
		).toContain("@rivet-dev/agentos-experiment-gigacode");
		expect(
			new TextDecoder().decode(
				await actor.readFile(`/host${ROOT}/experiments/gigacode/package.json`),
			),
		).toContain("@rivet-dev/agentos-experiment-gigacode");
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

	test("resumes the same AgentOS session after a daemon restart", async () => {
		const before = await readSessionLog(daemon, sdkSessionId);
		const created = before.find(
			(record) => record.event === "agentos.session.created",
		);
		const actorSessionId = created?.actorSessionId;
		expect(typeof actorSessionId).toBe("string");

		await restartDaemon(daemon);
		const client = createOpencodeClient({ baseUrl: daemon.apiUrl });
		const listed = await within(
			client.session.list(),
			"resumed session.list",
			daemon,
		);
		expect(listed.data?.map((session) => session.id)).toContain(sdkSessionId);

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
				items.some((record) => record.event === "agentos.session.reused") &&
				items.filter((record) => record.event === "prompt.completed").length ===
					3,
		);
		const reused = after.find(
			(record) => record.event === "agentos.session.reused",
		);
		expect(reused?.actorSessionId).toBe(actorSessionId);
		expect(
			after.filter((record) => record.event === "agentos.session.created"),
		).toHaveLength(1);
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
					model: { providerID: "pi", modelID: "default" },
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
	}, 120_000);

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
		expect(JSON.stringify(tool)).toContain(ROOT);
		expect(tool).toMatchObject({
			type: "tool",
			tool: "bash",
			state: { status: "completed" },
		});
	}, 120_000);

	test("uses one daemon while creating actors for different workspaces", async () => {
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
		const health = (await (
			await fetch(`${daemon.apiUrl}/global/health`)
		).json()) as { workspaceRoot: string };
		expect(health.workspaceRoot).toBe("/");
		const pidAfter = Number(
			(await readFile(resolve(daemon.stateDir, "daemon.pid"), "utf8")).trim(),
		);
		expect(pidAfter).toBe(pidBefore);
		const actor = createClient<any>({
			endpoint: `http://127.0.0.1:${daemon.env.GIGACODE_RIVET_PORT}`,
		}).vm.getForId(session.id);
		expect(
			new TextDecoder().decode(
				await actor.readFile(`${otherWorkspace}/workspace-marker.txt`),
			),
		).toBe("WORKSPACE_TWO");
		const deleted = await fetch(`${daemon.apiUrl}/session/${session.id}`, {
			method: "DELETE",
		});
		expect(deleted.ok).toBe(true);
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
		} finally {
			await terminal.close();
		}
	}, 180_000);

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
			expect(await showSnapshot("02-model-selector")).toContain("Pi Pi");

			await terminal.type("Pi");
			await terminal.waitForText(/\n\s+Pi\s+Pi\s*\n/);
			expect(await showSnapshot("03-pi-filtered")).toMatch(/\n\s+Pi\s+Pi\s*\n/);
			await terminal.press("Enter");
			await terminal.waitForText("Build · Pi Pi");
			expect(await showSnapshot("04-pi-selected")).toContain("Build · Pi Pi");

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

	test("deletes SDK and CLI sessions from the projected actor list", async () => {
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
			expect(records.map((record) => record.event)).toContain(
				"prompt.completed",
			);
			expect(
				records.some(
					(record) =>
						record.event === "rivet.actor.resolved" &&
						typeof record.durationMs === "number",
				),
			).toBe(true);
			expect(
				records.some(
					(record) =>
						record.event === "agentos.prompt.completed" &&
						typeof record.durationMs === "number",
				),
			).toBe(true);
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
	}, 60_000);
});
