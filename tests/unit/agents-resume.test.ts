import { expect, test } from "vitest";
import {
	RESUME_ITEM_RENDER_CAP as RENDER_CAP,
	renderResumeDigest,
} from "../../apps/stellarc-node/src/runner";
import type {
	ResumeItem,
	TaskResume,
} from "../../packages/agents/src/protocol";
import {
	capReplayItems,
	RESUMABLE_FAILURE_CODES,
	RESUME_TOKEN_BUDGET,
} from "../../packages/agents/src/store";

const at = "2026-11-01T00:00:00.000Z";
const item = (
	seq: number,
	kind: ResumeItem["kind"],
	body: unknown,
): ResumeItem => ({
	seq,
	kind,
	body,
	occurredAt: at,
});

// ── capReplayItems (NEVR-415): tail-kept token budget on the replay payload ──

test("resume cap keeps the tail within the budget and counts the omitted head", () => {
	// 100 items whose raw JSON (~1k chars each) is below the render clip, so
	// each costs its full size: the budget (24k tokens ≈ 96k chars) fits only
	// the newest ~90 — the tail, contiguously, with the head counted omitted.
	const mid = (seq: number) =>
		item(seq, "message", {
			role: "assistant",
			content: [{ type: "text", text: "x".repeat(1_000) }],
		});
	const { items, omitted } = capReplayItems(
		Array.from({ length: 100 }, (_, i) => mid(i + 1)),
	);
	expect(omitted).toBeGreaterThan(0);
	expect(items.length + omitted).toBe(100);
	// The kept items are exactly the newest `items.length` seqs, in order.
	expect(items[0].seq).toBe(omitted + 1);
	expect(items.at(-1)?.seq).toBe(100);
});

test("resume cap counts each item at its rendered size, not raw JSON — mid-size items that render small all ride the payload (rework defect 3)", () => {
	// 40 items × ~3k raw chars: raw-size accounting would keep only ~31 even
	// though each renders to one ~1.5k digest line (the renderer clips every
	// line) — budget spent on wire bytes the prompt discards.
	const mid = (seq: number) =>
		item(seq, "message", {
			role: "assistant",
			content: [{ type: "text", text: "y".repeat(3_000) }],
		});
	const { items, omitted } = capReplayItems(
		Array.from({ length: 40 }, (_, i) => mid(i + 1)),
	);
	expect(items).toHaveLength(40);
	expect(omitted).toBe(0);
});

test("resume cap filters bookkeeping kinds before budgeting — they neither ride the payload nor count as omitted", () => {
	const { items, omitted } = capReplayItems([
		item(1, "usage", { contextTokens: 800 }),
		item(2, "config", { model: "fake-large", applied: true }),
		item(3, "harness_meta", { subtype: "plan", data: {} }),
		item(4, "message", { role: "assistant", content: [] }),
	]);
	expect(items.map((i) => i.seq)).toEqual([4]);
	expect(omitted).toBe(0);
});

test("resume cap always keeps the newest item, even oversized, and tolerates an empty prior", () => {
	const giant = capReplayItems([
		item(1, "tool_result", { output: "y".repeat(RESUME_TOKEN_BUDGET * 8) }),
	]);
	expect(giant.items).toHaveLength(1);
	expect(giant.omitted).toBe(0);
	expect(capReplayItems([])).toEqual({ items: [], omitted: 0 });
	// A prior that is ALL bookkeeping replays nothing — a digest header with
	// zero items, never a fabricated transcript.
	const none = capReplayItems([item(1, "usage", { tokensTotal: 5 })]);
	expect(none).toEqual({ items: [], omitted: 0 });
});

// ── renderResumeDigest (NEVR-415): the prompt block that seeds the session ──

const digestOf = (items: ResumeItem[], omitted = 0) =>
	renderResumeDigest({
		fromAttempt: 1,
		failureCode: "platform.lease_expired",
		items,
		omitted,
	});

