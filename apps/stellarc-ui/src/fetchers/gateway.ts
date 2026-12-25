import { getApiUrl } from "@/fetchers/get-api-url";

export type GatewayStatus = { service: string; status: string };
export type GatewayAgent = { id: string; actions: string[] };
export type GatewayCredential = {
	id: string;
	principal: string;
	expires_at?: string;
};
export type GatewayDelegation = { id: string; actor: string };
export type GatewayApproval = {
	id: string;
	operation: string;
	principal: string;
};

const manage = (path: string) => getApiUrl(`gateway/manage${path}`);

async function gatewayFetch<T>(path: string, init?: RequestInit): Promise<T> {
	const response = await fetch(manage(path), {
		credentials: "include",
		headers: { "content-type": "application/json" },
		...init,
	});
	if (!response.ok) throw new Error(await response.text());
	return (await response.json()) as T;
}

export default async function getGatewayStatus() {
	return gatewayFetch<GatewayStatus>("/status");
}

export async function getGatewayAgents() {
	return gatewayFetch<GatewayAgent[]>("/agents");
}

export async function createGatewayAgent(actions: string[]) {
	return gatewayFetch<{ id: string }>("/agents", {
		method: "POST",
		body: JSON.stringify({ actions }),
	});
}

export async function getGatewayCredentials() {
	return gatewayFetch<GatewayCredential[]>("/credentials");
}

export async function issueGatewayCredential(principal: string, ttl?: number) {
	return gatewayFetch<{ id: string }>("/credentials", {
		method: "POST",
		body: JSON.stringify({ principal, ttl }),
	});
}

export async function getGatewayDelegations() {
	return gatewayFetch<GatewayDelegation[]>("/delegations");
}

export async function delegateGateway(actor: string, scope: object) {
	return gatewayFetch<{ id: string }>("/delegations", {
		method: "POST",
		body: JSON.stringify({ actor, ...scope }),
	});
}

export async function getGatewayApprovals() {
	return gatewayFetch<GatewayApproval[]>("/approvals");
}

export async function decideGatewayApproval(id: string, decision: string) {
	return gatewayFetch<{ approved: boolean }>("/approvals", {
		method: "POST",
		body: JSON.stringify({ id, decision }),
	});
}

export async function revokeGateway(id: string, delegation?: boolean) {
	return gatewayFetch<{ revoked: boolean }>("/revoke", {
		method: "POST",
		body: JSON.stringify({ id, delegation }),
	});
}
