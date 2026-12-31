import { createHash, randomBytes } from "node:crypto";
import type { Effect } from "effect";
import type { SqlClient } from "effect/sql/SqlClient";
import type { Row, Sql, TransactionSql } from "postgres";
import { ORG_ID } from "./identity";

type AdmissionQuery = <Rows extends Row[] = Row[]>(
	parts: TemplateStringsArray,
	...params: (string | null)[]
) => PromiseLike<Rows>;

type RunSql = <A, E>(effect: Effect.Effect<A, E, SqlClient>) => Promise<A>;
export type AdmissionTransaction = <A>(
	work: (tx: AdmissionQuery, runSql: RunSql) => Promise<A>,
) => Promise<A>;
type ModelShare = { share: string; connection: string; alias: string };
type ModelPolicy = (
	runSql: RunSql,
	actor: Principal,
) => Promise<boolean | ModelShare>;
export type CountAdmission = {
	kind: "call.count";
	limit: number;
	windowSeconds: 60;
};
/** An issuer-token identity, verified and decided outside the admission lock.
 * `failure` carries a pre-admission refusal (verification, org selection or
 * the live decision); it is denied through the same anonymous path as a bad
 * static credential, keeping the refusal's own status and reason. */
export type VerifiedIdentity = {
	issuer: "stellarc-auth";
	org: string;
	subject: string;
	sid: string;
	permissions: string[];
	failure?: Denied;
};

export class Denied extends Error {
	constructor(
		readonly status: number,
		readonly reason: string,
	) {
		super(reason);
	}
}
/** A lost connection or a lock wait that ran out rolls everything back, also
 * what had been decided. One more try; not after a refusal. Only for work that
 * may run twice, because the first commit may have arrived. */
export const twice = <A>(work: () => Promise<A>): Promise<A> =>
	work().catch((error) => {
		if (error instanceof Denied && error.status < 500) throw error;
		return work();
	});
const hash = (raw: string) => createHash("sha256").update(raw).digest("hex");
export const gatewaySchema = `
CREATE TABLE IF NOT EXISTS gw_installation(id uuid PRIMARY KEY);
INSERT INTO gw_installation SELECT gen_random_uuid() WHERE NOT EXISTS(SELECT 1 FROM gw_installation);
CREATE TABLE IF NOT EXISTS gw_issuer_binding(seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,origin text NOT NULL,audience text NOT NULL,instance text NOT NULL,bound_at timestamptz NOT NULL DEFAULT clock_timestamp());
CREATE TABLE IF NOT EXISTS gw_principal(id text PRIMARY KEY,kind text NOT NULL CHECK(kind IN ('human','agent')),org text NOT NULL,subject text UNIQUE,enabled boolean NOT NULL DEFAULT true,permissions jsonb NOT NULL,origin text NOT NULL DEFAULT 'local' CHECK(origin IN ('local','stellarc-auth')));
ALTER TABLE gw_principal ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT 'local' CHECK(origin IN ('local','stellarc-auth'));
ALTER TABLE gw_principal DROP CONSTRAINT IF EXISTS gw_principal_issuer_human;
ALTER TABLE gw_principal ADD CONSTRAINT gw_principal_issuer_human CHECK (origin <> 'stellarc-auth' OR kind = 'human');
CREATE TABLE IF NOT EXISTS gw_credential(id uuid PRIMARY KEY,principal text NOT NULL REFERENCES gw_principal(id),digest text UNIQUE NOT NULL,expires_at timestamptz NOT NULL,revoked boolean NOT NULL DEFAULT false);
CREATE TABLE IF NOT EXISTS gw_delegation(id uuid PRIMARY KEY,parent uuid REFERENCES gw_delegation(id),org text NOT NULL,actor text NOT NULL REFERENCES gw_principal(id),subject text NOT NULL REFERENCES gw_principal(id),audience text NOT NULL,resource text NOT NULL,actions jsonb NOT NULL,expires_at timestamptz NOT NULL,remaining integer NOT NULL CHECK(remaining>=0),revoked boolean NOT NULL DEFAULT false,depth integer NOT NULL CHECK(depth BETWEEN 1 AND 4));
CREATE TABLE IF NOT EXISTS gw_run(id uuid PRIMARY KEY,org text NOT NULL,actor text NOT NULL REFERENCES gw_principal(id),subject text NOT NULL,delegation uuid REFERENCES gw_delegation(id),request text NOT NULL,trace text NOT NULL,action text NOT NULL,outcome text NOT NULL DEFAULT 'running' CHECK(outcome IN ('running','completed','cancelled','failed','interrupted')),terminal_choice text CHECK(terminal_choice IN ('completed','cancelled','failed','interrupted')),recover_after timestamptz NOT NULL DEFAULT (clock_timestamp()+interval '2 minutes'),started_at timestamptz NOT NULL DEFAULT clock_timestamp(),ended_at timestamptz);
ALTER TABLE gw_run ADD COLUMN IF NOT EXISTS terminal_choice text CHECK(terminal_choice IN ('completed','cancelled','failed','interrupted'));
ALTER TABLE gw_run ADD COLUMN IF NOT EXISTS recover_after timestamptz NOT NULL DEFAULT (clock_timestamp()+interval '2 minutes');
ALTER TABLE gw_run DROP CONSTRAINT IF EXISTS gw_run_outcome_check;
ALTER TABLE gw_run ADD CONSTRAINT gw_run_outcome_check CHECK(outcome IN ('running','completed','cancelled','failed','interrupted'));
CREATE INDEX IF NOT EXISTS gw_run_recovery ON gw_run(recover_after) WHERE outcome='running';
CREATE TABLE IF NOT EXISTS gw_audit_state(org text PRIMARY KEY,seq bigint NOT NULL DEFAULT 0,delivered bigint NOT NULL DEFAULT 0,gap boolean NOT NULL DEFAULT false);
CREATE TABLE IF NOT EXISTS gw_audit(org text NOT NULL,seq bigint NOT NULL,id text UNIQUE NOT NULL,at timestamptz NOT NULL DEFAULT clock_timestamp(),kind text NOT NULL,actor text NOT NULL,subject text NOT NULL,request text NOT NULL,trace text NOT NULL,payload jsonb NOT NULL,PRIMARY KEY(org,seq));
`;
/** `origin` is a durable marker: only the issuer upsert below ever writes
 * `stellarc-auth`, so an id or subject alone is never taken for an issuer
 * principal. The database holds it to humans as well
 * (`gw_principal_issuer_human`). */
