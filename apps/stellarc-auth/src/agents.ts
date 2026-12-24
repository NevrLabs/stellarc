import type { Sql, TransactionSql } from "postgres";
import {
	type Area,
	audience,
	audit,
	existingOrg,
	id,
	json,
	MAX_LIST,
	Refused,
	ROLE,
	requirePlatformOwner,
	unready,
} from "./area";
import { granted } from "./orgs";

/** An agent's name within its org. Never email-shaped, so it can never be a
 * sign-in; never the agent's id, which is `agent_<32 hex>`. */
const AGENT_NAME = /^[a-z][a-z0-9-]{0,62}$/;

const agentFinalBody = `
BEGIN
	IF OLD.status = 'disabled' THEN
		RAISE EXCEPTION 'agent % is disabled for good', OLD.id USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END `;

/** A refusal about an agent names it and its org. */
const about = ({ org, agent }: Record<string, string>) => ({
	org,
	...(agent ? { subject: `agent:${agent}` } : {}),
});

/** Agent identities and the role names they hold in their org. */
export const area: Area = {
	schema: `
CREATE TABLE IF NOT EXISTS auth_agent(id text PRIMARY KEY CHECK (id ~ '^agent_[0-9a-f]{32}$'), org_id text NOT NULL, name text NOT NULL, status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')), created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(), disabled_by text, disabled_at timestamptz, CHECK ((status = 'disabled') = (disabled_by IS NOT NULL AND disabled_at IS NOT NULL)), UNIQUE (org_id, name));
CREATE TABLE IF NOT EXISTS auth_agent_role(agent_id text NOT NULL REFERENCES auth_agent(id), role text NOT NULL CHECK (role ~ '^[a-z][a-z0-9_-]{0,63}$' AND role <> 'owner'), PRIMARY KEY (agent_id, role));
ALTER TABLE auth_agent DROP CONSTRAINT IF EXISTS auth_agent_disabled_paired,
	ADD CONSTRAINT auth_agent_disabled_paired CHECK ((status = 'disabled') = (disabled_by IS NOT NULL) AND (status = 'disabled') = (disabled_at IS NOT NULL));
CREATE OR REPLACE FUNCTION auth_agent_final() RETURNS trigger LANGUAGE plpgsql AS $$${agentFinalBody}$$;
CREATE OR REPLACE TRIGGER auth_agent_final BEFORE UPDATE ON auth_agent FOR EACH ROW EXECUTE FUNCTION auth_agent_final();
ALTER TABLE auth_agent ENABLE ALWAYS TRIGGER auth_agent_final;
`,
	grants: {
		// Never deleted, renamed or moved: only disabled.
		auth_agent: "SELECT, INSERT, UPDATE (status, disabled_by, disabled_at)",
		// Replaced whole, never rewritten in place.
		auth_agent_role: "SELECT, INSERT, DELETE",
	},
	// Disable is final and its metadata paired at the database, and the
	// runtime role holds exactly the agent privileges the issuer uses.
	// A database the agent migration has not reached is not ready either.
	// pg_trigger.tgtype 19 = row (1) + before (2) + update (16), no WHEN or column filter.
	async assertReady(sql) {
		const [agents] = await sql`
			SELECT CASE WHEN to_regclass('auth_agent') IS NULL OR to_regclass('auth_agent_role') IS NULL THEN false ELSE
				has_table_privilege('auth_agent', 'SELECT')
				AND has_table_privilege('auth_agent', 'INSERT')
				AND has_column_privilege('auth_agent', 'status', 'UPDATE')
				AND has_column_privilege('auth_agent', 'disabled_by', 'UPDATE')
				AND has_column_privilege('auth_agent', 'disabled_at', 'UPDATE')
				AND NOT has_table_privilege('auth_agent', 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
				AND NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = to_regclass('auth_agent') AND a.attnum > 0 AND NOT a.attisdropped AND a.attname NOT IN ('status', 'disabled_by', 'disabled_at') AND has_column_privilege('auth_agent', a.attnum, 'UPDATE'))
				AND has_table_privilege('auth_agent_role', 'SELECT')
				AND has_table_privilege('auth_agent_role', 'INSERT')
				AND has_table_privilege('auth_agent_role', 'DELETE')
				AND NOT has_table_privilege('auth_agent_role', 'TRUNCATE,REFERENCES,TRIGGER')
				AND NOT has_any_column_privilege('auth_agent_role', 'UPDATE')
				AND current_setting('session_replication_role') = 'origin'
				AND NOT has_parameter_privilege('session_replication_role', 'SET')
				AND NOT EXISTS (
					SELECT 1 FROM pg_class c WHERE c.oid IN (to_regclass('auth_agent'), to_regclass('auth_agent_role'))
					AND (has_any_column_privilege(c.oid, 'REFERENCES, SELECT WITH GRANT OPTION, INSERT WITH GRANT OPTION, UPDATE WITH GRANT OPTION')
						OR has_table_privilege(c.oid, 'DELETE WITH GRANT OPTION'))
				)
				AND EXISTS (
					SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
					WHERE t.tgrelid = to_regclass('auth_agent') AND t.tgname = 'auth_agent_final'
						AND t.tgenabled = 'A' AND t.tgfoid = to_regprocedure('auth_agent_final()')
						AND t.tgtype = 19 AND t.tgattr = ''::int2vector AND t.tgqual IS NULL
						AND p.prolang = (SELECT oid FROM pg_language WHERE lanname = 'plpgsql') AND p.prosrc = ${agentFinalBody}
				)
				AND EXISTS (
					SELECT 1 FROM pg_constraint c WHERE c.conrelid = to_regclass('auth_agent')
						AND c.conname = 'auth_agent_disabled_paired' AND c.convalidated AND c.contype = 'c'
						AND pg_get_expr(c.conbin, c.conrelid) = $expr$(((status = 'disabled'::text) = (disabled_by IS NOT NULL)) AND ((status = 'disabled'::text) = (disabled_at IS NOT NULL)))$expr$
				)
			END AS ready`;
		if (!agents?.ready) throw unready("agent");
	},
	routes: ({ apps }) => [
		{
			method: "POST",
			path: "/v1/orgs/:org/agents",
			deny: "manage.deny",
			about,
			caller: "person",
			answer: async ({ userId, params, body }) =>
				json(
					await apps.createAgent(userId, params.org, (await body()).name),
					201,
				),
		},
		{
			method: "GET",
			path: "/v1/orgs/:org/agents/:agent",
			deny: "manage.deny",
			about,
			caller: "person",
			answer: async ({ userId, params }) =>
				json(await apps.resolveAgent(userId, params.org, params.agent)),
		},
		{
			method: "POST",
			path: "/v1/orgs/:org/agents/:agent/disable",
			deny: "manage.deny",
			about,
			caller: "person",
			answer: async ({ userId, params }) =>
				json(await apps.disableAgent(userId, params.org, params.agent)),
		},
		{
			method: "PUT",
			path: "/v1/orgs/:org/agents/:agent/roles",
			deny: "manage.deny",
			about,
			caller: "person",
			async answer({ userId, params, body }) {
				const { roles } = await body();
				return json(
					await apps.setAgentRoles(userId, params.org, params.agent, roles),
				);
			},
		},
		{
			method: "GET",
			path: "/v1/orgs/:org/agents/:agent/permissions",
			deny: "manage.deny",
			about,
			caller: "person",
			answer: async ({ userId, params, request }) =>
				json(
					await apps.agentPermissions(
						userId,
						params.org,
						params.agent,
						new URL(request.url).searchParams.get("audience"),
					),
				),
		},
	],
};

