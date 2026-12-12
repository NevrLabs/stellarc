import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import type {
	ContextReceiptRow,
	FailureCode,
	Item,
	ItemKind,
	PermissionPolicy,
	PermissionRequestReport,
	ResumeItem,
	TaskDescriptor,
	TaskResume,
	Usage,
} from "../../../packages/agents/src/protocol";
import { RESUME_ITEM_RENDER_CAP } from "../../../packages/agents/src/protocol";

// Re-exported for the unit tests: the canonical constant lives in the agents
// package so the plane's replay budget and this renderer cannot drift apart.
export { RESUME_ITEM_RENDER_CAP };

/** A locally installed harness the node is willing to launch. Credentials and
 * binaries stay on the node (D14/D16); the plane only learns the name. */
export interface HarnessSpec {
	readonly command: string;
	readonly args: ReadonlyArray<string>;
	readonly env?: Readonly<Record<string, string>>;
}

export interface RunHooks {
	readonly onStart: (
		nativeSessionId: string,
		contextReceipt: ReadonlyArray<ContextReceiptRow>,
	) => Promise<void>;
	readonly onItems: (items: ReadonlyArray<Item>) => Promise<void>;
	/** Latest plane state: cancelled flag plus, exactly once, the operator
	 * verdict on a parked permission request. */
	readonly heartbeat: () => Promise<{
		cancelled: boolean;
		permission?: "granted" | "denied";
	}>;
	readonly heartbeatMs: number;
	readonly workdir: string;
	readonly log?: (msg: string) => void;
	/** The node parked on a permission request: report it to the plane so a
	 * human can decide (called with the approval transcript item flushed). */
	readonly onPermissionRequest: (
		request: PermissionRequestReport,
	) => Promise<void>;
}

export interface RunOutcome {
	readonly outcome: "completed" | "cancelled" | "failed";
	readonly stopReason?: string;
	readonly failureCode?: FailureCode;
	readonly failureMessage?: string;
	/** Harness-reported token/cost totals for this run (ACP
	 * `PromptResponse.usage`, UNSTABLE); the plane records, never invents. */
	readonly usage?: Usage;
}

const STOP: Record<string, RunOutcome> = {
	end_turn: { outcome: "completed", stopReason: "end_turn" },
	cancelled: { outcome: "cancelled", stopReason: "cancelled" },
	refusal: {
		outcome: "failed",
		stopReason: "refusal",
		failureCode: "agent_error.refusal",
	},
	max_tokens: {
		outcome: "failed",
		stopReason: "max_tokens",
		failureCode: "agent_error.max_tokens",
	},
	max_turn_requests: {
		outcome: "failed",
		stopReason: "max_turn_requests",
		failureCode: "agent_error.max_turn_requests",
	},
};

/** Folds ACP session/update notifications into transcript items (D22): parts
 * are transport-only, so consecutive message/thought chunks coalesce into one
 * item and flush when the stream changes kind. */
export class TranscriptFolder {
	private seq = 0;
	private open: {
		kind: "message" | "thinking";
		text: string;
		at: string;
	} | null = null;
	private ready: Item[] = [];
	private cost: { amount: number; currency: string } | null = null;

	private push(kind: ItemKind, body: unknown, at = new Date().toISOString()) {
		this.ready.push({ seq: this.seq++, kind, body, occurredAt: at });
	}
	private close() {
		if (!this.open) return;
		const { kind, text, at } = this.open;
		this.open = null;
		this.push(
			kind,
			kind === "message"
				? { role: "assistant", content: [{ type: "text", text }] }
				: { text, redacted: false, provider_opaque: false },
			at,
		);
	}
	private chunk(kind: "message" | "thinking", block: acp.ContentBlock) {
		const text = block.type === "text" ? block.text : `[${block.type}]`;
		if (this.open?.kind !== kind) {
			this.close();
			this.open = { kind, text: "", at: new Date().toISOString() };
		}
		this.open.text += text;
	}

	userPrompt(text: string) {
		this.push("message", { role: "user", content: [{ type: "text", text }] });
	}

