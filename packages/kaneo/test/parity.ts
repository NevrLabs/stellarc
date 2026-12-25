/* biome-ignore-all lint/suspicious/noConsole: CLI parity report */
/**
 * Parity harness: drive the Effect-native Kaneo endpoints and the lifted
 * legacy tree with the same requests against the same database, and compare
 * status + JSON. Native: STELLARC_KANEO=on (default). Legacy: a second host
 * with STELLARC_KANEO_NATIVE=off.
 *
 * usage: bun tools/kaneo-parity.ts <nativeBase> <legacyBase> <cookieJar> <orgId>
 */
export type ParityRow = {
	name: string;
	native: number;
	legacy: number;
	ok: boolean;
	diff?: { native: string; legacy: string };
};

export async function runParity(
	nativeBase: string,
	legacyBase: string,
	cookie: string,
	org: string,
): Promise<ParityRow[]> {
	const headers = {
		cookie,
		"content-type": "application/json",
		origin: "http://localhost:5273",
	};

	type Step = {
		name: string;
		method: string;
		path: (ctx: Record<string, string>) => string;
		body?: (ctx: Record<string, string>) => unknown;
		capture?: (json: unknown, ctx: Record<string, string>) => void;
		anon?: boolean;
	};

	// Volatile values differ between the two runs by construction.
	const VOLATILE = new Set([
		"id",
		"createdAt",
		"updatedAt",
		"archivedAt",
		"boardId",
		"slug",
		"name",
		"taskId",
		"columnId",
	]);
	const shape = (x: unknown) =>
		typeof x === "string" && /^\d{4}-\d\d-\d\dT[\d:]{8}\.\d{3}Z$/.test(x)
			? "date"
			: x === null
				? "null"
				: typeof x;
	const normalize = (v: unknown): unknown => {
		if (Array.isArray(v)) return v.map(normalize);
		if (v && typeof v === "object")
			return Object.fromEntries(
				// Key order is compared too: it is what the client receives.
				Object.entries(v as Record<string, unknown>)
					.map(([k, x]) => [
						k,
						k === "name" && typeof x === "string"
							? x
									.replace(/Parity [nl]\d+/, "Parity <tag>")
									.replace(/^(L2?)-[nl]$/, "$1-<tag>")
							: VOLATILE.has(k) && k !== "name"
								? shape(x)
								: normalize(x),
					]),
			);
		return v;
	};

	const steps = (tag: string): Step[] => [
		{
			name: "list boards",
			method: "GET",
			path: () => `/api/board?organizationId=${org}`,
		},
		{
			name: "list (archived)",
			method: "GET",
			path: () => `/api/board?organizationId=${org}&includeArchived=true`,
		},
		{
			name: "list unauthenticated",
			method: "GET",
			path: () => `/api/board?organizationId=${org}`,
			anon: true,
		},
		{
			name: "list foreign org",
			method: "GET",
			path: () => "/api/board?organizationId=nope",
		},
		{
			name: "create board",
			method: "POST",
			path: () => "/api/board",
			body: () => ({
				name: `Parity ${tag}`,
				organizationId: org,
				icon: "Layout",
				slug: `parity-${tag}`,
			}),
			capture: (j, c) => {
				c.board = (j as { id: string }).id;
			},
		},
		{
			name: "create board (bad body)",
			method: "POST",
			path: () => "/api/board",
			body: () => ({ name: 1 }),
		},
		{ name: "get board", method: "GET", path: (c) => `/api/board/${c.board}` },
		{
			name: "get missing board",
			method: "GET",
			path: () => "/api/board/does-not-exist",
		},
		{
			name: "update board",
			method: "PUT",
			path: (c) => `/api/board/${c.board}`,
			body: () => ({
				name: `Parity ${tag} v2`,
				icon: "Box",
				slug: `parity-${tag}`,
				description: "d",
				isPublic: false,
				subtaskDepthLimit: 3,
			}),
		},
		{
			name: "update board (orders, assignee)",
			method: "PUT",
			path: (c) => `/api/board/${c.board}`,
			body: () => ({
				name: `Parity ${tag} v3`,
				icon: "Box",
				slug: `parity-${tag}`,
				description: "",
				isPublic: true,
				taskStatusOrder: ["done", "to-do"],
				backlogStatusOrder: ["planned", "triage"],
				defaultAssigneeId: null,
				defaultAssigneeTeamId: null,
			}),
		},
		{
			name: "update board (depth out of range)",
			method: "PUT",
			path: (c) => `/api/board/${c.board}`,
			body: () => ({
				name: "x",
				icon: "Box",
				slug: "x",
				description: "",
				isPublic: false,
				subtaskDepthLimit: 9,
			}),
		},
		{
			name: "list columns",
			method: "GET",
			path: (c) => `/api/column/${c.board}`,
			capture: (j, c) => {
				const [first, second] = j as Array<{ id: string }>;
				c.first = first.id;
				c.second = second.id;
			},
		},
		{
			name: "create column",
			method: "POST",
			path: (c) => `/api/column/${c.board}`,
			body: () => ({ name: "QA Lane", color: "#ff0" }),
			capture: (j, c) => {
				c.column = (j as { id: string }).id;
			},
		},
		{
			name: "create duplicate column",
			method: "POST",
			path: (c) => `/api/column/${c.board}`,
			body: () => ({ name: "QA Lane" }),
		},
		{
			name: "create symbol-only column",
			method: "POST",
			path: (c) => `/api/column/${c.board}`,
			body: () => ({ name: "!!!" }),
		},
		{
			name: "update column",
			method: "PUT",
			path: (c) => `/api/column/${c.column}`,
			body: () => ({ name: "QA", isFinal: true }),
		},
		{
			name: "update column (clear color, nothing else)",
			method: "PUT",
			path: (c) => `/api/column/${c.column}`,
			body: () => ({ color: null }),
		},
		{
			name: "update column (empty body)",
			method: "PUT",
			path: (c) => `/api/column/${c.column}`,
			body: () => ({}),
		},
		{
			name: "update missing column",
			method: "PUT",
			path: () => "/api/column/nope",
			body: () => ({ name: "x" }),
		},
		{
			name: "reorder columns",
			method: "PUT",
			path: (c) => `/api/column/reorder/${c.board}`,
			body: (c) => ({
				columns: [
					{ id: c.first, position: 1 },
					{ id: c.second, position: 0 },
				],
			}),
		},
		{
			name: "list columns after the reorder",
			method: "GET",
			path: (c) => `/api/column/${c.board}`,
		},
		// Last of the reorders: legacy keeps what it changed before it refuses,
		// native does not (K6), so what follows must not list the positions.
		{
			name: "reorder columns (one is not of this board)",
			method: "PUT",
			path: (c) => `/api/column/reorder/${c.board}`,
			body: (c) => ({
				columns: [
					{ id: c.first, position: 9 },
					{ id: "nope", position: 0 },
				],
			}),
		},
		{
			name: "delete column",
			method: "DELETE",
			path: (c) => `/api/column/${c.column}`,
		},
		// ── labels (need a ticket on the run's own board) ──
		{
			name: "create ticket (legacy route, fixture)",
			method: "POST",
			path: (c) => `/api/task/${c.board}`,
			body: () => ({
				title: "label host",
				description: "",
				status: "to-do",
				priority: "low",
				userId: "",
			}),
			capture: (j, c) => {
				c.task = (j as { id: string }).id;
			},
		},
		{
			name: "delete column with a task",
			method: "DELETE",
			path: (c) => `/api/column/${c.first}`,
		},
		{
			name: "get board with a task",
			method: "GET",
			path: (c) => `/api/board/${c.board}`,
		},
		{
			name: "create org label",
			method: "POST",
			path: () => "/api/label",
			body: () => ({
				name: `L-${tag.slice(0, 1)}`,
				color: "#f00",
				organizationId: org,
			}),
			capture: (j, c) => {
				c.orgLabel = (j as { id: string }).id;
			},
		},
		{
			name: "create org label (idempotent)",
			method: "POST",
			path: () => "/api/label",
			body: () => ({
				name: `L-${tag.slice(0, 1)}`,
				color: "#0f0",
				organizationId: org,
			}),
		},
		{
			name: "create task label",
			method: "POST",
			path: () => "/api/label",
			body: (c) => ({
				name: "bug",
				color: "#c00",
				organizationId: org,
				taskId: c.task,
			}),
			capture: (j, c) => {
				c.taskLabel = (j as { id: string }).id;
			},
		},
		{
			name: "create task label (idempotent)",
			method: "POST",
			path: () => "/api/label",
			body: (c) => ({
				name: "bug",
				color: "#c01",
				organizationId: org,
				taskId: c.task,
			}),
		},
		{
			name: "create task label (wrong org)",
			method: "POST",
			path: () => "/api/label",
			body: (c) => ({
				name: "x",
				color: "#c00",
				organizationId: "nope",
				taskId: c.task,
			}),
		},
		{
			name: "labels by task",
			method: "GET",
			path: (c) => `/api/label/task/${c.task}`,
		},
		{
			name: "labels by org",
			method: "GET",
			path: () => `/api/label/organization/${org}`,
		},
		{
			name: "get label",
			method: "GET",
			path: (c) => `/api/label/${c.taskLabel}`,
		},
		{ name: "get missing label", method: "GET", path: () => "/api/label/nope" },
		{
			name: "update org label (cascades)",
			method: "PUT",
			path: (c) => `/api/label/${c.orgLabel}`,
			body: (_c) => ({ name: `L2-${tag.slice(0, 1)}`, color: "#00f" }),
		},
		{
			name: "assign label to missing task",
			method: "PUT",
			path: (c) => `/api/label/${c.orgLabel}/task`,
			body: () => ({ taskId: "nope" }),
		},
		{
			name: "assign label to task",
			method: "PUT",
			path: (c) => `/api/label/${c.orgLabel}/task`,
			body: (c) => ({ taskId: c.task }),
		},
		{
			name: "get assigned label",
			method: "GET",
			path: (c) => `/api/label/${c.orgLabel}`,
		},
		{
			name: "unassign label",
			method: "DELETE",
			path: (c) => `/api/label/${c.orgLabel}/task`,
		},
		{
			name: "unassign again (not assigned)",
			method: "DELETE",
			path: (c) => `/api/label/${c.orgLabel}/task`,
		},
		{
			name: "delete task label",
			method: "DELETE",
			path: (c) => `/api/label/${c.taskLabel}`,
		},
		{
			name: "delete org label",
			method: "DELETE",
			path: (c) => `/api/label/${c.orgLabel}`,
		},
		{
			name: "archive board",
			method: "PUT",
			path: (c) => `/api/board/${c.board}/archive`,
		},
		{
			name: "list boards without the archived one",
			method: "GET",
			path: () => `/api/board?organizationId=${org}`,
		},
		{
			name: "list boards, archived last",
			method: "GET",
			path: () => `/api/board?organizationId=${org}&includeArchived=true`,
		},
		{
			name: "unarchive board",
			method: "PUT",
			path: (c) => `/api/board/${c.board}/unarchive`,
		},
		{
			name: "delete board",
			method: "DELETE",
			path: (c) => `/api/board/${c.board}`,
		},
	];

	async function _run(base: string, tag: string) {
		const ctx: Record<string, string> = {};
		const out: Array<{ name: string; status: number; body: unknown }> = [];
		for (const s of steps(tag)) {
			const res = await fetch(base + s.path(ctx), {
				method: s.method,
				headers: s.anon ? { "content-type": "application/json" } : headers,
				body: s.body ? JSON.stringify(s.body(ctx)) : undefined,
			});
			const text = await res.text();
			let body: unknown = text;
			try {
				body = JSON.parse(text);
			} catch {}
			if (res.ok && s.capture) s.capture(body, ctx);
			out.push({ name: s.name, status: res.status, body });
		}
		return out;
	}

	// Interleave per step so both hosts observe the same database state: a
	// board created by one host's run must not leak into the other's list.
	async function interleaved() {
		const ctxN: Record<string, string> = {};
		const ctxL: Record<string, string> = {};
		const tagN = `n${Date.now() % 100000}`;
		const tagL = `l${Date.now() % 100000}`;
		const sN = steps(tagN);
		const sL = steps(tagL);
		const n: Array<{ name: string; status: number; body: unknown }> = [];
		const l: typeof n = [];
		const one = async (base: string, s: Step, ctx: Record<string, string>) => {
			const res = await fetch(base + s.path(ctx), {
				method: s.method,
				headers: s.anon ? { "content-type": "application/json" } : headers,
				body: s.body ? JSON.stringify(s.body(ctx)) : undefined,
			});
			const text = await res.text();
			let body: unknown = text;
			try {
				body = JSON.parse(text);
			} catch {}
			if (res.ok && s.capture) s.capture(body, ctx);
			return { name: s.name, status: res.status, body };
		};
		for (let i = 0; i < sN.length; i++) {
			// list steps: read both before either side mutates
			n.push(await one(nativeBase, sN[i], ctxN));
			l.push(await one(legacyBase, sL[i], ctxL));
		}
		return { n, l };
	}
	void _run;
	const { n, l } = await interleaved();
	const rows: ParityRow[] = [];
	for (let i = 0; i < n.length; i++) {
		const sameStatus = n[i].status === l[i].status;
		const a = JSON.stringify(normalize(n[i].body));
		const b = JSON.stringify(normalize(l[i].body));
		const okBody = n[i].status >= 400 || a === b;
		rows.push({
			name: n[i].name,
			native: n[i].status,
			legacy: l[i].status,
			ok: sameStatus && okBody,
			...(okBody
				? {}
				: { diff: { native: a.slice(0, 400), legacy: b.slice(0, 400) } }),
		});
	}
	return rows;
}

if (import.meta.main) {
	const [nativeBase, legacyBase, jar, org] = process.argv.slice(2);
	const cookie = (await Bun.file(jar).text())
		.split("\n")
		.map((l) => l.replace(/^#HttpOnly_/, ""))
		.filter((l) => l && !l.startsWith("#"))
		.map((l) => l.split("\t"))
		.filter((p) => p.length >= 7)
		.map((p) => `${p[5]}=${p[6]}`)
		.join("; ");
	const rows = await runParity(nativeBase, legacyBase, cookie, org);
	for (const r of rows) {
		console.log(
			`${r.ok ? "PASS" : "FAIL"}  ${r.name.padEnd(36)} native=${r.native} legacy=${r.legacy}`,
		);
		if (r.diff)
			console.log("   native:", r.diff.native, "\n   legacy:", r.diff.legacy);
	}
	const passed = rows.filter((r) => r.ok).length;
	console.log(`\n${passed}/${rows.length} parity`);
	process.exit(passed === rows.length ? 0 : 1);
}