/** An agent identity as answered: no secret, token or credential. */
const agentOut = (row: Record<string, unknown>) => ({
	id: String(row.id),
	org: String(row.org_id),
	name: String(row.name),
	status: String(row.status),
	created_by: String(row.created_by),
	created_at: row.created_at,
	disabled_by: row.disabled_by ?? null,
	disabled_at: row.disabled_at ?? null,
});

/** Internal reader, not an authorization boundary. Caller must authorize the
 * lookup and pass its own snapshot. */
export async function readActiveAgent(
	tx: TransactionSql,
	org: string,
	agentId: string,
	target: string,
	afterMembershipRead?: () => Promise<void>,
) {
	const [agent] = await tx`
		SELECT status FROM auth_agent WHERE id = ${agentId} AND org_id = ${org}`;
	if (!agent) throw new Refused(404, "unknown_agent");
	if (agent.status !== "active") throw new Refused(403, "agent_disabled");
	const held = (
		await tx`SELECT role FROM auth_agent_role WHERE agent_id = ${agentId} ORDER BY role`
	).map((r) => String(r.role));
	await afterMembershipRead?.();
	const [entry] = await granted(
		tx,
		held.map((role) => [org, role]),
		target,
	);
	return {
		id: agentId,
		org,
		audience: target,
		roles: held,
		permissions: entry?.permissions ?? [],
	};
}

