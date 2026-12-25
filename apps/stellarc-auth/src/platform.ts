import { Effect } from "effect";
import {
	type Area,
	audit,
	existingOrg,
	Refused,
	requirePlatformOwner,
} from "./area";
import { run, type Sql, transaction } from "./db";

/** The record of migrations, the platform org pin and the audit trail. What the
 * runtime role must never do is asserted in `keys.ts` for the pin, and with the
 * role's own attributes in `main.ts` for the others. */
export const area: Area = {
	restore: {
		auth_migration: "keep",
		auth_platform: "keep",
		auth_audit: "keep",
	},
	grants: {
		// Append-only.
		auth_audit: "SELECT, INSERT",
		auth_platform: "SELECT",
		auth_migration: "SELECT",
	},
};

export const platformStore = (sql: Sql) => ({
	isPlatformOwner: (userId: string) =>
		run(requirePlatformOwner(sql, userId)).then(
			() => true,
			() => false,
		),
	requirePlatformOwner: (userId: unknown) =>
		run(requirePlatformOwner(sql, userId)),

	/** Write-once: the same org again is a no-op, another org is refused.
	 * Owner migration only; the runtime role cannot write the pin. */
	async pinPlatformOrg(org: string) {
		await transaction(
			sql,
			Effect.gen(function* () {
				const orgId = yield* existingOrg(sql, org);
				const [pinned] = yield* sql`
					INSERT INTO auth_platform(one, org_id) VALUES (true, ${orgId})
					ON CONFLICT (one) DO NOTHING RETURNING org_id`;
				if (pinned)
					yield* audit(sql, "owner-migration", "platform.pin", orgId, {});
			}),
		);
		const [row] = await run(sql`SELECT org_id FROM auth_platform`);
		if (row?.org_id !== org) throw new Refused(409, "platform_org_pinned");
	},

	/** A refusal that is itself the event: its own transaction, so it is
	 * committed even though the request is refused. */
	record: (
		kind: string,
		actor: string,
		subject: string,
		detail: Record<string, unknown>,
	) => run(audit(sql, actor, kind, subject, detail)),
});
