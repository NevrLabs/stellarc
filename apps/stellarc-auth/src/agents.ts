import { Effect } from "effect";
import {
	type Area,
	audience,
	existingOrg,
	id,
	json,
	MAX_LIST,
	Refused,
	ROLE,
	requirePlatformOwner,
	unready,
} from "./area";
import { audit } from "./audit";
import { known, parameters } from "./conventions";
import { run, SNAPSHOT, type Sql, transaction } from "./db";
import { granted, ownerWithOrgLock } from "./orgs";
import { undefinedRoles } from "./roles";

/** An agent's name within its org. Never email-shaped, so it can never be a
 * sign-in; never the agent's id, which is `agent_<32 hex>`. */
const AGENT_NAME = /^[a-z][a-z0-9-]{0,62}$/;

/** The body of the trigger that makes disabling final, as the last step that
 * touched it has it. A step that changes one changes the other. */
const agentFinalBody = `
BEGIN
	IF OLD.status = 'disabled' THEN
		RAISE EXCEPTION 'agent % is disabled for good', OLD.id USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END `;

/** A refusal about an agent names it and its org; not what is no agent's id. */
const about = ({ org, agent }: Record<string, string>) => ({
	org,
	...(/^agent_[0-9a-f]{32}$/.test(agent) ? { subject: `agent:${agent}` } : {}),
});

