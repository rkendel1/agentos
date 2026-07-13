---
name: update-acp
description: Audit or update AgentOS against the latest stable ACP v1 schema, including its manual sidecar client, public types, and SDK-backed adapters.
---

# Update ACP

1. Read `ACP_IMPLEMENTED_SCHEMA_VERSION` in `crates/agentos-sidecar/src/acp_extension.rs`.
2. Find the latest `schema-v1.*` in [ACP releases](https://github.com/agentclientprotocol/agent-client-protocol/releases) and inspect its `schema.json` plus [`schema/v1/CHANGELOG.md`](https://github.com/agentclientprotocol/agent-client-protocol/blob/main/schema/v1/CHANGELOG.md). Separately check `npm view @agentclientprotocol/sdk version`, its published types, and its [changelog](https://github.com/agentclientprotocol/typescript-sdk/blob/main/CHANGELOG.md). Ignore unstable v2 and keep wire `protocolVersion` separate.
3. Update together:
   - Adapters/dependencies/tests: `registry/agent/` and `pnpm-lock.yaml`.
   - Public types/client/tests: `packages/core/src/agent-session-types.ts`, `packages/core/src/agent-os.ts`, and `packages/core/tests/`.
   - Manual JSON-RPC/compatibility/tests: `crates/agentos-sidecar/src/acp_extension.rs`, `crates/agentos-sidecar/tests/`, and `crates/agentos-sidecar-core/src/engine.rs`.
   - Internal generated protocol only if its AgentOS extension contract changes: `crates/agentos-protocol/` and `packages/core/src/sidecar/`.
4. Preserve unknown additive JSON fields, run scoped adapter/core/sidecar tests plus type checks, and update `ACP_IMPLEMENTED_SCHEMA_VERSION` only after the stable schema is fully audited and implemented.