export const agentStore = (
	sql: Sql,
	deps: {
		/** Test seam: runs between the two reads of effectivePermissions. */
		afterMembershipRead?: () => Promise<void>;
	},
) => ({
	/** Platform owner only. A new agent identity in an org: no user, no
	 * credential, no membership, so no grant. The name is unique in its
	 * org for good, disabled agents included. */
	async createAgent(actor: unknown, org: unknown, name: unknown) {
		if (typeof name !== "string" || !AGENT_NAME.test(name))
			throw new Refused(400, "invalid_agent_name");
		try {
			return await sql.begin(async (tx) => {
				const owner = await requirePlatformOwner(tx, actor);
				const orgId = await existingOrg(tx, org);
				const [row] = await tx`
					INSERT INTO auth_agent(id, org_id, name, created_by)
					VALUES (${`agent_${id()}`}, ${orgId}, ${name}, ${owner}) RETURNING *`;
				await audit(tx, owner, "agent.create", `agent:${row.id}`, {
					org: orgId,
					name,
				});
				return agentOut(row);
			});
		} catch (error) {
			if ((error as { code?: string }).code !== "23505") throw error;
			throw new Refused(409, "agent_exists");
		}
	},

	/** Platform owner only. The agent in this org, if it is active: an
	 * agent of another org is unknown here, a disabled one is refused. */
	resolveAgent(actor: unknown, org: string, agentId: string) {
		return sql.begin(
			"isolation level repeatable read read only",
			async (tx) => {
				await requirePlatformOwner(tx, actor);
				const [row] = await tx`
					SELECT * FROM auth_agent WHERE id = ${agentId} AND org_id = ${org}`;
				if (!row) throw new Refused(404, "unknown_agent");
				if (row.status !== "active") throw new Refused(403, "agent_disabled");
				return agentOut(row);
			},
		);
	},

	/** Platform owner only. Disabling is final: there is no enable. */
	disableAgent(actor: unknown, org: string, agentId: string) {
		return sql.begin(async (tx) => {
			const owner = await requirePlatformOwner(tx, actor);
			const [row] = await tx`
				UPDATE auth_agent SET status = 'disabled', disabled_by = ${owner}, disabled_at = clock_timestamp()
				WHERE id = ${agentId} AND org_id = ${org} AND status = 'active' RETURNING *`;
			if (!row) {
				const [found] = await tx`
					SELECT 1 FROM auth_agent WHERE id = ${agentId} AND org_id = ${org}`;
				throw found
					? new Refused(409, "agent_disabled")
					: new Refused(404, "unknown_agent");
			}
			await audit(tx, owner, "agent.disable", `agent:${row.id}`, { org });
			return agentOut(row);
		});
	},

	/** Platform owner only. Replaces the agent's role names in its org;
	 * the agent row is locked first, so a change and a disable serialize
	 * and a disabled agent's roles stay as they were. `owner` is a human
	 * role and never an agent's. */
	setAgentRoles(actor: unknown, org: string, agentId: string, list: unknown) {
		if (
			!Array.isArray(list) ||
			list.length > MAX_LIST ||
			list.some((r) => typeof r !== "string" || !ROLE.test(r) || r === "owner")
		)
			throw new Refused(400, "invalid_role");
		const next = [...new Set(list as string[])].sort();
		return sql.begin(async (tx) => {
			const owner = await requirePlatformOwner(tx, actor);
			const [agent] = await tx`
				SELECT status FROM auth_agent WHERE id = ${agentId} AND org_id = ${org} FOR UPDATE`;
			if (!agent) throw new Refused(404, "unknown_agent");
			if (agent.status !== "active") throw new Refused(409, "agent_disabled");
			const previous = (
				await tx`DELETE FROM auth_agent_role WHERE agent_id = ${agentId} RETURNING role`
			)
				.map((r) => String(r.role))
				.sort();
			for (const role of next)
				await tx`INSERT INTO auth_agent_role(agent_id, role) VALUES (${agentId}, ${role})`;
			await audit(tx, owner, "agent.roles", `agent:${agentId}`, {
				org,
				roles: next,
				previous,
			});
			return { id: agentId, org, roles: next };
		});
	},

	/** Platform owner only. What an active agent may do through one app,
	 * right now: its role grants ∩ the app's catalog ∩ the org ceiling.
	 * The owner, the agent's status, its roles and the grants are read in
	 * one repeatable-read snapshot; another org's agent is unknown here
	 * and a disabled one is refused. */
	agentPermissions(
		actor: unknown,
		org: string,
		agentId: string,
		requested: unknown,
	) {
		const target = audience(requested);
		return sql.begin(
			"isolation level repeatable read read only",
			async (tx) => {
				await requirePlatformOwner(tx, actor);
				return readActiveAgent(
					tx,
					org,
					agentId,
					target,
					deps.afterMembershipRead,
				);
			},
		);
	},
});