	/** Attempt-continuity seam (NEVR-415): this run resumed a prior
	 * attempt's transcript — the first item of the new attempt, so operators
	 * see where the cold start ended and the replay began. */
	resumedFrom(body: Record<string, unknown>) {
		this.close();
		this.push("resumed_from", body);
	}

	/** A permission decision artifact (NEVR-198): the request with resolved
	 * arguments plus its status, written outside the ACP update stream. */
	approval(body: Record<string, unknown>) {
		this.close();
		this.push("approval", body);
	}

	update(u: acp.SessionUpdate) {
		switch (u.sessionUpdate) {
			case "agent_message_chunk":
				return this.chunk("message", u.content);
			case "agent_thought_chunk":
				return this.chunk("thinking", u.content);
			case "user_message_chunk":
				return;
			case "usage_update": {
				// UNSTABLE ACP extension: context + cumulative session cost. Typed
				// capture at the seam (NEVR-178); absent harness fields stay absent.
				this.close();
				if (u.cost)
					this.cost = { amount: u.cost.amount, currency: u.cost.currency };
				return this.push("usage", {
					contextTokens: u.used,
					contextWindowSize: u.size,
					costAmount: u.cost?.amount,
					costCurrency: u.cost?.currency,
				});
			}
			case "tool_call":
				this.close();
				return this.push("tool_call", {
					call_id: u.toolCallId,
					title: u.title,
					kind: u.kind ?? "other",
					status: u.status ?? "pending",
					input: u.rawInput ?? null,
					locations: u.locations ?? [],
				});
			case "tool_call_update":
				if (u.status !== "completed" && u.status !== "failed") return;
				this.close();
				return this.push("tool_result", {
					call_id: u.toolCallId,
					status: u.status,
					is_error: u.status === "failed",
					title: u.title ?? null,
					content: u.content ?? [],
					output: u.rawOutput ?? null,
				});
			default:
				this.close();
				return this.push("harness_meta", { subtype: u.sessionUpdate, data: u });
		}
	}

	config(body: Record<string, unknown>) {
		this.close();
		this.push("config", body);
	}

	/** Drain completed items; `final` also closes the open chunk run. */
	take(final = false): Item[] {
		if (final) this.close();
		const out = this.ready;
		this.ready = [];
		return out;
	}

	/** Latest cumulative session cost reported via usage_update, if any. */
	sessionCost() {
		return this.cost;
	}
}

/** Glob-style tool-pattern match for permission policies. `*` spans within a
 * dot-separated segment (`mcp:github.list_*`), `?` one char; no cross-segment
 * wildcard — an allowlist entry names the tool it allows, not a prefix. */
function toolMatches(pattern: string, tool: string): boolean {
	const re = new RegExp(
		`^${pattern.replace(/[.*+?^${}()|[\]\\]/g, (c) => (c === "*" ? "[^.]*" : c === "?" ? "[^.]" : `\\${c}`))}$`,
	);
	return re.test(tool);
}

/** Does the agent's policy auto-approve this permission request? A null
 * policy preserves the legacy behaviour exactly: everything auto-allowed. */
export function policyAllows(
	policy: PermissionPolicy | null | undefined,
	toolName: string | null,
): boolean {
	if (!policy) return true;
	if (!toolName) return false;
	return policy.autoAllow.some((p) => toolMatches(p, toolName));
}

/** Legacy answer for policy-less agents (and allowlisted requests): prefer
 * allow_once, then allow_always; otherwise cancel the tool call. */
function pickPermission(
	options: ReadonlyArray<acp.PermissionOption>,
): acp.RequestPermissionResponse {
	const allow =
		options.find((o) => o.kind === "allow_once") ??
		options.find((o) => o.kind === "allow_always");
	return allow
		? { outcome: { outcome: "selected", optionId: allow.optionId } }
		: { outcome: { outcome: "cancelled" } };
}

function denyPermission(
	options: ReadonlyArray<acp.PermissionOption>,
): acp.RequestPermissionResponse {
	const reject =
		options.find((o) => o.kind === "reject_once") ??
		options.find((o) => o.kind === "reject_always");
	return reject
		? { outcome: { outcome: "selected", optionId: reject.optionId } }
		: { outcome: { outcome: "cancelled" } };
}