test("resume digest renders every replayable kind compactly", () => {
	const digest = digestOf([
		item(0, "message", {
			role: "user",
			content: [{ type: "text", text: "fix the flaky test" }],
		}),
		item(1, "thinking", { text: "the timer is racy" }),
		item(2, "tool_call", {
			call_id: "call-1",
			title: "Run tests",
			kind: "execute",
			status: "pending",
			input: { command: "bun test" },
		}),
		item(3, "tool_result", {
			call_id: "call-1",
			status: "completed",
			is_error: false,
			title: "Run tests",
			content: [],
			output: { pass: 41, fail: 1 },
		}),
		item(4, "approval", {
			request: { toolName: "deploy", arguments: { target: "prod" } },
			status: "granted",
		}),
		item(5, "push", {
			commitSha: "0123456789abcdef0123456789abcdef01234567",
			ref: "refs/remotes/origin/main",
		}),
		item(6, "resumed_from", { resumedFromAttempt: 1 }),
	]);
	expect(digest).toContain("## Prior attempt context (attempt 1)");
	expect(digest).toContain("platform.lease_expired");
	expect(digest).toContain("Continue the task from where the transcript ends");
	expect(digest).toContain("[user] fix the flaky test");
	expect(digest).toContain("[thought] the timer is racy");
	expect(digest).toContain(
		'[tool_call Run tests (call-1)] {"command":"bun test"}',
	);
	expect(digest).toContain(
		'[tool_result completed (call-1)] {"pass":41,"fail":1}',
	);
	expect(digest).toContain('[permission granted deploy] {"target":"prod"}');
	expect(digest).toContain("[pushed 0123456789 → refs/remotes/origin/main]");
	expect(digest).toContain("[resumed from attempt 1]");
	// oldest first — the digest preserves transcript order
	expect(digest.indexOf("[user] fix the flaky test")).toBeLessThan(
		digest.indexOf("[tool_result completed (call-1)]"),
	);
});

test("resume digest truncates pathological items and notes the omitted head", () => {
	const digest = digestOf(
		[
			item(0, "message", {
				role: "assistant",
				content: [{ type: "text", text: "z".repeat(99_000) }],
			}),
		],
		2,
	);
	expect(digest).toContain("[truncated");
	expect(digest.length).toBeLessThan(RENDER_CAP * 2);
	expect(digest).toContain("(2 older item(s) omitted for length)");
});

test("resume digest skips bookkeeping kinds instead of dumping raw bodies", () => {
	const digest = digestOf([
		item(0, "usage", { contextTokens: 800 }),
		item(1, "harness_meta", { subtype: "plan", data: { secret: "nope" } }),
		item(2, "message", {
			role: "assistant",
			content: [{ type: "text", text: "kept" }],
		}),
	]);
	expect(digest).toContain("[assistant] kept");
	expect(digest).not.toContain("contextTokens");
	expect(digest).not.toContain("secret");
});

// ── truncation honesty (NEVR-938): a broken chain link is named, never ──────
// presented as a complete record (Paseo #11711's read half).

const TRUNCATION_SENTENCE =
	" The chain stops at attempt 1 — items before it are missing.";

test("resume digest names a broken chain link — a short read is never presented as the whole record", () => {
	const digest = renderResumeDigest({
		fromAttempt: 3,
		failureCode: "platform.lease_expired",
		items: [
			item(0, "message", {
				role: "user",
				content: [{ type: "text", text: "resume me" }],
			}),
		],
		omitted: 0,
		truncated: 1,
	});
	expect(digest).toContain(
		"The chain stops at attempt 1 — items before it are missing.",
	);
	// The sentence rides the HEADER, so the model reads what the replay
	// does not carry before it reads what it does.
	expect(digest.indexOf("items before it are missing")).toBeLessThan(
		digest.indexOf("[user] resume me"),
	);
});

test("resume digest header is byte-identical without a truncation — a legitimate fresh root stays unannotated", () => {
	const resume = {
		fromAttempt: 3,
		failureCode: "platform.lease_expired",
		items: [
			item(0, "message", {
				role: "user",
				content: [{ type: "text", text: "resume me" }],
			}),
		],
		omitted: 0,
	} satisfies TaskResume;
	const intact = renderResumeDigest(resume);
	expect(intact).not.toContain("items before it are missing");
	const truncated = renderResumeDigest({ ...resume, truncated: 1 });
	expect(truncated.replace(TRUNCATION_SENTENCE, "")).toBe(intact);
});

// ── RESUMABLE_FAILURE_CODES (NEVR-462): transcript-safe platform codes ───────

test("resumable failure codes are exactly the transcript-safe platform codes — protocol_error and agent_error.* stay out", () => {
	// Admission rule (NEVR-462): a code rides the resume when its failure
	// mechanism cannot have corrupted the RECORDED transcript. Every item
	// body is Schema-decoded at the ingest seam before insert, so platform
	// faults truncate at worst — they cannot corrupt what persisted.
	expect([...RESUMABLE_FAILURE_CODES].sort()).toEqual([
		"platform.harness_exited",
		"platform.harness_unavailable",
		"platform.lease_expired",
		"platform.node_error",
	]);
	// Held out pending one real case with evidence: a harness violating the
	// protocol mid-stream (the attribution race moves most exits to
	// harness_exited anyway).
	expect(RESUMABLE_FAILURE_CODES.has("platform.protocol_error")).toBe(false);
	// The transcript may be the poison — agent faults never replay.
	for (const code of [
		"agent_error.refusal",
		"agent_error.max_tokens",
		"agent_error.max_turn_requests",
		"agent_error.prompt_failed",
		"agent_error.permission_denied",
	]) {
		expect(RESUMABLE_FAILURE_CODES.has(code)).toBe(false);
	}
});