/** Agent identities and the role names they hold in their org. */
export const area: Area = {
	restore: { auth_agent: "keep", auth_agent_role: "keep" },
	grants: {
		// Never deleted, renamed or moved: only disabled.
		auth_agent: "SELECT, INSERT, UPDATE (status, disabled_by, disabled_at)",
		// Replaced whole, never rewritten in place.
		auth_agent_role: "SELECT, INSERT, DELETE",
	},
	events: {
		"agent.create": { says: "An agent was made" },
		"agent.disable": { says: "An agent was disabled for good" },
		"agent.roles": { says: "An agent was given other roles" },
	},
	// Disable is final and its metadata paired at the database.
	// pg_trigger.tgtype 19 = row (1) + before (2) + update (16), no WHEN or column filter.
	async assertReady(sql) {
		const [agents] = await run(sql`
			SELECT current_setting('session_replication_role') = 'origin'
				AND NOT has_parameter_privilege('session_replication_role', 'SET')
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
			AS ready`);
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
				json(await apps.createAgent(userId, params.org, await body()), 201),
		},
		{
			method: "GET",
			path: "/v1/orgs/:org/agents/:agent",
			deny: "manage.deny",
			about,
			caller: "person",
			answer: async ({ userId, params, query }) =>
				json(await apps.resolveAgent(userId, params.org, params.agent, query)),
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
			answer: async ({ userId, params, body }) =>
				json(
					await apps.setAgentRoles(
						userId,
						params.org,
						params.agent,
						await body(),
					),
				),
		},
		{
			method: "GET",
			path: "/v1/orgs/:org/agents/:agent/permissions",
			deny: "manage.deny",
			about,
			caller: "person",
			answer: async ({ userId, params, query }) =>
				json(
					await apps.agentPermissions(userId, params.org, params.agent, query),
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
export const readActiveAgent = Effect.fnUntraced(function* (
	sql: Sql,
	org: string,
	agentId: string,
	target: string,
	afterMembershipRead?: () => Promise<void>,
) {
	const [agent] = yield* sql`
		SELECT status FROM auth_agent WHERE id = ${agentId} AND org_id = ${org}`;
	if (!agent) throw new Refused(404, "unknown_agent");
	if (agent.status !== "active") throw new Refused(403, "agent_disabled");
	const held =
		(yield* sql`SELECT role FROM auth_agent_role WHERE agent_id = ${agentId} ORDER BY role`).map(
			(r) => String(r.role),
		);
	yield* Effect.promise(async () => afterMembershipRead?.());
	const [entry] = yield* granted(
		sql,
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
});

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
	async createAgent(
		actor: unknown,
		org: unknown,
		body: Record<string, unknown>,
	) {
		try {
			return await transaction(
				sql,
				Effect.gen(function* () {
					const owner = yield* requirePlatformOwner(sql, actor);
					const { name } = known(body, ["name"]);
					if (typeof name !== "string" || !AGENT_NAME.test(name))
						throw new Refused(400, "invalid_agent_name");
					const orgId = yield* existingOrg(sql, org);
					const [row] = yield* sql`
						INSERT INTO auth_agent(id, org_id, name, created_by)
						VALUES (${`agent_${id()}`}, ${orgId}, ${name}, ${owner}) RETURNING *`;
					yield* audit(
						sql,
						`user:${owner}`,
						"agent.create",
						`agent:${row.id}`,
						{ org: orgId },
					);
					return agentOut(row);
				}),
			);
		} catch (error) {
			if ((error as { code?: string }).code !== "23505") throw error;
			throw new Refused(409, "agent_exists");
		}
	},

	/** Platform owner only. The agent in this org, if it is active: an
	 * agent of another org is unknown here, a disabled one is refused. */
	resolveAgent(
		actor: unknown,
		org: string,
		agentId: string,
		query: URLSearchParams,
	) {
		return transaction(
			sql,
			Effect.gen(function* () {
				yield* requirePlatformOwner(sql, actor);
				parameters(query, []);
				const [row] = yield* sql`
					SELECT * FROM auth_agent WHERE id = ${agentId} AND org_id = ${org}`;
				if (!row) throw new Refused(404, "unknown_agent");
				if (row.status !== "active") throw new Refused(403, "agent_disabled");
				return agentOut(row);
			}),
			SNAPSHOT,
		);
	},

	/** Platform owner only. Disabling is final: there is no enable. */
	disableAgent(actor: unknown, org: string, agentId: string) {
		return transaction(
			sql,
			Effect.gen(function* () {
				const owner = yield* requirePlatformOwner(sql, actor);
				const [row] = yield* sql`
					UPDATE auth_agent SET status = 'disabled', disabled_by = ${owner}, disabled_at = clock_timestamp()
					WHERE id = ${agentId} AND org_id = ${org} AND status = 'active' RETURNING *`;
				if (!row) {
					const [found] = yield* sql`
						SELECT 1 FROM auth_agent WHERE id = ${agentId} AND org_id = ${org}`;
					throw found
						? new Refused(409, "agent_disabled")
						: new Refused(404, "unknown_agent");
				}
				yield* audit(sql, `user:${owner}`, "agent.disable", `agent:${row.id}`, {
					org,
				});
				return agentOut(row);
			}),
		);
	},

	/** Platform owner only. Replaces the agent's role names in its org, all of
	 * them roles that the org has. The org is locked first, so none of them is
	 * deleted meanwhile, then the agent's row, so a change and a disable
	 * serialize and a disabled agent's roles stay as they were. `owner` is a
	 * human role and never an agent's. */
	setAgentRoles(
		actor: unknown,
		org: string,
		agentId: string,
		body: Record<string, unknown>,
	) {
		return transaction(
			sql,
			Effect.gen(function* () {
				const owner = yield* ownerWithOrgLock(sql, actor, org);
				const { roles } = known(body, ["roles"]);
				if (
					!Array.isArray(roles) ||
					roles.length > MAX_LIST ||
					roles.some(
						(r) => typeof r !== "string" || !ROLE.test(r) || r === "owner",
					)
				)
					throw new Refused(400, "invalid_role");
				const next = [...new Set(roles as string[])].sort();
				const [agent] = yield* sql`
					SELECT status FROM auth_agent WHERE id = ${agentId} AND org_id = ${org} FOR UPDATE`;
				if (!agent) throw new Refused(404, "unknown_agent");
				if (agent.status !== "active") throw new Refused(409, "agent_disabled");
				const unknown = yield* undefinedRoles(sql, org, next);
				if (unknown.length)
					throw new Refused(409, "unknown_role", { roles: unknown });
				const previous =
					(yield* sql`DELETE FROM auth_agent_role WHERE agent_id = ${agentId} RETURNING role`)
						.map((r) => String(r.role))
						.sort();
				for (const role of next)
					yield* sql`INSERT INTO auth_agent_role(agent_id, role) VALUES (${agentId}, ${role})`;
				yield* audit(sql, `user:${owner}`, "agent.roles", `agent:${agentId}`, {
					org,
					roles: next,
					previous,
				});
				return { id: agentId, org, roles: next };
			}),
		);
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
		query: URLSearchParams,
	) {
		return transaction(
			sql,
			Effect.gen(function* () {
				yield* requirePlatformOwner(sql, actor);
				const target = audience(parameters(query, ["audience"]).audience);
				return yield* readActiveAgent(
					sql,
					org,
					agentId,
					target,
					deps.afterMembershipRead,
				);
			}),
			SNAPSHOT,
		);
	},
});