// ── attempt continuity (NEVR-415) ───────────────────────────────────────────

// RESUME_ITEM_RENDER_CAP lives in packages/agents/src/protocol (re-exported
// above): the plane's replay budget counts each item at this clip plus line
// overhead, so the canonical number must be shared, not duplicated here.

const clip = (text: string) =>
	text.length > RESUME_ITEM_RENDER_CAP
		? `${text.slice(0, RESUME_ITEM_RENDER_CAP)}…[truncated ${text.length - RESUME_ITEM_RENDER_CAP} chars]`
		: text;

const compactJson = (body: unknown) => clip(JSON.stringify(body ?? null));

/** One prior-attempt transcript item as one digest line. Targets the body
 * shapes TranscriptFolder writes (the plane stores them verbatim); tolerates
 * anything else via compact JSON. Null = nothing to show (bookkeeping kinds
 * never reach the renderer, but be lenient anyway). */
function renderResumeItem(item: ResumeItem): string | null {
	const b = (item.body ?? {}) as Record<string, unknown>;
	const id = typeof b.call_id === "string" ? ` (${b.call_id})` : "";
	switch (item.kind) {
		case "message": {
			const role = typeof b.role === "string" ? b.role : "unknown";
			const text = Array.isArray(b.content)
				? b.content
						.map((c) =>
							c && typeof c === "object" && "text" in c
								? String((c as { text: unknown }).text ?? "")
								: "",
						)
						.join("")
				: String(b.content ?? "");
			return `[${role}] ${clip(text)}`;
		}
		case "thinking":
			return `[thought] ${clip(String(b.text ?? ""))}`;
		case "tool_call": {
			const title = typeof b.title === "string" ? b.title : "tool";
			return `[tool_call ${title}${id}] ${compactJson(b.input)}`;
		}
		case "tool_result": {
			const status = typeof b.status === "string" ? b.status : "?";
			return `[tool_result ${status}${id}] ${compactJson(b.output ?? b.content)}`;
		}
		case "approval": {
			const req = (b.request ?? {}) as Record<string, unknown>;
			const tool = typeof req.toolName === "string" ? req.toolName : "?";
			return `[permission ${String(b.status ?? "?")} ${tool}] ${compactJson(req.arguments)}`;
		}
		case "push": {
			const sha =
				typeof b.commitSha === "string" ? b.commitSha.slice(0, 10) : "?";
			return `[pushed ${sha} → ${String(b.ref ?? "?")}]`;
		}
		case "resumed_from":
			return `[resumed from attempt ${String(b.resumedFromAttempt ?? "?")}]`;
		case "file_change":
		case "checkpoint":
			return `[${item.kind}] ${compactJson(b)}`;
		default:
			return null;
	}
}

/** Render the resume payload as the prompt block that seeds the new session
 * (NEVR-415). Composed BEFORE the original prompt — the imperative lands
 * last, and the model reads the digest as context, not instruction. Pure —
 * unit-tested directly. */
export function renderResumeDigest(resume: TaskResume): string {
	// NEVR-938: name a broken chain link explicitly — a resume that stops
	// early because items are MISSING (a swallowed flush) must not present
	// a short read as the whole record (Paseo #11711's read half).
	const truncation =
		resume.truncated != null
			? ` The chain stops at attempt ${resume.truncated} — items before it are missing.`
			: "";
	const header = `## Prior attempt context (attempt ${resume.fromAttempt})

Your previous attempt (attempt ${resume.fromAttempt}) was interrupted by a platform fault (${resume.failureCode}) — the runtime died under you; nothing you did failed. Its transcript follows, oldest first${resume.omitted > 0 ? ` (${resume.omitted} older item(s) omitted for length)` : ""}.${truncation} Continue the task from where the transcript ends; work that already succeeded (including pushes) does not need to be redone.`;
	const lines = resume.items
		.map(renderResumeItem)
		.filter((line): line is string => line !== null);
	return `${header}\n${lines.join("\n")}`;
}