export type Principal = {
	id: string;
	kind: "human" | "agent";
	org: string;
	permissions: string[];
	origin: "local" | "stellarc-auth";
};
type Delegation = {
	id: string;
	parent: string | null;
	org: string;
	actor: string;
	subject: string;
	audience: string;
	resource: string;
	actions: string[];
	expires_at: Date;
	remaining: number;
	revoked: boolean;
	depth: number;
	fresh: boolean;
};
const lock = (tx: AdmissionQuery) =>
	tx`SELECT pg_advisory_xact_lock(719324821)`;

export function gatewayStore(
	sql: Sql,
	admission?: AdmissionTransaction,
	operationScopes?: ReadonlyMap<string, ReadonlySet<string>>,
) {
	// The app host supplies exact operation grants keyed by org. Core stores and
	// compares them but deliberately knows nothing about the tool registry.
	// Only `mcp:` operation grants may enter this set: a built-in action
	// (`manage`, `llm:stream`, `mcp:status`) would otherwise become mintable
	// onto agents or be denied to every org that does not list it.
	const operationScopeGrants = new Map<string, ReadonlySet<string>>();
	if (operationScopes !== undefined) {
		const entries = [...operationScopes.entries()];
		if (entries.length > 64) throw new Error("invalid_config");
		for (const [org, scopes] of entries) {
			if (
				!ORG_ID.test(org) ||
				scopes.size > 128 ||
				[...scopes].some(
					(scope) =>
						typeof scope !== "string" ||
						!scope.startsWith("mcp:") ||
						scope === "mcp:status" ||
						scope.length > 512 ||
						scope.includes("*") ||
						[...scope].some(
							(character) =>
								character.trim() !== character ||
								character.charCodeAt(0) < 32 ||
								character.charCodeAt(0) === 127,
						),
				)
			)
				throw new Error("invalid_config");
			operationScopeGrants.set(org, new Set(scopes));
		}
	}
	const allOperationScopes = new Set(
		[...operationScopeGrants.values()].flatMap((scopes) => [...scopes]),
	);
	// ponytail: one short global authorization lock; shard by org after measured contention.
	// Every grant/policy/credential mutation and admission uses this lock. Never hold it over I/O.
	// It also hides that approvals lock gw_audit_state before gw_run and finish() the reverse: agree first.
	async function audit(
		tx: AdmissionQuery,
		org: string,
		kind: string,
		actor: string,
		subject: string,
		request: string,
		trace: string,
		extra: Record<string, string> = {},
		emergency = false,
	) {
		await tx`INSERT INTO gw_audit_state(org) VALUES (${org}) ON CONFLICT DO NOTHING`;
		const [s] =
			await tx`SELECT seq::text,delivered::text FROM gw_audit_state WHERE org=${org} FOR UPDATE`;
		if (BigInt(s.seq) - BigInt(s.delivered) >= BigInt(emergency ? 1100 : 1000))
			throw new Denied(503, "audit_capacity");
		const [{ seq }] =
			await tx`UPDATE gw_audit_state SET seq=seq+1 WHERE org=${org} RETURNING seq::text`;
		const [{ id: installation }] = await tx`SELECT id FROM gw_installation`;
		const id = `${installation}:${org}:${seq}`;
		await tx`INSERT INTO gw_audit(org,seq,id,kind,actor,subject,request,trace,payload) VALUES (${org},${seq},${id},${kind},${actor},${subject},${request},${trace},${JSON.stringify(extra)}::text::jsonb)`;
	}
	// One durable denial per credentialed actor+reason per window: repeated
	// cheap denials must not fill the shared org audit backlog and starve
	// admissions. Anonymous (invalid credential) denials are not coalesced.
	async function deny(
		tx: AdmissionQuery,
		org: string,
		actor: string,
		subject: string,
		request: string,
		trace: string,
		extra: Record<string, string> & { reason: string },
	) {
		const [seen] =
			await tx`SELECT 1 FROM gw_audit WHERE org=${org} AND kind='call.deny' AND actor=${actor} AND payload->>'reason'=${extra.reason} AND at >= clock_timestamp() - interval '60 seconds' LIMIT 1`;
		if (!seen)
			await audit(
				tx,
				org,
				"call.deny",
				actor,
				subject,
				request,
				trace,
				extra,
				true,
			);
	}
	async function withAuditGap<A>(run: () => Promise<A>): Promise<A> {
		try {
			return await run();
		} catch (error) {
			if (error instanceof Denied && error.reason === "audit_capacity") {
				// Separate bounded state update persists the gap after the failed mutation rolled back.
				await sql`INSERT INTO gw_audit_state(org,gap) VALUES ('system',true) ON CONFLICT(org) DO UPDATE SET gap=true`;
			}
			throw error;
		}
	}
	function transaction<A>(fn: (tx: TransactionSql) => Promise<A>): Promise<A> {
		return withAuditGap(
			async () =>
				(await sql.begin(async (tx) => {
					await lock(tx);
					return fn(tx);
				})) as A,
		);
	}
	function admissionTransaction<A>(
		work: (tx: AdmissionQuery, runSql: RunSql) => Promise<A>,
	) {
		if (!admission) throw new Denied(503, "unavailable");
		return withAuditGap(() =>
			admission(async (tx, runSql) => {
				await lock(tx);
				return work(tx, runSql);
			}),
		);
	}
	async function principal(tx: AdmissionQuery, id: string) {
		const [p] =
			await tx`SELECT id,kind,org,permissions,origin FROM gw_principal WHERE id=${id} AND enabled=true`;
		if (!p) throw new Denied(403, "principal_inactive");
		return p as Principal;
	}
	async function bootstrap(id: string, subject: string, org: string) {
		if (!ORG_ID.test(org)) throw new Error("Invalid org");
		await transaction(async (tx) => {
			const existing =
				await tx`SELECT id FROM gw_principal WHERE subject=${subject}`;
			if (existing.length) return;
			await audit(
				tx,
				org,
				"principal.bootstrap",
				id,
				id,
				crypto.randomUUID(),
				"",
			);
			await tx`INSERT INTO gw_principal(id,kind,org,subject,permissions) VALUES (${id},'human',${org},${subject},${tx.json(["manage", "llm:stream", "mcp:status"])})`;
		});
	}
	async function human(subject: string) {
		const [p] =
			await sql`SELECT id,org FROM gw_principal WHERE subject=${subject} AND kind='human' AND enabled=true`;
		return p
			? {
					id: p.id as string,
					name: "Stellarc operator",
					email: `${p.id}@identity.invalid`,
				}
			: null;
	}
	/** Who a static credential belongs to, before anything is asked of it.
	 * Records nothing: a refusal is `authorize`'s to give and to record. */
	const holder = (raw: string) => transaction((tx) => credential(tx, raw));
	async function fromHuman(id: string) {
		return transaction(async (tx) => {
			const p = await principal(tx, id);
			if (p.kind !== "human") throw new Denied(403, "human_required");
			return p;
		});
	}
	async function manage(tx: TransactionSql, id: string) {
		const p = await principal(tx, id);
		if (p.kind !== "human" || !p.permissions.includes("manage"))
			throw new Denied(403, "manage_required");
		return p;
	}
	async function createAgent(operator: string, actions: string[]) {
		// Shape only. Whether an action exists is decided after the caller's
		// own authority, so a caller without `manage` learns nothing about
		// which grants exist, in any org.
		if (
			!Array.isArray(actions) ||
			!actions.length ||
			actions.some((a) => typeof a !== "string")
		)
			throw new Denied(400, "invalid_actions");
		return transaction(async (tx) => {
			const p = await manage(tx, operator);
			if (
				actions.some(
					(a) =>
						!allOperationScopes.has(a) &&
						!["llm:stream", "mcp:status", "approvals:accept"].includes(a),
				)
			)
				throw new Denied(400, "invalid_actions");
			const orgScopes = operationScopeGrants.get(p.org);
			if (
				actions.some(
					(action) => allOperationScopes.has(action) && !orgScopes?.has(action),
				)
			)
				throw new Denied(403, "scope_denied");
			const id = crypto.randomUUID();
			await audit(tx, p.org, "agent.create", operator, id, id, "");
			await tx`INSERT INTO gw_principal(id,kind,org,permissions) VALUES (${id},'agent',${p.org},${tx.json([...new Set(actions)])})`;
			return id;
		});
	}
	async function issue(operator: string, target: string, ttl = 3600) {
		if (!Number.isInteger(ttl) || ttl < 1 || ttl > 86400)
			throw new Denied(400, "invalid_ttl");
		return transaction(async (tx) => {
			const p = await manage(tx, operator);
			const a = await principal(tx, target);
			if (p.org !== a.org || a.kind !== "agent")
				throw new Denied(403, "agent_required");
			const id = crypto.randomUUID();
			const raw = randomBytes(32).toString("base64url");
			await audit(tx, p.org, "credential.issue", p.id, a.id, id, "");
			await tx`INSERT INTO gw_credential(id,principal,digest,expires_at) VALUES (${id},${a.id},${hash(raw)},clock_timestamp()+${ttl}*interval '1 second')`;
			return { id, raw };
		});
	}
	async function revoke(operator: string, id: string, delegation = false) {
		return transaction(async (tx) => {
			const p = await manage(tx, operator);
			const rows = delegation
				? await tx`SELECT org FROM gw_delegation WHERE id=${id}`
				: await tx`SELECT p.org FROM gw_credential c JOIN gw_principal p ON p.id=c.principal WHERE c.id=${id}`;
			if (rows[0]?.org !== p.org) throw new Denied(404, "not_found");
			await audit(
				tx,
				p.org,
				delegation ? "delegation.revoke" : "credential.revoke",
				p.id,
				p.id,
				id,
				"",
				{},
				true,
			);
			if (delegation)
				await tx`UPDATE gw_delegation SET revoked=true WHERE id=${id}`;
			else await tx`UPDATE gw_credential SET revoked=true WHERE id=${id}`;
		});
	}
	async function credential(
		tx: AdmissionQuery,
		raw: string | VerifiedIdentity,
	) {
		if (typeof raw !== "string") {
			if (raw.failure) throw raw.failure;
			// The decision's permissions arrive prefix-stripped. `manage` and
			// `approvals:accept` are dropped here as well, so an issuer token can
			// never carry either: they exist only as direct local grants.
			const permissions = [
				...new Set(
					raw.permissions.filter(
						(p) => p !== "manage" && p !== "approvals:accept",
					),
				),
			].sort();
			const id = `sa_${hash(`${raw.org}\0${raw.subject}`).slice(0, 24)}`;
			const subject = `stellarc-auth:${raw.org}:${raw.subject}`;
			// The row must be this human: same id, subject and org, and
			// created by this path. A row that only shares the id (or one an
			// earlier version wrote without the marker) is a conflict; it is
			// left alone and refused.
			const [existing] =
				await tx`SELECT permissions FROM gw_principal WHERE id=${id} AND subject=${subject} AND org=${raw.org} AND kind='human' AND origin='stellarc-auth'`;
			if (!existing) {
				const [conflict] = await tx`SELECT 1 FROM gw_principal WHERE id=${id}`;
				if (conflict) throw new Denied(403, "issuer_principal_conflict");
				await audit(
					tx,
					raw.org,
					"principal.create",
					id,
					id,
					crypto.randomUUID(),
					"",
					{ permissions: permissions.join(" ") },
				);
				await tx`INSERT INTO gw_principal(id,kind,org,subject,permissions,origin) VALUES (${id},'human',${raw.org},${subject},${JSON.stringify(permissions)}::text::jsonb,'stellarc-auth')`;
			} else {
				const current = [...(existing.permissions as string[])].sort();
				const changed = JSON.stringify(current) !== JSON.stringify(permissions);
				await tx`UPDATE gw_principal SET permissions=${JSON.stringify(permissions)}::text::jsonb WHERE id=${id}`;
				if (changed)
					await audit(
						tx,
						raw.org,
						"principal.sync",
						id,
						id,
						crypto.randomUUID(),
						"",
						{
							permissions: permissions.join(" "),
						},
					);
			}
			return principal(tx, id);
		}
		if (!/^[A-Za-z0-9_-]{43}$/.test(raw))
			throw new Denied(401, "invalid_credential");
		const [c] =
			await tx`SELECT principal FROM gw_credential WHERE digest=${hash(raw)} AND NOT revoked AND expires_at>clock_timestamp()`;
		if (!c) throw new Denied(401, "invalid_credential");
		return principal(tx, c.principal);
	}
	async function chain(tx: AdmissionQuery, id: string) {
		const result: Delegation[] = [];
		let next: string | null = id;
		while (next) {
			if (result.length >= 4 || result.some((d) => d.id === next))
				throw new Denied(403, "delegation_chain");
			const [d]: Delegation[] = await tx<
				Delegation[]
			>`SELECT *,expires_at>clock_timestamp() AS fresh FROM gw_delegation WHERE id=${next}`;
			if (!d || d.revoked || !d.fresh)
				throw new Denied(403, "delegation_inactive");
			result.push(d);
			next = d.parent;
		}
		return result;
	}
	async function delegate(
		operator: string,
		target: string,
		options: {
			actions: string[];
			resource: string;
			ttl: number;
			calls: number;
			parent?: string;
		},
		raw?: string,
	) {
		if (
			!options.actions.length ||
			options.actions.some((a) => !["llm:stream", "mcp:status"].includes(a)) ||
			options.resource !== "gateway" ||
			!Number.isInteger(options.ttl) ||
			options.ttl < 1 ||
			options.ttl > 3600 ||
			!Number.isInteger(options.calls) ||
			options.calls < 1 ||
			options.calls > 1000
		)
			throw new Denied(400, "invalid_delegation");
		return transaction(async (tx) => {
			const p = raw ? await credential(tx, raw) : await manage(tx, operator);
			const a = await principal(tx, target);
			if (p.org !== a.org || a.kind !== "agent")
				throw new Denied(403, "cross_org");
			let subject = p.id;
			let depth = 1;
			if (options.parent) {
				const ancestors = await chain(tx, options.parent);
				const parent = ancestors[0];
				if (
					parent.actor !== p.id ||
					parent.org !== p.org ||
					parent.audience !== "stellarc-gateway" ||
					parent.resource !== options.resource ||
					parent.depth >= 4 ||
					parent.remaining < options.calls ||
					new Date(parent.expires_at).getTime() <
						Date.now() + options.ttl * 1000 ||
					options.actions.some((x) => !parent.actions.includes(x))
				)
					throw new Denied(403, "delegation_widening");
				subject = parent.subject;
				depth = parent.depth + 1;
			} else if (p.kind !== "human")
				throw new Denied(403, "explicit_parent_required");
			const owner = await principal(tx, subject);
			if (
				options.actions.some(
					(x) =>
						!p.permissions.includes(x) ||
						!a.permissions.includes(x) ||
						!owner.permissions.includes(x),
				)
			)
				throw new Denied(403, "scope_widening");
			const id = crypto.randomUUID();
			await audit(tx, p.org, "delegation.issue", p.id, subject, id, "", {
				delegate: a.id,
				parent: options.parent ?? "",
			});
			await tx`INSERT INTO gw_delegation(id,parent,org,actor,subject,audience,resource,actions,expires_at,remaining,depth) VALUES (${id},${options.parent ?? null},${p.org},${a.id},${subject},'stellarc-gateway',${options.resource},${tx.json(options.actions)},clock_timestamp()+${options.ttl}*interval '1 second',${options.calls},${depth})`;
			return id;
		});
	}
	// Caller must use this store's advisory-locked transaction. No nested begin,
	// readmission or budget decrement occurs in this shared authority evaluation.
	async function authorityInTransaction(
		tx: AdmissionQuery,
		raw: string | VerifiedIdentity,
		org: string | undefined,
		action: string,
		request: string,
		trace: string,
		delegation: string | undefined,
		admit: boolean,
	): Promise<
		| { error: Denied }
		| { principal: Principal; subject: string; ancestors: Delegation[] }
	> {
		let p: Principal;
		try {
			p = await credential(tx, raw);
		} catch (error) {
			await audit(
				tx,
				"system",
				"call.deny",
				"anonymous",
				"anonymous",
				request,
				trace,
				// An issuer refusal names its reason; a static credential is
				// recorded exactly as before.
				typeof raw !== "string" && error instanceof Denied
					? { reason: error.reason }
					: {},
				true,
			);
			return { error: error as Denied };
		}
		const targetOrg = org ?? p.org;
		let subject = p.id;
		let ancestors: Awaited<ReturnType<typeof chain>> = [];
		try {
			if (p.org !== targetOrg || !p.permissions.includes(action))
				throw new Denied(403, "scope_denied");
			if (delegation) {
				ancestors = await chain(tx, delegation);
				const leaf = ancestors[0];
				subject = leaf.subject;
				if (leaf.actor !== p.id) throw new Denied(403, "actor_mismatch");
				const owner = await principal(tx, subject);
				if (owner.org !== targetOrg || !owner.permissions.includes(action))
					throw new Denied(403, "subject_denied");
				for (let i = 0; i < ancestors.length; i++) {
					const d = ancestors[i];
					const actor = await principal(tx, d.actor);
					if (
						d.org !== targetOrg ||
						d.subject !== subject ||
						d.audience !== "stellarc-gateway" ||
						d.resource !== "gateway" ||
						!d.actions.includes(action) ||
						actor.org !== targetOrg ||
						!actor.permissions.includes(action) ||
						(admit && d.remaining < 1)
					)
						throw new Denied(403, "delegation_denied");
				}
			}
		} catch (error) {
			await deny(tx, p.org, p.id, subject, request, trace, {
				action,
				reason: error instanceof Denied ? error.reason : "authority_error",
			});
			return { error: error as Denied };
		}
		return { principal: p, subject, ancestors };
	}
	// Caller must use this store's advisory-locked transaction. No nested begin,
	// readmission or budget decrement occurs in this shared authority evaluation.
	// `raw` is the credential as it stands now, never as it stood at an
	// earlier admission: a static credential is read again here, and for an
	// issuer identity the caller re-asks the live decision BEFORE taking this
	// lock (no network I/O under it) and passes that answer in. A refused or
	// unavailable answer fails here exactly as a revoked credential does.
	async function recheckRun(
		tx: TransactionSql,
		raw: string | VerifiedIdentity,
		expected: {
			runId: string;
			org: string;
			actor: string;
			subject: string;
			delegation?: string;
			action: string;
			request: string;
		},
	) {
		// This is an existing-admission check, not permission to start new work.
		// Fail closed on a transaction that skipped store.transaction's lock
		// (bigint advisory key: classid 0, objid = the key, objsubid 1).
		const [held] =
			await tx`SELECT 1 FROM pg_locks WHERE locktype='advisory' AND pid=pg_backend_pid() AND classid=0 AND objid=719324821 AND objsubid=1 AND granted`;
		if (!held) throw new Denied(500, "caller_lock_required");
		const authority = await authorityInTransaction(
			tx,
			raw,
			expected.org,
			expected.action,
			expected.request,
			"",
			expected.delegation,
			false,
		);
		if ("error" in authority) throw authority.error;
		const [run] =
			await tx`SELECT *,recover_after>clock_timestamp() AS fresh FROM gw_run WHERE id=${expected.runId} FOR UPDATE`;
		if (!run) throw new Denied(404, "run_not_found");
		if (
			run.org !== expected.org ||
			run.actor !== expected.actor ||
			run.subject !== expected.subject ||
			run.delegation !== (expected.delegation ?? null) ||
			run.action !== expected.action ||
			run.request !== expected.request ||
			authority.principal.id !== expected.actor ||
			authority.subject !== expected.subject
		)
			throw new Denied(403, "run_context");
		if (
			run.outcome !== "running" ||
			run.terminal_choice !== null ||
			run.fresh !== true
		)
			throw new Denied(409, "run_not_dispatchable");
		return {
			principal: authority.principal,
			subject: authority.subject,
			runId: expected.runId,
		};
	}
	async function authorize(
		raw: string | VerifiedIdentity,
		org: string | undefined,
		action: string,
		request: string,
		trace: string,
		delegation?: string,
		admit = true,
		modelPolicy?: ModelPolicy,
		countAdmission?: CountAdmission,
	) {
		const run = <A>(
			work: (tx: AdmissionQuery, runSql?: RunSql) => Promise<A>,
		) =>
			admission ? admissionTransaction(work) : transaction((tx) => work(tx));
		return run(async (tx, runSql) => {
			const authority = await authorityInTransaction(
				tx,
				raw,
				org,
				action,
				request,
				trace,
				delegation,
				admit,
			);
			if ("error" in authority) return authority;
			const { principal: p, subject, ancestors } = authority;
			const targetOrg = org ?? p.org;
			const runId = admit ? crypto.randomUUID() : undefined;
			if (runId) {
				const [backlog] =
					await tx`SELECT count(*)::int AS running,coalesce(bool_or(org=${targetOrg} AND (terminal_choice IS NOT NULL OR recover_after<=clock_timestamp())),false) AS pending FROM gw_run WHERE outcome='running'`;
				if (backlog.pending) throw new Denied(503, "terminal_backlog");
				// ponytail: global 64-run ceiling; per-org quotas after measured contention.
				if (backlog.running >= 64) throw new Denied(503, "run_capacity");
			}
			let modelShare: ModelShare | undefined;
			if (modelPolicy) {
				if (!runSql || action !== "llm:stream")
					throw new Denied(503, "unavailable");
				const decision = await modelPolicy(runSql, p);
				if (decision === false) {
					await deny(tx, targetOrg, p.id, subject, request, trace, {
						action,
						reason: "model_share_denied",
					});
					return { error: new Denied(403, "model_share_denied") };
				}
				if (decision !== true) modelShare = decision;
			}
			if (countAdmission) {
				if (
					admit ||
					!Number.isSafeInteger(countAdmission.limit) ||
					countAdmission.limit < 1
				)
					throw new Denied(500, "invalid_count_admission");
				const [meter] =
					await tx`SELECT count(*)::int AS n FROM gw_audit WHERE org=${targetOrg} AND kind=${countAdmission.kind} AND actor=${p.id} AND at >= (SELECT clock_timestamp() - (${String(countAdmission.windowSeconds)}::integer * interval '1 second'))`;
				if (meter.n >= countAdmission.limit) {
					await deny(tx, targetOrg, p.id, subject, request, trace, {
						action,
						delegation: delegation ?? "",
						reason: "count_rate_limited",
					});
					return { error: new Denied(429, "count_rate_limited") };
				}
				await audit(
					tx,
					targetOrg,
					countAdmission.kind,
					p.id,
					subject,
					request,
					trace,
					{ action, delegation: delegation ?? "", ...modelShare },
				);
			}
			if (runId) {
				await audit(
					tx,
					targetOrg,
					"call.admit",
					p.id,
					subject,
					request,
					trace,
					{ action, delegation: delegation ?? "", run: runId, ...modelShare },
				);
				await tx`INSERT INTO gw_run(id,org,actor,subject,delegation,request,trace,action) VALUES (${runId},${targetOrg},${p.id},${subject},${delegation ?? null},${request},${trace},${action})`;
				for (const d of ancestors)
					await tx`UPDATE gw_delegation SET remaining=remaining-1 WHERE id=${d.id}`;
			}
			return { principal: p, subject, delegation, runId, modelShare };
		}).then((r) => {
			if ("error" in r) throw r.error;
			return r;
		});
	}
	// Caller must use this store's advisory-locked transaction. Records the
	// outcome a run will take and closes it, in that one transaction: a decided
	// run that is still open is visible to admission only when closing it really
	// failed. That failure is returned, not thrown, so the caller's transaction
	// commits the decision alone and `recover` closes the run with it.
	async function closeRun(
		tx: TransactionSql,
		id: string,
		outcome: "completed" | "cancelled" | "failed" | "interrupted",
	): Promise<{ failure?: unknown }> {
		await requireLock(tx);
		const [run] = await tx`SELECT * FROM gw_run WHERE id=${id} FOR UPDATE`;
		if (!run) throw new Denied(404, "run_not_found");
		if (
			(run.terminal_choice && run.terminal_choice !== outcome) ||
			(run.outcome !== "running" && run.outcome !== outcome)
		)
			throw new Denied(409, "run_already_finished");
		if (run.outcome !== "running") return {};
		await tx`UPDATE gw_run SET terminal_choice=${outcome} WHERE id=${id} AND terminal_choice IS NULL`;
		try {
			await tx.savepoint(async (closing) => {
				await audit(
					closing,
					run.org,
					`call.${outcome}`,
					run.actor,
					run.subject,
					run.request,
					run.trace,
					{
						run: id,
						action: run.action,
						delegation: run.delegation ?? "",
						usage: "unavailable",
						...(outcome === "interrupted" ? { externalEffect: "unknown" } : {}),
					},
					true,
				);
				await closing`UPDATE gw_run SET outcome=${outcome},ended_at=clock_timestamp() WHERE id=${id}`;
			});
			return {};
		} catch (failure) {
			// Throws if the transaction did not survive: PostgreSQL would answer
			// its commit with a silent rollback.
			await tx`SELECT 1`;
			return { failure };
		}
	}
	const requireLock = async (tx: AdmissionQuery) => {
		// bigint advisory key: classid 0, objid = the key, objsubid 1.
		const [held] =
			await tx`SELECT 1 FROM pg_locks WHERE locktype='advisory' AND pid=pg_backend_pid() AND classid=0 AND objid=719324821 AND objsubid=1 AND granted`;
		if (!held) throw new Denied(500, "caller_lock_required");
	};
	// Authority check with no run behind it: used where the enqueue run is
	// already finished (an approved write waiting to be claimed). Same shared
	// evaluator as `recheckRun`; no admission, no delegation spend.
	async function recheckAuthority(
		tx: AdmissionQuery,
		raw: string | VerifiedIdentity,
		expected: {
			org: string;
			actor: string;
			subject: string;
			delegation?: string;
			action: string;
			request: string;
		},
	) {
		await requireLock(tx);
		const authority = await authorityInTransaction(
			tx,
			raw,
			expected.org,
			expected.action,
			expected.request,
			"",
			expected.delegation,
			false,
		);
		if ("error" in authority) throw authority.error;
		if (
			authority.principal.id !== expected.actor ||
			authority.subject !== expected.subject
		)
			throw new Denied(403, "run_context");
		return { principal: authority.principal, subject: authority.subject };
	}
	// Creates a run inside the caller's locked transaction (the dispatch run
	// of a winning approval claim). Same backlog/capacity guard and admission
	// audit as `authorize`, but no nested transaction and no delegation spend.
	async function startRunInTransaction(
		tx: AdmissionQuery,
		run: {
			org: string;
			actor: string;
			subject: string;
			action: string;
			request: string;
			trace: string;
			recoverAfterSeconds: number;
		},
	) {
		await requireLock(tx);
		if (
			!Number.isInteger(run.recoverAfterSeconds) ||
			run.recoverAfterSeconds < 1 ||
			run.recoverAfterSeconds > 86_400
		)
			throw new Denied(500, "invalid_run");
		const runId = crypto.randomUUID();
		const [backlog] =
			await tx`SELECT count(*)::int AS running,coalesce(bool_or(org=${run.org} AND (terminal_choice IS NOT NULL OR recover_after<=clock_timestamp())),false) AS pending FROM gw_run WHERE outcome='running'`;
		if (backlog.pending) throw new Denied(503, "terminal_backlog");
		if (backlog.running >= 64) throw new Denied(503, "run_capacity");
		await audit(
			tx,
			run.org,
			"call.admit",
			run.actor,
			run.subject,
			run.request,
			run.trace,
			{
				action: run.action,
				delegation: "",
				run: runId,
			},
		);
		await tx`INSERT INTO gw_run(id,org,actor,subject,delegation,request,trace,action,recover_after) VALUES (${runId},${run.org},${run.actor},${run.subject},${null},${run.request},${run.trace},${run.action},clock_timestamp()+(${String(run.recoverAfterSeconds)}::integer*interval '1 second'))`;
		return runId;
	}
	async function finish(
		id: string,
		outcome: "completed" | "cancelled" | "failed" | "interrupted",
	) {
		// No success is published until the closing has committed.
		return withAuditGap(async () => {
			const closed = await twice(() =>
				transaction((tx) => closeRun(tx, id, outcome)),
			);
			if ("failure" in closed) throw closed.failure;
		});
	}
	async function recover() {
		// ponytail: fixed two-minute orphan grace covers the 30s request ceiling;
		// no effect replay. Use fenced leases before adding long-running tools.
		const pending =
			await sql`SELECT id,terminal_choice FROM gw_run WHERE outcome='running' AND (terminal_choice IS NOT NULL OR recover_after<=clock_timestamp()) ORDER BY recover_after,id LIMIT 16`;
		let failure: unknown;
		for (const run of pending) {
			try {
				await finish(run.id, run.terminal_choice ?? "interrupted");
			} catch (error) {
				if (!(error instanceof Denied && error.status === 409)) {
					failure = error;
					// Move failed rows behind untouched work; preserve terminal choice.
					await transaction(async (tx) => {
						await tx`UPDATE gw_run SET recover_after=clock_timestamp() WHERE id=${run.id} AND outcome='running'`;
					});
				}
			}
		}
		if (failure) throw failure;
	}
	async function securityEvent(
		kind: string,
		actor = "anonymous",
		request = crypto.randomUUID(),
		trace = "",
	) {
		return transaction(async (tx) => {
			const [p] =
				actor === "anonymous"
					? []
					: await tx`SELECT id,org FROM gw_principal WHERE id=${actor} AND enabled=true`;
			await audit(
				tx,
				p?.org ?? "system",
				kind,
				p?.id ?? "anonymous",
				p?.id ?? "anonymous",
				request,
				trace,
				{},
				true,
			);
		});
	}
	return {
		bootstrap,
		human,
		fromHuman,
		holder,
		createAgent,
		issue,
		revoke,
		delegate,
		authorize,
		recheckRun,
		recheckAuthority,
		startRunInTransaction,
		closeRun,
		finish,
		recover,
		securityEvent,
		transaction,
		admissionTransaction,
		audit,
		sql,
	};
}
