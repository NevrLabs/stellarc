import { Effect, Metric } from "effect";
import type { Sql } from "postgres";
import { Denied } from "./store";

// Unlabelled, like the gateway's other counters; the loud line names the org.
const rejected = Metric.counter("stellarc_gateway_audit_export_rejected_total");

/** Retryable: network error, timeout, 408, 429, 5xx. Anything else, every
 * 3xx included (a misconfigured collector endpoint; redirects are never
 * followed), is a permanent rejection. Neither moves the cursor: the batch
 * is re-sent. */
export class AuditExportError extends Error {
	constructor(
		message: string,
		readonly retryable: boolean,
	) {
		super(message);
	}
}
// The head of an untrusted body, on one line: at most 200 UTF-8 bytes, cut
// on a code-point boundary (encodeInto never writes a partial code point).
const head = (text: string) =>
	text
		.slice(0, new TextEncoder().encodeInto(text, new Uint8Array(200)).read)
		.replace(/\p{Cc}/gu, " ");
// At most `limit` bytes of an untrusted body, plus one byte more when it is
// longer, so an oversized body is detected without reading the rest of it.
async function bodyHead(response: Response, limit: number) {
	const reader = response.body?.getReader();
	if (!reader) return new Uint8Array();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		while (size <= limit) {
			const { done, value } = await reader.read();
			if (done) break;
			chunks.push(value);
			size += value.byteLength;
		}
	} finally {
		void reader.cancel().catch(() => {});
	}
	return Buffer.concat(chunks, Math.min(size, limit + 1));
}
const parse = (text: string) => {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
};

// Construct once at the candidate process root. No ordinary logger flush is an ack.
export function auditExporter(
	sql: Sql,
	endpoint: string,
	/** Receives the one loud line per permanent rejection. */
	alarm: (line: string) => void,
	/** Extra request headers (OTEL_EXPORTER_OTLP_HEADERS, "k=v,k=v" parsed
	 * by the caller): auth for collectors that sit behind an edge. */
	headers?: Record<string, string>,
) {
	// ponytail: a permanently rejected batch stays at the cursor and alarms on
	// every pass; single-record quarantine is the follow-up slice.
	const permanent = (message: string) => {
		Effect.runSync(Metric.update(rejected, 1));
		alarm(`audit export permanently rejected, cursor held: ${message}`);
		return new AuditExportError(message, false);
	};
	let busy = false;
	async function exportOnce() {
		if (busy) return 0;
		busy = true;
		let accepted = 0;
		try {
			const pending =
				await sql`SELECT org,delivered::text FROM gw_audit_state WHERE seq>delivered ORDER BY org LIMIT 100`;
			for (const state of pending) {
				const events =
					await sql`SELECT * FROM gw_audit WHERE org=${state.org} AND seq>${state.delivered} ORDER BY seq LIMIT 100`;
				if (!events.length) continue;
				const records = events.map((e) => ({
					timeUnixNano: (
						BigInt(new Date(e.at).getTime()) * 1000000n
					).toString(),
					severityNumber: e.kind === "call.deny" ? 13 : 9,
					severityText: e.kind === "call.deny" ? "WARN" : "INFO",
					body: { stringValue: e.kind },
					...(e.trace ? { traceId: e.trace } : {}),
					attributes: Object.entries({
						"event.id": e.id,
						"request.id": e.request,
						"stellarc.org": e.org,
						"stellarc.actor": e.actor,
						"stellarc.subject": e.subject,
						...e.payload,
					}).map(([key, value]) => ({
						key,
						value: { stringValue: String(value) },
					})),
				}));
				const where = `org=${state.org} first_seq=${events[0].seq}`;
				let response: Response;
				let body: Uint8Array;
				try {
					response = await fetch(`${endpoint.replace(/\/$/, "")}/v1/logs`, {
						method: "POST",
						// Never followed: a 3xx is answered below, with its status.
						redirect: "manual",
						signal: AbortSignal.timeout(3000),
						headers: {
						"content-type": "application/json",
						...headers,
					},
						body: JSON.stringify({
							resourceLogs: [
								{
									resource: {
										attributes: [
											{
												key: "service.name",
												value: { stringValue: "stellarc-gateway" },
											},
											{
												key: "service.version",
												value: {
													stringValue:
														process.env.SERVICE_VERSION ?? "development",
												},
											},
											{
												key: "deployment.environment.name",
												value: { stringValue: "development" },
											},
										],
									},
									scopeLogs: [
										{
											scope: { name: "stellarc.gateway.audit" },
											logRecords: records,
										},
									],
								},
							],
						}),
					});
					body = await bodyHead(response, 8192);
				} catch (error) {
					throw new AuditExportError(
						`${where} failed: ${error instanceof Error ? error.message : String(error)}`,
						true,
					);
				}
				const text = new TextDecoder().decode(body);
				if (!response.ok) {
					const status = response.status;
					const message = `${where} failed: HTTP ${status}: ${head(text)}`;
					if (status < 500 && status !== 408 && status !== 429)
						throw permanent(message);
					throw new AuditExportError(message, true);
				}
				const reply = body.byteLength > 8192 ? undefined : parse(text);
				const partial = reply?.partialSuccess;
				if (
					!reply ||
					typeof reply !== "object" ||
					Array.isArray(reply) ||
					Object.keys(reply).some((k) => k !== "partialSuccess") ||
					(Object.hasOwn(reply, "partialSuccess") &&
						(!partial ||
							typeof partial !== "object" ||
							Array.isArray(partial) ||
							Object.keys(partial).some(
								(k) => k !== "rejectedLogRecords" && k !== "errorMessage",
							) ||
							(partial.rejectedLogRecords !== undefined &&
								partial.rejectedLogRecords !== 0 &&
								partial.rejectedLogRecords !== "0") ||
							(partial.errorMessage !== undefined &&
								partial.errorMessage !== "")))
				)
					throw permanent(
						`${where} failed: malformed or rejecting OTLP response: ${head(text)}`,
					);
				const lastEvent = events.at(-1);
				if (!lastEvent) throw new Denied(503, "audit_partial_or_invalid");
				await sql`UPDATE gw_audit_state SET delivered=GREATEST(delivered,${lastEvent.seq}) WHERE org=${state.org}`;
				accepted += events.length;
			}
			return accepted;
		} finally {
			busy = false;
		}
	}
	return { exportOnce };
}
