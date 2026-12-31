import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * NEVR-1386 — the bounded-listing gate (the Paseo #15554 3/3 pattern: the
 * unbounded read dies and a permanent guardrail keeps it dead).
 *
 * The operator surface's three org-wide list routes — GET
 * /orgs/:org/v1/{nodes,agents,budgets} — must stay bounded keyset-paginated
 * queries: a server-side LIMIT, a cursor a client can follow to exhaustion,
 * and count/hasMore/nextCursor on the response. The behaviour is pinned by
 * the integration tests (tests/integration/agents.test.ts, P1a/P1b). What
 * only a static gate can pin is the defect class itself: an org-wide
 * `SELECT *` without a bound can come back through any refactor that keeps
 * the response shape — slice the page client-side and every behaviour test
 * stays green while the server maps the whole org per request again. So
 * this gate reads the two seam files and fails CI on the regression.
 *
 * Precedent (Paseo, 2026-12-29, the bounded-agent-queries trilogy): their
 * 3/3 deleted the readAll/listAll heads and added permanent regression
 * guardrails so the unbounded shape could not quietly return.
 */

const ROOT = join(import.meta.dir, "..", "..");
const STORE = join(ROOT, "packages", "agents", "src", "store.ts");
const HTTP = join(ROOT, "packages", "agents", "src", "http.ts");

/** An org-wide star-selected read in store.ts, as a template-literal span:
 * the text from the SELECT to the end of the template literal. A template
 * literal cannot contain a raw backtick, so the first backtick after the
 * SELECT ends the span — unless a nested `${sql\`…\`}` fragment intervenes,
 * which only ever SHORTENS the span and so can only make this gate stricter
 * (a false alarm, never a miss). The projection may carry extra columns
 * after the star (`SELECT *, created_at::text AS …`), and the org
 * predicate must LEAD the WHERE clause: point lookups (`WHERE id=… AND
 * org=…`) are bounded by the primary key and are none of this gate's
 * business; so are the count aggregates, which select no star at all and
 * return one row by construction. */
const ORG_WIDE_SELECT_STAR =
	/SELECT\s+\*(?:\s*,[^`]*)?\s+FROM\s+(agent_node|agent|agent_budget)\s+WHERE\s+org\s*=\s*\$\{org\}[^`]*/g;

/** The pure engine: every bounded-listing-law violation in the two seam
 * files. Empty on a clean tree (the baseline test pins that). */
function boundedFindings(store: string, http: string): string[] {
	const findings: string[] = [];
	for (const m of store.matchAll(ORG_WIDE_SELECT_STAR)) {
		if (!/\bLIMIT\b/.test(m[0]))
			findings.push(
				`[R1] store.ts reads org-wide without a bound: SELECT * FROM ${m[1]} WHERE org=… — the bounded-listing law (NEVR-1386) requires LIMIT on every org-wide list read`,
			);
	}
	for (const call of [
		"store.listNodes(",
		"store.listAgents(",
		"store.listBudgets(",
	] as const) {
		const at = http.indexOf(call);
		if (at < 0) {
			findings.push(`[R2] http.ts lost the ${call} route handler`);
			continue;
		}
		// The response object follows the store call in the same handler.
		const region = http.slice(at, at + 400);
		for (const field of ["count:", "hasMore:", "nextCursor:"])
			if (!region.includes(field))
				findings.push(
					`[R2] the ${call} response drops ${field} — a bounded page carries it (NEVR-1386)`,
				);
	}
	if (!store.includes("export const LIST_PAGE_SIZE = 200"))
		findings.push(
			"[R3] LIST_PAGE_SIZE must stay 200 — page default and max both match listTasks' LIMIT 200 (NEVR-1386)",
		);
	if ((store.match(/ORDER BY created_at DESC LIMIT 200/g) ?? []).length < 2)
		findings.push(
			"[R4] listTasks stays exactly as it was — already bounded at LIMIT 200 on both branches (NEVR-1386 scope guard)",
		);
	return findings;
}

/** Seed a violation, expect the engine to catch exactly it, always restore. */
function withMutation(
	file: string,
	mutate: (text: string) => string,
	run: () => void,
): void {
	const original = readFileSync(file, "utf8");
	let restored = false;
	try {
		writeFileSync(file, mutate(original));
		run();
	} finally {
		writeFileSync(file, original);
		restored = true;
	}
	expect(restored, "mutation must be restored").toBe(true);
}

// --- baseline: the clean tree carries the law ---------------------------------

test("NEVR-1386 baseline: the three org-wide list reads are bounded and the routes keep their pagination fields", () => {
	const store = readFileSync(STORE, "utf8");
	const http = readFileSync(HTTP, "utf8");
	expect(
		boundedFindings(store, http),
		"the clean tree must carry the law",
	).toEqual([]);
	// And positively: the gate sees the three bounded reads at all — a
	// pattern that silently matches nothing would make the baseline vacuous.
	expect([...store.matchAll(ORG_WIDE_SELECT_STAR)]).toHaveLength(3);
});

// --- catch behaviour: sabotage-and-revert negative controls -------------------

test("NEVR-1386 R1: reverting one list read to an unbounded org-wide SELECT fails the gate", () => {
	withMutation(
		STORE,
		// Strip the LIMIT from the FIRST bounded page fetch (nodes).
		(text) =>
			text.replace(
				/ORDER BY created_at, id\s+LIMIT \$\{args\.limit \+ 1\}/,
				"ORDER BY created_at, id",
			),
		() => {
			const findings = boundedFindings(
				readFileSync(STORE, "utf8"),
				readFileSync(HTTP, "utf8"),
			);
			expect(findings).toHaveLength(1);
			expect(findings[0]).toContain("[R1]");
			expect(findings[0]).toContain("agent_node");
		},
	);
	// The restore must itself be gate-clean (guards a half-restore).
	expect(
		boundedFindings(readFileSync(STORE, "utf8"), readFileSync(HTTP, "utf8")),
		"clean after restore",
	).toEqual([]);
});

test("NEVR-1386 R2: a route response that drops its pagination fields fails the gate", () => {
	withMutation(
		HTTP,
		// Drop nextCursor from the FIRST list route's response (nodes).
		(text) => text.replace("nextCursor: page.nextCursor,", ""),
		() => {
			const findings = boundedFindings(
				readFileSync(STORE, "utf8"),
				readFileSync(HTTP, "utf8"),
			);
			expect(findings).toHaveLength(1);
			expect(findings[0]).toContain("[R2]");
			expect(findings[0]).toContain("store.listNodes(");
		},
	);
});

test("NEVR-1386 R3: growing the page size past listTasks' bound fails the gate", () => {
	withMutation(
		STORE,
		(text) =>
			text.replace(
				"export const LIST_PAGE_SIZE = 200",
				"export const LIST_PAGE_SIZE = 500",
			),
		() => {
			const findings = boundedFindings(
				readFileSync(STORE, "utf8"),
				readFileSync(HTTP, "utf8"),
			);
			expect(findings).toHaveLength(1);
			expect(findings[0]).toContain("[R3]");
		},
	);
});

test("NEVR-1386 R4: unbounding listTasks fails the gate (it was already bounded; scope guard)", () => {
	withMutation(
		STORE,
		(text) =>
			text.replaceAll(
				"ORDER BY created_at DESC LIMIT 200",
				"ORDER BY created_at DESC",
			),
		() => {
			const findings = boundedFindings(
				readFileSync(STORE, "utf8"),
				readFileSync(HTTP, "utf8"),
			);
			expect(findings).toHaveLength(1);
			expect(findings[0]).toContain("[R4]");
		},
	);
});
