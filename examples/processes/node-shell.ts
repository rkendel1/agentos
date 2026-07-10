import { createClient } from "@rivet-dev/agentos/client";
import { attachShell } from "@rivet-dev/agentos/node";
import type { registry } from "./server";

const client = createClient<typeof registry>({
	endpoint: "http://localhost:6420",
});
const agent = client.vm.getOrCreate("node-shell");
const connection = agent.connect();

try {
	process.exitCode = await attachShell(connection, {
		command: "bash",
		args: ["--input-backend", "minimal", "-i"],
		cwd: "/home/agentos",
	});
} finally {
	await connection.dispose();
}
