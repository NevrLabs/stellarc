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

/** How long a harness may take to stop once it was told to, and how long the
 * last upload may keep it alive if nobody told it. */
const GRACE_MS = 10_000;

export interface RunHooks {
	readonly onStart: (
		nativeSessionId: string,
		contextReceipt: ReadonlyArray<ContextReceiptRow>,
	) => Promise<void>;
	readonly onItems: (items: ReadonlyArray<Item>) => Promise<void>;
	/** Latest plane state: cancelled flag plus, while the run is `waiting`, the
	 * operator verdict on its parked permission request. */
	readonly heartbeat: (waiting: boolean) => Promise<{
		cancelled: boolean;
		permission?: "granted" | "denied";
	}>;
	readonly heartbeatMs: number;
	/** Only for tests, which cannot wait for `GRACE_MS`. */
	readonly graceMs?: number;
	readonly workdir: string;
	/** Somebody else made `workdir`. If it is gone, fail: never start in an empty one. */
	readonly workdirExists?: boolean;
	readonly log?: (msg: string) => void;
	/** The node parked on a permission request: report it to the plane so a
	 * human can decide (called with the approval transcript item flushed, and
	 * again with the same request if it fails without an answer). */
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
	const omitted =
		resume.omitted > 0
			? ` (${resume.omitted} older item(s) omitted for length)`
			: "";
	const header =
		resume.failureCode === null
			? `## The conversation so far

You have worked on this before. What was said and done follows, oldest first${omitted}. The next message comes after it.`
			: `## Prior attempt context (attempt ${resume.fromAttempt})

Your previous attempt (attempt ${resume.fromAttempt}) was interrupted by a platform fault (${resume.failureCode}) — the runtime died under you; nothing you did failed. Its transcript follows, oldest first${omitted}. Continue the task from where the transcript ends; work that already succeeded (including pushes) does not need to be redone.`;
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
 * never leaves the row. A harness that `loaded` its own session got only the
 * new message: the rest is in there. Pure — unit-tested directly. */
export function contextReceipt(
	task: TaskDescriptor,
	loaded = false,
): ContextReceiptRow[] {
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
	if (task.agent.instructions && !loaded)
		seeded("instructions", "instructions", task.agent.instructions);
	if (task.resume && !loaded) {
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

/** The plane's word that nothing we do counts any more. 401: this machine was
 * revoked. 409: the task is no longer ours, perhaps another attempt has it. */
export const taskIsLost = (error: unknown) =>
	[401, 409].includes((error as { status?: number }).status ?? 0);

export async function runTask(
	task: TaskDescriptor,
	harness: HarnessSpec,
	hooks: RunHooks,
): Promise<RunOutcome> {
	if (!hooks.workdirExists) await mkdir(hooks.workdir, { recursive: true });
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
	/** The session that is being loaded, or could not be. A harness repeats all
	 * of a session as it loads it, and we have that. */
	let skipped: string | undefined;
	let repeated = false;
	clientApp.onNotification(acp.CLIENT_METHODS.session_update, (ctx) => {
		const { sessionId: from, update } = ctx.params;
		if (from !== skipped) folder.update(update);
		else if (update.sessionUpdate.endsWith("_message_chunk")) repeated = true;
	});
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
				requestNo: ++requests,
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
			// after the previous verdict ARRIVED, and by then a heartbeat
			// has moved the plane row back to running: it parks against a
			// resumable row, and each request gets its own verdict.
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
				const { promise: verdict, resolve: settle } =
					Promise.withResolvers<Verdict>();
				const question = { settle, asked: false };
				parked = question;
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
				// Any reply can be lost: ask until the plane has confirmed or refused
				// it. By its number the plane knows that it is the same request. A cancel,
				// a denial or the end of the agent stops this at once. After five
				// tries it is no lost reply: the plane cannot take this request, and
				// the agent gets the error.
				let tries = 0;
				while (
					parked === question &&
					!question.asked &&
					child.exitCode === null &&
					child.signalCode === null
				)
					await Promise.race([
						verdict,
						exited,
						hooks.onPermissionRequest(report).then(
							() => {
								question.asked = true;
							},
							async (e) => {
								const { status = 500 } = e as { status?: number };
								if (status < 500 || ++tries === 5) throw e;
								hooks.log?.(`permission request failed: ${e}`);
								await new Promise((r) => setTimeout(r, hooks.heartbeatMs));
							},
						),
					]);
				const v = await verdict;
				folder.approval({
					request: {
						...report,
						arguments: p.toolCall.rawInput ?? null,
					},
					status: v,
					decidedAt: new Date().toISOString(),
				});
				let lost = false;
				await flush(true).catch((e) => {
					lost = taskIsLost(e);
					hooks.log?.(`approval flush failed: ${e}`);
				});
				// A cancelled run answers reject too: the harness gets a
				// settled response and can wind down instead of blocking
				// on a permission answer that will never come.
				// So does a grant when the task has meanwhile ended.
				return v === "granted" && !cancelled && !lost
					? pickPermission(p.options)
					: denyPermission(p.options);
			} finally {
				openGate();
			}
		},
	);
	const conn = clientApp.connect(stream);
	const agent = conn.agent;