// ── per-attempt context receipt (NEVR-624) ──────────────────────────────────

/** 12-char SHA-256 prefix: enough to tell two receipts apart (change
 * detection), never enough to reconstruct content — the receipt's privacy
 * shape is metadata only, Multica #10426 pattern. */
const sha12 = (value: string) =>
	createHash("sha256").update(value).digest("hex").slice(0, 12);

/** Compose the metadata-only receipt of what this attempt received
 * (NEVR-624): one row per context source the node composes — the three seed
 * strings (instructions, resume digest, prompt — embedded verbatim in the
 * wire prompt, so delivery 'inline', confidence 'seeded') and one row per
 * MCP server (handed to newSession as launch config, so 'reference' /
 * 'referenced'). Sizes and hashes cover EXACTLY what the node already
 * composes — no file reads, no harness internals, no ACP changes (those
 * sources wait on NEVR-309). The MCP row's hash is over the launch config
 * MINUS env — name/command/args only, so two attempts are comparable.
 * Env is deliberately excluded: it is credential material, and a 48-bit
 * prefix of a hash over a low-entropy env value is offline-brute-forceable;
 * receipts ship to the org log and the UI, which is broader visibility than
 * the agent record that already stores the full config. The config itself
 * never leaves the row. Pure — unit-tested directly. */
export function contextReceipt(task: TaskDescriptor): ContextReceiptRow[] {
	const rows: ContextReceiptRow[] = [];
	const seeded = (
		kind: ContextReceiptRow["kind"],
		name: string,
		value: string,
	) =>
		rows.push({
			kind,
			name,
			bytes: Buffer.byteLength(value),
			sha256: sha12(value),
			delivery: "inline",
			confidence: "seeded",
		});
	if (task.agent.instructions)
		seeded("instructions", "instructions", task.agent.instructions);
	if (task.resume) {
		const digest = renderResumeDigest(task.resume);
		seeded(
			"resume-digest",
			`resume:attempt-${task.resume.fromAttempt}`,
			digest,
		);
	}
	seeded("prompt", "prompt", task.prompt);
	for (const s of task.agent.mcpServers) {
		// Canonical launch config WITHOUT env (see the doc comment above):
		// secret material must not enter even a hash prefix this public.
		const config = JSON.stringify({
			name: s.name,
			command: s.command,
			args: s.args,
		});
		rows.push({
			kind: "mcp-server",
			name: s.name,
			bytes: Buffer.byteLength(config),
			sha256: sha12(config),
			delivery: "reference",
			confidence: "referenced",
		});
	}
	return rows;
}

/** Environment a harness child is born with: an explicit allowlist, never the
 * node's own `process.env` — STELLARC_NODE_TOKEN and every other STELLARC_*
 * var must be unreachable from the harness and its MCP descendants
 * (NEVR-198: a prompt-injected harness could otherwise exfiltrate the node's
 * own credential). */
export function harnessEnv(
	spec: Pick<HarnessSpec, "env">,
): Record<string, string> {
	const env: Record<string, string> = {};
	for (const key of ["PATH", "HOME", "TMPDIR", "LANG"]) {
		const v = process.env[key];
		if (v !== undefined) env[key] = v;
	}
	return { ...env, ...spec.env };
}

