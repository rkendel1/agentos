import type { JsonRpcNotification } from "./json-rpc.js";

export type SessionEventHandler = (event: JsonRpcNotification) => void;

export interface PermissionRequest {
	permissionId: string;
	description?: string;
	params: Record<string, unknown>;
}

export type PermissionReply = "once" | "always" | "reject";

export type PermissionRequestHandler = (request: PermissionRequest) => void;

export interface SessionMode {
	id: string;
	name: string;
	/** @deprecated Legacy adapter alias retained while values are normalized. */
	label?: string;
	description?: string;
	_meta?: Record<string, unknown> | null;
	[key: string]: unknown;
}

export interface SessionModeState {
	currentModeId: string;
	availableModes: SessionMode[];
}

export interface SessionConfigSelectOption {
	value: string;
	name: string;
	description?: string | null;
	_meta?: Record<string, unknown> | null;
	[key: string]: unknown;
}

export interface SessionConfigSelectGroup {
	group: string;
	name: string;
	options: SessionConfigSelectOption[];
	_meta?: Record<string, unknown> | null;
	[key: string]: unknown;
}

export interface SessionConfigOptionBase {
	id: string;
	name: string;
	category?: string | null;
	description?: string | null;
	_meta?: Record<string, unknown> | null;
	/** @deprecated Pre-ACP-1.18 adapter alias retained while values are normalized. */
	label?: string;
	/** @deprecated Pre-ACP-1.18 adapter shape retained while values are normalized. */
	allowedValues?: Array<{ id: string; label?: string }>;
	/** AgentOS extension for adapters that report but cannot mutate an option. */
	readOnly?: boolean;
	[key: string]: unknown;
}

export type SessionConfigOption = SessionConfigOptionBase &
	(
		| {
				type: "select";
				currentValue: string;
				options: Array<SessionConfigSelectOption | SessionConfigSelectGroup>;
		  }
		| {
				type: "boolean";
				currentValue: boolean;
		  }
	);

export interface PromptCapabilities {
	audio?: boolean;
	embeddedContext?: boolean;
	image?: boolean;
	_meta?: Record<string, unknown> | null;
	[key: string]: unknown;
}

export interface AcpCapability {
	_meta?: Record<string, unknown> | null;
	[key: string]: unknown;
}

export interface SessionCapabilities {
	list?: AcpCapability | null;
	delete?: AcpCapability | null;
	additionalDirectories?: AcpCapability | null;
	resume?: AcpCapability | null;
	close?: AcpCapability | null;
	_meta?: Record<string, unknown> | null;
	[key: string]: unknown;
}

export interface AgentAuthCapabilities {
	logout?: AcpCapability | null;
	_meta?: Record<string, unknown> | null;
	[key: string]: unknown;
}

export interface AgentCapabilities {
	loadSession?: boolean;
	mcpCapabilities?: {
		http?: boolean;
		sse?: boolean;
		_meta?: Record<string, unknown> | null;
		[key: string]: unknown;
	};
	sessionCapabilities?: SessionCapabilities;
	auth?: AgentAuthCapabilities;
	permissions?: boolean;
	plan_mode?: boolean;
	questions?: boolean;
	tool_calls?: boolean;
	text_messages?: boolean;
	images?: boolean;
	file_attachments?: boolean;
	session_lifecycle?: boolean;
	error_events?: boolean;
	reasoning?: boolean;
	status?: boolean;
	streaming_deltas?: boolean;
	mcp_tools?: boolean;
	promptCapabilities?: PromptCapabilities;
	_meta?: Record<string, unknown> | null;
	[key: string]: unknown;
}

export interface AgentInfo {
	name: string;
	title?: string;
	version?: string;
	_meta?: Record<string, unknown> | null;
	[key: string]: unknown;
}

export interface SessionCost {
	amount: number;
	currency: string;
	_meta?: Record<string, unknown> | null;
	[key: string]: unknown;
}

export interface SessionUsage {
	used: number;
	size: number;
	cost?: SessionCost | null;
	_meta?: Record<string, unknown> | null;
	[key: string]: unknown;
}

export interface SessionInitData {
	modes?: SessionModeState;
	configOptions?: SessionConfigOption[];
	capabilities?: AgentCapabilities;
	agentInfo?: AgentInfo;
}