	let uploading = true;
	let flushing = Promise.resolve();
	const flush = (final = false) => {
		const items = folder.take(final);
		// One upload at a time. One that failed does not stop the next, unless
		// it failed because the task is lost: that stays true.
		if (items.length)
			flushing = flushing
				.catch((e) => {
					if (taskIsLost(e)) throw e;
					hooks.log?.(`transcript upload failed: ${e}`);
				})
				.then(() => (uploading ? hooks.onItems(items) : undefined));
		return flushing;
	};
	const graceMs = hooks.graceMs ?? GRACE_MS;
	const wait = (ms: number) =>
		new Promise<void>((r) => {
			// Without unref a machine that shuts down would wait for it.
			setTimeout(r, ms).unref();
		});
	let sessionId: string | undefined;
	let cancelled = false;
	const { promise: told, resolve: tell } = Promise.withResolvers<void>();
	const { promise: stopped, resolve: stop } =
		Promise.withResolvers<RunOutcome>();
	// Set when a deny verdict was delivered: the task is terminal, so any
	// request still queued on parkGuard answers reject locally instead of
	// parking against a failed row (which would 409).
	let deniedRun = false;
	/** The pending parked permission request, if any; `asked` once the plane has
	 * confirmed it, which also clears the answer to the one before. The plane
	 * repeats an answer until it arrives, so a grant counts only if this same
	 * request was already asked when the heartbeat left: it never approves a
	 * later one. */
	type Verdict = "granted" | "denied" | "cancelled";
	let parked: { settle: (v: Verdict) => void; asked: boolean } | null = null;
	/** Serializes parking (NEVR-212 defect 1): while a request is parked, a
	 * concurrent one awaits this gate. The gate opens only when the parked
	 * request fully settled (verdict delivered, items flushed, response sent) —
	 * by then a heartbeat has already moved the plane row out of
	 * needs_permission, so the queued request parks against a resumable row
	 * instead of wedging or requeueing. */
	let parkGate: Promise<void> = Promise.resolve();
	/** How many this attempt has asked; they go out in this order. */
	let requests = 0;
	const settleParked = (v: Verdict) => {
		const question = parked;
		parked = null;
		if (v === "denied") deniedRun = true;
		question?.settle(v);
	};
	const flushTimer = setInterval(() => void flush().catch(() => {}), 500);
	const beat = setInterval(async () => {
		const waiting = parked?.asked ? parked : null;
		try {
			const state = await hooks.heartbeat(waiting !== null);
			// A denial ends the whole run, so it needs no such care.
			if (
				state.permission === "denied" ||
				(state.permission && waiting && waiting === parked)
			)
				settleParked(state.permission);
			if (state.cancelled && !cancelled) {
				cancelled = true;
				tell();
				settleParked("cancelled");
				const end = () =>
					stop({ outcome: "cancelled", stopReason: "cancelled" });
				// Nothing to tell the harness yet, and it may never answer.
				if (!sessionId) return end();
				// Nor may it answer this, or even take it.
				void wait(graceMs).then(end);
				await agent.notify(acp.AGENT_METHODS.session_cancel, { sessionId });
			}
		} catch (error) {
			hooks.log?.(`heartbeat failed: ${error}`);
		}
	}, hooks.heartbeatMs);

