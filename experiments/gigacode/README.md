# Gigacode (AgentOS experiment)

This is the next-generation Gigacode experiment: the vanilla OpenCode TUI and
GUI backed by AgentOS actors over RivetKit.

```text
OpenCode attach
    -> Gigacode OpenCode-compatible API (:2468)
        -> RivetKit client
            -> one AgentOS actor per OpenCode session (:2469)
                -> one ACP session using Claude Code, Codex, Pi, or OpenCode
```

The implementation intentionally lives in one TypeScript entrypoint,
[`gigacode.ts`](./gigacode.ts). Running it with no subcommand is the client;
`daemon` is the server. The client health-checks and autospawns the daemon before
running `opencode attach`. `gigacode run ...` uses OpenCode's headless
`run --attach` mode against the same autospawned daemon.

The daemon is machine-wide rather than workspace-bound. It exposes the OpenCode
API before the Rivet engine finishes booting so OpenCode can render immediately.
Each OpenCode session then creates its own AgentOS actor with durable Rivet actor
creation input containing that session's cwd and workspace mount. Starting
Gigacode from another directory reuses the same daemon and does not restart
Rivet.

## Full-host local sandbox mode

**Gigacode intentionally has read-write access to the host filesystem. It is
not a security sandbox and must not be used to run untrusted prompts or
software.** This experiment exists to exercise the AgentOS sandbox API and
OpenCode integration against a local VM while retaining complete access to the
development machine.

Every AgentOS VM receives these mounts:

```text
Guest path                  Host path                         Access
<active workspace>          <active workspace>               read-write
/host                       /                                 read-write
/home/agentos/.claude       ~/.claude                         read-write
/home/agentos/.codex        ~/.codex                          read-write
/home/agentos/.pi           ~/.pi                             read-write
```

The `/host` mount exposes the real host filesystem using the daemon user's Unix
permissions; it does not grant root privileges. For example, `/etc/hosts` is
visible inside the VM as `/host/etc/hosts`, and `~/agent-os` is visible as
`/host/home/<user>/agent-os`. The active workspace is mounted a second time at
its original absolute path so coding tools can use their normal cwd without
rewriting paths.

Gigacode adds AgentOS system instructions explaining that commands execute in
the local AgentOS VM, not Docker, and that arbitrary host files are accessed
through `/host`. Writes through `/host` affect the real machine immediately.

## Run

From the repository root:

```bash
pnpm install
pnpm --filter @rivet-dev/agentos-experiment-gigacode... build
pnpm --dir experiments/gigacode gigacode
```

To install the `gigacode` command globally from this checkout, run the bundled
installer. It creates a self-contained production deployment under
`~/.local/share/gigacode` and writes a launcher to `~/.local/bin` by default:

```bash
pnpm --dir experiments/gigacode install-global
gigacode
gc
```

Set `GIGACODE_INSTALL_BIN_DIR` to choose a different executable directory or
`GIGACODE_INSTALL_ROOT` to choose a different runtime directory. The installer
also creates `gc` as a short alias for `gigacode`. The installed command does
not depend on the checkout's `node_modules` remaining present. The deployment
keeps a runtime archive and automatically restores its own `node_modules` if a
machine cleanup removes generated dependency trees.

Useful commands:

```bash
gigacode daemon             # foreground daemon
gigacode daemon start       # detached daemon
gigacode daemon status
gigacode daemon stop
gigacode shell             # fresh AgentOS actor, destroyed when the shell exits
gigacode shell sh          # optionally choose the guest command and arguments
gigacode run --model claude/default "Summarize this workspace"
gigacode debugger [actorID] # open the local Rivet inspector
```

`gigacode shell` creates a new temporary AgentOS actor with the same software,
mounts, credentials, environment, and workspace as normal Gigacode sessions. It
attaches the actor's PTY to the host terminal and destroys the actor when the
guest shell exits.

Configuration:

