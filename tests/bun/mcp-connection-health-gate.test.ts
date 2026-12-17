import { expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * NEVR-1137 — MCP connection-health contracts drift gate (the
 * design-doc-gate / scope-audit-gate pattern: read source and docs, assert).
 *
 * Part (a) pins the wiring: the contracts doc exists, carries the five laws
 * (MCH1–MCH5), enumerates the five states exactly, names the standing guard,
 * and its provenance line names the primary sources (the Devin Dec 11
 * changelog entry, Paseo #11988, Multica #12713 / #12696).
 *
 * Part (b) pins the baseline: the doc's classification → state table is a
 * bijection with the toolgw's real `new Denied(...)` inventory — every code
 * in the scanned files (`remote-mcp.ts`, `mcp.ts`, every `*-check.ts`
 * sibling) has exactly one row, every row's code is really constructed, every
 * projected state is one of the five or the explicit non-connection marker,
 * row statuses match the construction sites, and no failure code projects to
 * `disabled` (MCH1's machine-checkable core).
 *
 * Part (c) is the catch behaviour: mutations of the doc (a dropped row, an
 * invented row, a `disabled` projection, a state outside the five) and of
 * the source (a re-classified Denied reason) must each redden the checker,
 * and reverting must go green — the projection and the classification
 * cannot drift apart silently.
 */

const ROOT = join(import.meta.dir, "..", "..");
const TOOLGW = join(ROOT, "apps", "toolgw", "src");
const DOC = join(ROOT, "docs", "design", "mcp-connection-health-contracts.md");
const REMOTE_MCP = join(TOOLGW, "remote-mcp.ts");

const FIVE_STATES = [
	"connected",
	"auth-failed",
	"unreachable",
	"not-configured-valid",
	"disabled",
] as const;

const rel = (file: string) => file.slice(ROOT.length + 1);

/** The scanned set: the two connection modules plus every sibling check file. */
function scannedFiles(): string[] {
	const checks = readdirSync(TOOLGW)
		.filter((name) => name.endsWith("-check.ts"))
		.sort()
		.map((name) => join(TOOLGW, name));
	return [REMOTE_MCP, join(TOOLGW, "mcp.ts"), ...checks];
}

type Site = { code: string; status: string; file: string };

/** Static scan for `new Denied(<literal>, "<code>")` construction sites.
 * Non-literal constructions are reported as dynamic: a reason that is not a
 * literal cannot be pinned in the table and must not hide from the
 * inventory. */
function scanSites(files = scannedFiles()): {
	sites: Site[];
	dynamic: string[];
} {
	const sites: Site[] = [];
	const dynamic: string[] = [];
	for (const file of files) {
		const text = readFileSync(file, "utf8");
		const literal = /new\s+Denied\(\s*(\d{3})\s*,\s*"([a-z0-9_]+)"\s*\)/g;
		let literalCount = 0;
		for (const match of text.matchAll(literal)) {
			sites.push({
				status: match[1] ?? "",
				code: match[2] ?? "",
				file,
			});
			literalCount++;
		}
		const looseCount = [...text.matchAll(/new\s+Denied\s*\(/g)].length;
		if (looseCount !== literalCount)
			dynamic.push(
				`${rel(file)}: ${looseCount - literalCount} non-literal Denied construction(s)`,
			);
	}
	return { sites, dynamic };
}

type Row = { code: string; status: string; state: string };

/** Parse the doc's classification → state projection table as rows. */
function docRows(text = readFileSync(DOC, "utf8")): Row[] {
	const lines = text.split("\n");
	const start = lines.findIndex((line) =>
		line.startsWith("## The classification"),
	);
	expect(
		start,
		"the doc must carry the projection-table section",
	).toBeGreaterThan(-1);
	let end = lines.length;
	for (let index = start + 1; index < lines.length; index++) {
		if (lines[index]?.startsWith("## ")) {
			end = index;
			break;
		}
	}
	const rows: Row[] = [];
	for (const line of lines.slice(start + 1, end)) {
		const match =
			/^\|\s*`([a-z0-9_]+)`\s*\|\s*(\d{3})\s*\|\s*([^|]+?)\s*\|/.exec(line);
		if (!match) continue;
		rows.push({
			code: match[1] ?? "",
			status: match[2] ?? "",
			state: match[3] ?? "",
		});
	}
	return rows;
}

const stateOf = (row: Row) => row.state.trim().replace(/^`|`$/g, "");

/** The drift verdict: every failure the bijection finds; empty = green. */
function driftFailures(rows: Row[], sites: Site[]): string[] {
	const failures: string[] = [];
	const siteCodes = new Map<string, Set<string>>();
	for (const site of sites) {
		const statuses = siteCodes.get(site.code) ?? new Set<string>();
		statuses.add(site.status);
		siteCodes.set(site.code, statuses);
	}
	const rowCounts = new Map<string, number>();
	for (const row of rows)
		rowCounts.set(row.code, (rowCounts.get(row.code) ?? 0) + 1);
	// Every scanned code has a mapping row.
	for (const code of siteCodes.keys())
		if ((rowCounts.get(code) ?? 0) === 0)
			failures.push(`code without a mapping row: ${code}`);
	// Every table row's code is really constructed — no duplicates either.
	for (const [code, count] of rowCounts)
		if (!siteCodes.has(code))
			failures.push(`doc table row without a code: ${code}`);
		else if (count > 1) failures.push(`duplicate rows for: ${code}`);
	// One HTTP status per code, and the row agrees with the scan.
	for (const [code, statuses] of siteCodes)
		if (statuses.size > 1)
			failures.push(
				`code with mixed HTTP statuses: ${code} (${[...statuses].join(", ")})`,
			);
	for (const row of rows) {
		const scanned = siteCodes.get(row.code);
		if (scanned && !scanned.has(row.status))
			failures.push(
				`row status disagrees with the scan: ${row.code} ${row.status}`,
			);
	}
	// The state cell is exactly one of the five, or the non-connection
	// marker; a classified failure never projects to `disabled` (MCH1).
	for (const row of rows) {
		const cell = row.state.trim();
		if (cell === "—") continue;
		const state = stateOf(row);
		if (!(FIVE_STATES as readonly string[]).includes(state))
			failures.push(`state outside the five: ${row.code} → ${cell}`);
		if (state === "disabled")
			failures.push(`failure code projects to disabled (MCH1): ${row.code}`);
	}
	return failures;
}

// --- part (a): wiring -------------------------------------------------------------------------

test("NEVR-1137 wiring: the contracts doc carries the five laws, the exact five-state enumeration, and the provenance line", () => {
	const doc = readFileSync(DOC, "utf8");
	for (let law = 1; law <= 5; law++)
		expect(doc, `law MCH${law} present`).toMatch(
			new RegExp(`^### MCH${law} — `, "m"),
		);
	expect(doc, "MCH2 enumerates the five states exactly").toContain(
		"connected / auth-failed / unreachable / not-configured-valid / disabled",
	);
	// The standing guard is named in the doc.
	expect(doc).toContain("tests/bun/mcp-connection-health-gate.test.ts");
	// Provenance: the primary sources the pin was adopted from.
	expect(doc).toContain("devin.ai/changelog");
	expect(doc).toContain("2026-12-11");
	expect(doc).toContain("#11988");
	expect(doc).toContain("#12713");
	expect(doc).toContain("#12696");
	// The seams the projection builds on are named.
	expect(doc).toContain("apps/toolgw/src/remote-mcp.ts");
	expect(doc).toContain("apps/toolgw/src/mcp.ts");
});

// --- part (b): baseline -----------------------------------------------------------------------

test("NEVR-1137 baseline: the projection table is a bijection with the toolgw's Denied inventory", () => {
	const { sites, dynamic } = scanSites();
	expect(
		dynamic,
		"no non-literal Denied constructions may hide from the inventory",
	).toEqual([]);
	const failures = driftFailures(docRows(), sites);
	expect(
		failures,
		"the projection and the classification cannot drift apart",
	).toEqual([]);
	// The table uses the projection's codomain — `disabled` excepted: it is
	// the config axis's own state and never comes from a Denied code (MCH1).
	const rows = docRows();
	for (const state of FIVE_STATES.filter((s) => s !== "disabled"))
		expect(
			rows.some((row) => stateOf(row) === state),
			`at least one code projects to ${state}`,
		).toBe(true);
});

// --- part (c): catch behaviour (sabotage-and-revert) -------------------------------------------

/** Mutate the doc, run the drift checker on the mutated text, always restore. */
function withDocMutation(
	mutate: (text: string) => string,
	run: (failures: string[]) => void,
): void {
	const original = readFileSync(DOC, "utf8");
	let restored = false;
	try {
		const mutated = mutate(original);
		expect(mutated, "mutation must change the doc").not.toBe(original);
		run(driftFailures(docRows(mutated), scanSites().sites));
	} finally {
		writeFileSync(DOC, original);
		restored = true;
	}
	expect(restored, "mutation must be restored").toBe(true);
}

test("NEVR-1137 catch behaviour: dropping a mapping row reddens the bijection; revert goes green", () => {
	withDocMutation(
		(text) =>
			text.replace(
				/\n\| `remote_http_status` \| 502 \| `auth-failed`[^\n]*/,
				"",
			),
		(failures) => {
			expect(failures).toContain(
				"code without a mapping row: remote_http_status",
			);
		},
	);
	expect(driftFailures(docRows(), scanSites().sites)).toEqual([]);
});

test("NEVR-1137 catch behaviour: a row whose code is never thrown reddens", () => {
	withDocMutation(
		(text) =>
			text.replace(
				"| `remote_http_status` | 502 | `auth-failed`",
				"| `remote_probe_invented` | 502 | `auth-failed`",
			),
		(failures) => {
			expect(failures).toContain(
				"doc table row without a code: remote_probe_invented",
			);
			expect(failures).toContain(
				"code without a mapping row: remote_http_status",
			);
		},
	);
	expect(driftFailures(docRows(), scanSites().sites)).toEqual([]);
});

test("NEVR-1137 catch behaviour: a failure code projecting to disabled reddens (MCH1)", () => {
	withDocMutation(
		(text) =>
			text.replace(
				"| `missing_identity` | 401 | `not-configured-valid`",
				"| `missing_identity` | 401 | `disabled`",
			),
		(failures) => {
			expect(failures).toContain(
				"failure code projects to disabled (MCH1): missing_identity",
			);
		},
	);
	expect(driftFailures(docRows(), scanSites().sites)).toEqual([]);
});

test("NEVR-1137 catch behaviour: a state outside the five reddens", () => {
	withDocMutation(
		(text) =>
			text.replace(
				"| `remote_timeout` | 504 | `unreachable`",
				"| `remote_timeout` | 504 | `sorta-unreachable`",
			),
		(failures) => {
			expect(failures).toContain(
				"state outside the five: remote_timeout → `sorta-unreachable`",
			);
		},
	);
	expect(driftFailures(docRows(), scanSites().sites)).toEqual([]);
});

test("NEVR-1137 catch behaviour: re-classifying a Denied reason in the toolgw reddens the gate", () => {
	// Transient sabotage of the classification site, restored in finally —
	// the scope-audit withMutation pattern; the shipped diff never touches
	// app code.
	const original = readFileSync(REMOTE_MCP, "utf8");
	let restored = false;
	try {
		const mutated = original.replace(
			'"remote_bounds_invalid"',
			'"remote_bounds_drift_probe"',
		);
		expect(mutated, "sabotage anchor must exist").not.toBe(original);
		writeFileSync(REMOTE_MCP, mutated);
		const failures = driftFailures(docRows(), scanSites().sites);
		expect(failures).toContain(
			"code without a mapping row: remote_bounds_drift_probe",
		);
		expect(failures).toContain(
			"doc table row without a code: remote_bounds_invalid",
		);
	} finally {
		writeFileSync(REMOTE_MCP, original);
		restored = true;
	}
	expect(restored, "sabotage must be restored").toBe(true);
	expect(driftFailures(docRows(), scanSites().sites)).toEqual([]);
});