	const drive = (async (): Promise<RunOutcome> => {
		try {
			const { agentCapabilities } = await agent.request(
				acp.AGENT_METHODS.initialize,
				{
					protocolVersion: acp.PROTOCOL_VERSION,
					clientCapabilities: {
						fs: { readTextFile: false, writeTextFile: false },
					},
				},
			);
			const setup: acp.NewSessionRequest = {
				cwd: hooks.workdir,
				mcpServers: task.agent.mcpServers.map(
					(s): acp.McpServer => ({
						name: s.name,
						command: s.command,
						args: [...s.args],
						env: [...s.env],
					}),
				),
			};
			// Go on in the harness's own session if it still has it. Load, not
			// resume: a load must repeat the conversation before it answers, so
			// one that repeats nothing did not find it. The answer cannot tell:
			// an agent may say null, and the SDK turns that into the {} of a
			// good load.
			const own = task.resume?.nativeSessionId;
			let old: acp.LoadSessionResponse | null = null;
			if (own && agentCapabilities?.loadSession) {
				skipped = own;
				old = await agent
					.request(acp.AGENT_METHODS.session_load, { ...setup, sessionId: own })
					.catch((error) => {
						hooks.log?.(`session not loaded: ${error}`);
						return null;
					});
				if (!repeated) old = null;
				if (old) skipped = undefined;
			}
			const loaded = Boolean(old);
			const session =
				own && old
					? { ...old, sessionId: own }
					: await agent.request(acp.AGENT_METHODS.session_new, setup);
			sessionId = session.sessionId;
			// Receipt rides the start report (NEVR-624): composed here, pure over
			// the descriptor — these are exactly the values the seed composition
			// below embeds and the config newSession just consumed, so the same
			// round trip that marks the attempt running records what it received.
			await hooks.onStart(session.sessionId, contextReceipt(task, loaded));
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
			if (task.agent.instructions && !loaded)
				seed.push(task.agent.instructions);
			if (task.resume && !loaded) seed.push(renderResumeDigest(task.resume));
			seed.push(task.prompt);
			// The WIRE prompt carries the digest; the STORED user message does
			// not (rework defect 1). The digest is derived from prior
			// attempts' items — persisting it here would nest it into the next
			// resume's replay, where the renderer's per-item clip collapses it
			// and a second consecutive lease expiry would lose the chain's
			// real context. The transcript records only what a fresh attempt
			// would re-receive: instructions plus the original prompt.
			const recorded: string[] = [];
			if (task.agent.instructions && !loaded)
				recorded.push(task.agent.instructions);
			recorded.push(task.prompt);
			folder.userPrompt(recorded.join("\n\n---\n\n"));
			const text = seed.join("\n\n---\n\n");
			// Before the prompt there is nothing to cancel, so just do not send it.
			if (cancelled) return { outcome: "cancelled", stopReason: "cancelled" };
			const res = await agent.request(acp.AGENT_METHODS.session_prompt, {
				sessionId: session.sessionId,
				prompt: [{ type: "text", text }],
			});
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
			const { stopReason } = res;
			const base = cancelled
				? { outcome: "cancelled" as const, stopReason }
				: (STOP[stopReason] ?? {
						outcome: "failed" as const,
						stopReason,
						failureCode: "agent_error.prompt_failed" as FailureCode,
					});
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

	let outcome = await Promise.race([drive, exited, stopped]);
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
	const uploaded = flush(true)
		.catch((error) => hooks.log?.(`final flush failed: ${error}`))
		.then(() => {
			uploading = false;
		});
	await Promise.race([uploaded, told, wait(graceMs)]);
	child.kill("SIGTERM");
	const killer = setTimeout(() => child.kill("SIGKILL"), 3000);
	await Promise.race([exited, new Promise((r) => setTimeout(r, 3500))]);
	clearTimeout(killer);
	// The plane takes no transcript after the finish, so wait for a slow one, and
	// keep the lease meanwhile: without it the plane gives the prompt out again.
	// After a cancel it takes none anyway.
	await Promise.race([uploaded, told, wait(task.leaseMs)]);
	clearInterval(beat);
	if (uploading) hooks.log?.("last upload given up");
	uploading = false;
	// A turn that ended by itself after all keeps its reason: the plane must know
	// that the agent had the message.
	return cancelled && outcome.outcome !== "completed"
		? {
				outcome: "cancelled",
				stopReason: outcome.stopReason ?? "cancelled",
				usage: outcome.usage,
			}
		: outcome;
}