export async function runTask(
	task: TaskDescriptor,
	harness: HarnessSpec,
	hooks: RunHooks,
): Promise<RunOutcome> {
	await mkdir(hooks.workdir, { recursive: true });
	const folder = new TranscriptFolder();
	let child: ReturnType<typeof spawn>;
	try {
		child = spawn(harness.command, [...harness.args], {
			cwd: hooks.workdir,
			env: harnessEnv(harness),
			stdio: ["pipe", "pipe", "pipe"],
		});
	} catch (error) {
		return {
			outcome: "failed",
			failureCode: "platform.harness_unavailable",
			failureMessage: String(error),
		};
	}
	let stderrTail = "";
	child.stderr?.on("data", (d: Buffer) => {
		stderrTail = (stderrTail + d.toString()).slice(-2000);
	});
	const exited = new Promise<RunOutcome>((resolve) => {
		child.on("error", (error) =>
			resolve({
				outcome: "failed",
				failureCode: "platform.harness_unavailable",
				failureMessage: String(error),
			}),
		);
		child.on("exit", (code, signal) =>
			resolve({
				outcome: "failed",
				failureCode: "platform.harness_exited",
				failureMessage:
					`harness exited (code=${code}, signal=${signal}) ${stderrTail.slice(-500)}`.trim(),
			}),
		);
	});

	const stream = acp.ndJsonStream(
		Writable.toWeb(child.stdin as Writable) as WritableStream<Uint8Array>,
		Readable.toWeb(
			child.stdout as Readable,
		) as unknown as ReadableStream<Uint8Array>,
	);
	const clientApp = acp.client({ name: "stellarc-node" });
	clientApp.onNotification(acp.CLIENT_METHODS.session_update, (ctx) =>
		folder.update(ctx.params.update),
	);
	clientApp.onRequest(
		acp.CLIENT_METHODS.session_request_permission,
		async (ctx) => {
			const p = ctx.params;
			folder.update({
				sessionUpdate: "tool_call_update",
				toolCallId: p.toolCall.toolCallId,
			} as acp.SessionUpdate);
			const toolName = p.toolCall.name ?? null;
			if (policyAllows(task.agent.permissionPolicy, toolName))
				return pickPermission(p.options);
			// Not allowlisted: park. Write the approval transcript item
			// (options + RESOLVED argument values — Factory v0.237 lesson),
			// tell the plane, and hold the session open until a verdict
			// arrives on the heartbeat.
			const report: PermissionRequestReport = {
				sessionId: p.sessionId,
				toolCallId: p.toolCall.toolCallId,
				toolName,
				title: p.toolCall.title ?? null,
				options: p.options.map((o) => ({
					optionId: o.optionId,
					name: o.name,
					kind: o.kind,
				})),
			};
			// Concurrent permission requests serialize on parkGate
			// (NEVR-212 defect 1): ACP harnesses may issue parallel tool
			// calls, and two parks in flight would race the plane's
			// one-verdict mailbox — the second overwriting the first's
			// waiter and its POST hitting a row still in
			// needs_permission (409 → requeue). Close the gate
			// SYNCHRONOUSLY at entry (before any await) and queue on the
			// PREVIOUS holder: a concurrent callback can never slip past
			// an already-resolved gate. The queued request parks only
			// after the previous verdict was DELIVERED — the same
			// heartbeat transaction that flips the plane row back to
			// running — so it parks against a resumable row, and each
			// request consumes exactly one verdict.
			const previousGate = parkGate;
			let openGate!: () => void;
			parkGate = new Promise<void>((o) => {
				openGate = o;
			});
			try {
				await previousGate;
				// The run is terminal (operator cancel or deny already
				// delivered): answer reject locally instead of parking
				// against a dead row (which would 409).
				if (cancelled || deniedRun) return denyPermission(p.options);
				const verdict = new Promise<"granted" | "denied" | "cancelled">(
					(resolve) => {
						parkedWaiter = resolve;
					},
				);
				folder.approval({
					request: {
						...report,
						arguments: p.toolCall.rawInput ?? null,
					},
					status: "pending",
				});
				await flush(true).catch((e) =>
					hooks.log?.(`approval flush failed: ${e}`),
				);
				await hooks.onPermissionRequest(report);
				const v = await verdict;
				folder.approval({
					request: {
						...report,
						arguments: p.toolCall.rawInput ?? null,
					},
					status: v,
					decidedAt: new Date().toISOString(),
				});
				await flush(true).catch((e) =>
					hooks.log?.(`approval flush failed: ${e}`),
				);
				// A cancelled run answers reject too: the harness gets a
				// settled response and can wind down instead of blocking
				// on a permission answer that will never come.
				return v === "granted"
					? pickPermission(p.options)
					: denyPermission(p.options);
			} finally {
				openGate();
			}
		},
	);
	const conn = clientApp.connect(stream);
	const agent = conn.agent;

	// ── flush retention (NEVR-938) ─────────────────────────────────────────
	// The write half of the Paseo #11711 / Multica #9999 family: a failure
	// that resolves as a successful empty latches into the durable record as
	// if it were the record. folder.take() removes items the moment flush()
	// runs, so a failed hooks.onItems drained them into a silent permanent
	// transcript gap — and the rejected `flushing` chain then skipped every
	// later link, so one bad append took the whole pipeline dark for the
	// rest of the run. Retention: a failed append keeps its undelivered
	// items (order preserved, riding the head of the next batch) for retry
	// on the next 500 ms tick; the backlog is capped with a logged
	// oldest-drop; a plane REFUSAL (4xx — including the terminal-row 409
	// appendItems answers after a cancel) is a logged drop, never a retry
	// loop against a row that can never accept items; and a run that still
	// holds retained items at the end fails loudly instead of completing
	// with a hole.
	const MAX_APPEND_ITEMS = 500; // the plane's Items schema caps one append
	const RETAINED_ITEM_CAP = 5_000;
	let retained: Item[] = [];
	let flushFailures = 0;
	/** A 4xx from the plane is an assertion about this request or this task
	 * row (terminal status, lost lease, gone task, bad body) — never
	 * availability. Every 4xx appendItems can answer is permanent for this
	 * run, so the undelivered remainder is dropped with a log line, not
	 * retained; 5xx answers and transport failures carry no status and stay
	 * retryable. (PlaneError is the only status-carrying error this seam
	 * sees; duck-typed so runner does not import main back.) */
	const isPlaneRefusal = (error: unknown): boolean => {
		const status = (error as { status?: unknown } | null | undefined)?.status;
		return typeof status === "number" && status >= 400 && status < 500;
	};
	/** Deliver one flush's items plus any retained backlog, in order, in
	 * plane-legal chunks. Rethrows after retaining (or dropping), so every
	 * existing failure log site keeps firing with the original error. */
	const deliver = async (items: ReadonlyArray<Item>): Promise<void> => {
		let pending: ReadonlyArray<Item> =
			retained.length > 0 ? [...retained, ...items] : items;
		retained = [];
		while (pending.length > 0) {
			const batch = pending.slice(0, MAX_APPEND_ITEMS);
			pending = pending.slice(MAX_APPEND_ITEMS);
			try {
				await hooks.onItems(batch);
			} catch (error) {
				flushFailures += 1;
				const undelivered = [...batch, ...pending];
				if (isPlaneRefusal(error)) {
					hooks.log?.(
						`transcript flush dropped ${undelivered.length} item(s) — the plane refused the append, they will not be retried: ${error}`,
					);
				} else {
					retained = undelivered;
					if (retained.length > RETAINED_ITEM_CAP) {
						const dropped = retained.length - RETAINED_ITEM_CAP;
						retained = retained.slice(-RETAINED_ITEM_CAP);
						hooks.log?.(
							`transcript flush retention cap exceeded — dropped the ${dropped} oldest retained item(s)`,
						);
					}
					hooks.log?.(
						`transcript flush retained ${retained.length} item(s) for retry`,
					);
				}
				throw error;
			}
		}
	};
	let flushing = Promise.resolve();
	const flush = (final = false) => {
		const items = folder.take(final);
		// A non-empty folder OR a retained backlog chains a delivery; the
		// healthy path (retained always empty) chains exactly as before.
		if (items.length > 0 || retained.length > 0) {
			const attempt = flushing.then(() => deliver(items));
			// The chain HEALS: retention already happened inside deliver, so
			// the next tick's link runs even after this one failed — but the
			// caller still sees the rejection, keeping the existing failure
			// log sites (approval flush, final flush) firing unchanged.
			flushing = attempt.catch(() => undefined);
			return attempt;
		}
		return flushing;
	};
	let sessionId: string | undefined;
	let cancelled = false;
	// Set when a deny verdict was delivered: the task is terminal, so any
	// request still queued on parkGuard answers reject locally instead of
	// parking against a failed row (which would 409).
	let deniedRun = false;
	/** The pending parked permission request's settle function, if any. The
	 * verdict mailbox is one-slot: a verdict delivered while no request is
	 * parked is dropped (it answers nothing), and each parked request consumes
	 * at most one verdict — a grant never sticks to approve later requests. */
	let parkedWaiter: ((v: "granted" | "denied" | "cancelled") => void) | null =
		null;
	/** Serializes parking (NEVR-212 defect 1): while a request is parked, a
	 * concurrent one awaits this gate. The gate opens only when the parked
	 * request fully settled (verdict delivered, items flushed, response sent) —
	 * by then the delivering heartbeat already moved the plane row out of
	 * needs_permission, so the queued request parks against a resumable row
	 * instead of wedging or requeueing. */
	let parkGate: Promise<void> = Promise.resolve();
	const settleParked = (v: "granted" | "denied" | "cancelled") => {
		const w = parkedWaiter;
		parkedWaiter = null;
		if (v === "denied") deniedRun = true;
		w?.(v);
	};
	// NEVR-938: an interval tick's failure is logged (and counted) — it was
	// swallowed, which is how a dead flush pipeline went unnoticed.
	const flushTimer = setInterval(() => {
		void flush().catch((error) => {
			hooks.log?.(
				`transcript flush failed (${flushFailures} failed append(s) so far): ${error}`,
			);
		});
	}, 500);
	const beat = setInterval(async () => {
		try {
			const state = await hooks.heartbeat();
			if (state.permission) settleParked(state.permission);
			if (state.cancelled && !cancelled) {
				cancelled = true;
				settleParked("cancelled");
				if (sessionId)
					await agent.notify(acp.AGENT_METHODS.session_cancel, {
						sessionId,
					});
			}
		} catch (error) {
			hooks.log?.(`heartbeat failed: ${error}`);
		}
	}, hooks.heartbeatMs);

	const drive = (async (): Promise<RunOutcome> => {
		try {
			await agent.request(acp.AGENT_METHODS.initialize, {
				protocolVersion: acp.PROTOCOL_VERSION,
				clientCapabilities: {
					fs: { readTextFile: false, writeTextFile: false },
				},
			});
			const session = await agent.request(acp.AGENT_METHODS.session_new, {
				cwd: hooks.workdir,
				mcpServers: task.agent.mcpServers.map(
					(s): acp.McpServer => ({
						name: s.name,
						command: s.command,
						args: [...s.args],
						env: [...s.env],
					}),
				),
			});
			sessionId = session.sessionId;
			// Receipt rides the start report (NEVR-624): composed here, pure over
			// the descriptor — these are exactly the values the seed composition
			// below embeds and the config newSession just consumed, so the same
			// round trip that marks the attempt running records what it received.
			await hooks.onStart(session.sessionId, contextReceipt(task));
			if (task.agent.model) {
				// BYO agents choose their own model; we only *request* one when the
				// harness advertises a model selector (ACP config options).
				const opt = session.configOptions?.find((o) => o.category === "model");
				let applied = false;
				if (opt && opt.type === "select") {
					try {
						await agent.request(acp.AGENT_METHODS.session_set_config_option, {
							sessionId: session.sessionId,
							configId: opt.id,
							value: task.agent.model,
						});
						applied = true;
					} catch (error) {
						hooks.log?.(`model selection rejected: ${error}`);
					}
				}
				folder.config({ model: task.agent.model, applied });
			}
			// Attempt continuity (NEVR-415): a resumed attempt seeds the new
			// session with the resume chain's transcript — digest BEFORE the
			// original prompt (the imperative lands last), and a resumed_from
			// marker as the attempt's first transcript item so operators see
			// the seam.
			if (task.resume) {
				folder.resumedFrom({
					resumedFromAttempt: task.resume.fromAttempt,
					failureCode: task.resume.failureCode,
					items: task.resume.items.length,
					omitted: task.resume.omitted,
				});
			}
			const seed: string[] = [];
			if (task.agent.instructions) seed.push(task.agent.instructions);
			if (task.resume) seed.push(renderResumeDigest(task.resume));
			seed.push(task.prompt);
			// The WIRE prompt carries the digest; the STORED user message does
			// not (rework defect 1). The digest is derived from prior
			// attempts' items — persisting it here would nest it into the next
			// resume's replay, where the renderer's per-item clip collapses it
			// and a second consecutive lease expiry would lose the chain's
			// real context. The transcript records only what a fresh attempt
			// would re-receive: instructions plus the original prompt.
			const recorded: string[] = [];
			if (task.agent.instructions) recorded.push(task.agent.instructions);
			recorded.push(task.prompt);
			folder.userPrompt(recorded.join("\n\n---\n\n"));
			const text = seed.join("\n\n---\n\n");
			if (cancelled)
				await agent.notify(acp.AGENT_METHODS.session_cancel, {
					sessionId: session.sessionId,
				});
			const res = await agent.request(acp.AGENT_METHODS.session_prompt, {
				sessionId: session.sessionId,
				prompt: [{ type: "text", text }],
			});
			if (cancelled) return { outcome: "cancelled", stopReason: "cancelled" };
			const uc = folder.sessionCost();
			// ACP sdk 2.x dropped the unstable usage totals from the stable
			// PromptResponse type; harnesses still send them on the wire.
			const wireUsage = (
				res as {
					usage?: {
						totalTokens: number;
						inputTokens: number;
						outputTokens: number;
						thoughtTokens?: number;
						cachedReadTokens?: number;
						cachedWriteTokens?: number;
					};
				}
			).usage;
			const usage: Usage | undefined = wireUsage
				? {
						tokensTotal: wireUsage.totalTokens,
						tokensIn: wireUsage.inputTokens,
						tokensOut: wireUsage.outputTokens,
						thoughtTokens: wireUsage.thoughtTokens ?? null,
						cachedReadTokens: wireUsage.cachedReadTokens ?? null,
						cachedWriteTokens: wireUsage.cachedWriteTokens ?? null,
						costAmount: uc?.amount,
						costCurrency: uc?.currency,
					}
				: undefined;
			const base = STOP[res.stopReason] ?? {
				outcome: "failed" as const,
				stopReason: res.stopReason,
				failureCode: "agent_error.prompt_failed" as FailureCode,
			};
			return usage ? { ...base, usage } : base;
		} catch (error) {
			const message =
				error instanceof Error
					? error.message
					: typeof error === "object"
						? JSON.stringify(error)
						: String(error);
			return {
				outcome: "failed",
				failureCode: "platform.protocol_error",
				failureMessage: `${message} ${stderrTail.slice(-500)}`
					.trim()
					.slice(0, 4000),
			};
		}
	})();

	let outcome = await Promise.race([drive, exited]);
	// A crashing harness closes stdout before 'exit' fires, so the ACP call
	// rejects first: give the exit a moment to win the attribution.
	if (outcome.failureCode === "platform.protocol_error") {
		const exit = await Promise.race([
			exited,
			new Promise<null>((r) => setTimeout(() => r(null), 500)),
		]);
		if (exit) outcome = exit;
	}
	clearInterval(flushTimer);
	clearInterval(beat);
	await flush(true).catch((error) =>
		hooks.log?.(`final flush failed: ${error}`),
	);
	// NEVR-938: items the plane never accepted are a loud platform failure,
	// never a silent gap. platform.node_error is resumable, so the retry
	// replays whatever DID persist — and the resume walk's truncation marker
	// names what did not.
	if (retained.length > 0) {
		const lost = retained.length;
		retained = [];
		hooks.log?.(
			`transcript flush failed permanently: ${lost} item(s) never reached the plane`,
		);
		outcome = {
			...outcome,
			outcome: "failed",
			failureCode: "platform.node_error",
			failureMessage: `transcript flush failed: ${lost} item(s) were retained but never reached the plane`,
		};
	}
	child.kill("SIGTERM");
	const killer = setTimeout(() => child.kill("SIGKILL"), 3000);
	await Promise.race([exited, new Promise((r) => setTimeout(r, 3500))]);
	clearTimeout(killer);
	return cancelled && outcome.outcome !== "completed"
		? { outcome: "cancelled", stopReason: "cancelled" }
		: outcome;
}
