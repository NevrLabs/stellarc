import type { z } from "zod";
import type { EffectClass } from "./openapi-operation";

export type { EffectClass } from "./openapi-operation";

export type Json =
	| null
	| boolean
	| number
	| string
	| Json[]
	| { [key: string]: Json };

export type ParameterRule = {
	readonly required?: boolean;
	readonly maxChars: number;
};

export type Method = "GET" | "HEAD" | "POST" | "PATCH" | "PUT" | "DELETE";

export interface ApiTransport {
	readonly kind: "api";
	readonly endpoint:
		| { readonly mode: "fixed"; readonly origin: string }
		| { readonly mode: "nonproduction-fixture" };
}

export interface McpTransport {
	readonly kind: "mcp";
	readonly transport: "streamable-http";
}

interface IntegrationOperationBase {
	readonly name: string;
	readonly title: string;
	readonly description: string;
	readonly effectClass: EffectClass;
	readonly inputSchema: z.ZodType;
	readonly outputSchema: z.ZodType;
	readonly transformInput?: (input: unknown) => unknown;
	readonly transformResponse?: (result: unknown) => unknown;
	readonly approval?: (input: unknown) => "ask" | undefined;
}

export interface ApiOperation extends IntegrationOperationBase {
	readonly kind: "api";
	readonly method: Method;
	readonly pathTemplate: string;
	readonly path?: Readonly<Record<string, ParameterRule>>;
	readonly query?: Readonly<Record<string, ParameterRule>>;
	readonly body?: z.ZodType;
}

export interface ApiRequestOperation extends IntegrationOperationBase {
	readonly kind: "api-request";
	readonly basePath: string;
	readonly methods: readonly Method[];
	readonly accountIds: readonly string[];
}

export interface MirroredMcpOperation extends IntegrationOperationBase {
	readonly kind: "mcp";
	readonly upstreamTool: string;
	readonly upstreamToolDigest: string;
}

export type IntegrationOperation =
	| ApiOperation
	| ApiRequestOperation
	| MirroredMcpOperation;

export interface Integration {
	readonly id: string;
	readonly revision: string;
	readonly transport: ApiTransport | McpTransport;
	readonly operations: readonly IntegrationOperation[];
}

export interface ConnectionBinding {
	readonly org: string;
	readonly connectionId: string;
	readonly integrationId: string;
	readonly endpoint:
		| {
				readonly kind: "api";
				readonly origin: string;
				readonly credentialHeader: "authorization" | "x-api-key";
		  }
		| {
				readonly kind: "mcp-streamable-http";
				readonly url: string;
				readonly credentialHeader: string;
		  };
	readonly credentialHandle: string;
	readonly fixtureLoopback?: true;
}