- `GIGACODE_PORT` — OpenCode-compatible API port (default `2468`)
- `GIGACODE_RIVET_PORT` — local Rivet engine port (default `2469`, deliberately
  not RivetKit's conventional `6420`)
- `GIGACODE_OPENCODE_BIN` — OpenCode executable (default `opencode`, with an
  `npx --yes opencode-ai` fallback)
- `GIGACODE_INSPECTOR_URL` — local inspector base URL (default
  `http://localhost:43708/`)
- `GIGACODE_WORKSPACE` — fallback directory when an OpenCode request does not
  send its cwd; it does not bind or restart the central daemon
- `GIGACODE_SESSION_ENV_JSON` — bounded JSON string map forwarded to every ACP
  harness session (for example, provider credentials or a test endpoint)
- `GIGACODE_LOOPBACK_EXEMPT_PORTS` — comma-separated host loopback ports made
  reachable from the AgentOS VM
- `GIGACODE_NETWORK_PERMISSION` — optional AgentOS network override, `allow` or
  `deny`; unset preserves AgentOS's restricted default policy
- `GIGACODE_SHARE_HOST_CREDENTIALS=0` — disable the default host credential
  mounts
- `GIGACODE_CREDENTIALS_READ_ONLY=1` — mount host credentials read-only; this
  prevents agent writes but may prevent OAuth refresh persistence
- `GIGACODE_CLAUDE_CONFIG_DIR` / `GIGACODE_CODEX_HOME` / `GIGACODE_PI_HOME` —
  override the host credential directories (defaults: `~/.claude`, `~/.codex`,
  and `~/.pi`)
- `GIGACODE_PI_API_KEY` / `GIGACODE_PI_BASE_URL` — optional Pi-only Anthropic
  provider overrides, primarily useful for local gateways and deterministic
  tests; these values are not added to other harness sessions
- `GIGACODE_LOG_LEVEL` — Pino level for per-session structured logs (default
  `info`)

Each OpenCode session receives an asynchronous Pino JSONL log at
`$GIGACODE_STATE_DIR/session-logs/<session-id>.jsonl` (by default under
`~/.local/state/gigacode`). Phase events include `durationMs` fields for actor
setup, ACP session creation, prompting, idle delivery, and connection disposal.

## Host Claude, Codex, and Pi authentication

By default, Gigacode mounts the host's existing `~/.claude`, `~/.codex`, and
`~/.pi` directories at their corresponding `/home/agentos` paths in every
AgentOS VM. The mounts are writable so each harness can refresh its own OAuth
tokens and persist them back to the host. This makes the native logins available
without copying credentials into Gigacode state.

The Claude AgentOS adapter reads OAuth credentials by default. Set
`CLAUDE_CODE_BARE=1` or `CLAUDE_CODE_SIMPLE=1` on the daemon only when
intentionally opting into Claude's API-key-only minimal modes.

Pi uses its own native host authentication. Install and log in to Pi once:

```bash
npm install -g @mariozechner/pi-coding-agent
pi
# Enter /login and select Anthropic Claude Pro/Max, OpenAI Codex, or another provider.
```

Pi stores OAuth credentials in `~/.pi/agent/auth.json`. Gigacode mounts the
entire `~/.pi` directory into every VM, so Pi reads that file directly and
persists refreshes back to the host. Gigacode does not translate or copy Claude
or Codex tokens into Pi's credential format.

Gigacode also forwards only a fixed allowlist of provider variables when they
are set on the daemon: Anthropic/OpenAI keys and base URLs, Claude Bedrock or
Vertex switches, and the AWS credential-chain variables. Values in
`GIGACODE_SESSION_ENV_JSON` override this allowlist.

These are trusted host mounts exposed to an untrusted agent VM. A harness can
read and modify the mounted Claude, Codex, and Pi configuration, not only the
token files. Set `GIGACODE_CREDENTIALS_READ_ONLY=1` to prevent writes, or
`GIGACODE_SHARE_HOST_CREDENTIALS=0` to isolate Gigacode completely.

The current AgentOS `@agentos-software/codex` package projects Codex commands
but deliberately has no ACP entrypoint. The host Codex login is mounted and
ready, but a runnable Codex choice requires wiring an upstream Codex ACP adapter
into that AgentOS registry package; credential sharing alone cannot supply the
missing harness.

## End-to-end tests

The E2E suite starts LLMock, invokes the Gigacode client in headless `run` mode,
and verifies that the client autospawns a fresh daemon and local Rivet engine.
It uses the OpenCode TypeScript SDK to verify provider discovery, actor-backed
session listing, multiple turns on one Claude session, Pi prompting, message
history, cleanup, and actors mounted at two different workspaces under one
unchanged daemon PID. It also restarts the daemon without deleting Rivet state,
then verifies that the same OpenCode session and ACP session IDs are reused for
another successful turn. Finally, the reusable
[`TmuxTerminal`](./tmux-terminal.ts) driver launches the globally installed
`gigacode` command, opens the real OpenCode TUI, searches for Pi in the model
selector, types a prompt, presses Enter, and snapshots the rendered LLMock
response.

Build the native AgentOS artifacts once, then run the suite:

```bash
cargo build -p agentos-actor-plugin -p agentos-sidecar
pnpm --dir experiments/gigacode test:e2e
```

No model API keys are read. The E2E daemon receives an isolated session
environment and allows network access only for that test process so Claude can
reach LLMock on its random loopback port.

## Deliberate experiment boundaries

- The OpenCode provider groups are AgentOS harnesses, not inference providers.
  Each currently exposes a single `default` pseudo-model. AgentOS's RivetKit
  actor surface does not yet expose live ACP config options, so showing the
  harness's actual model/mode/thought-level values would be misleading.
- Session listing is derived from `GET /actors?name=vm`; there is no second
  actor or coordinator database. Titles and message projections are best-effort
  daemon memory, while AgentOS persists the underlying ACP event history in the
  session actor.
- The daemon restarts automatically when Gigacode is invoked from a different
  workspace so the session cwd follows the caller. Regardless of cwd, the full
  host remains available read-write under `/host` by deliberate experiment
  design.
- The compatibility routes needed by the OpenCode attach/TUI flow are present.
  File, PTY, LSP, formatter, sharing, fork, and question workflows are currently
  conservative empty/no-op responses and are called out in the source route
  table.
- `gigacode debugger` is the reliable debugger entrypoint. OpenCode's `/command`
  surface describes prompt templates and cannot safely launch a host browser,
  so Gigacode does not disguise a host-side action as an OpenCode prompt command.
