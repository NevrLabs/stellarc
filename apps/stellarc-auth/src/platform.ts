import type { Sql } from "postgres";
import {
	type Area,
	audit,
	existingOrg,
	Refused,
	requirePlatformOwner,
} from "./area";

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
		requirePlatformOwner(sql, userId).then(
			() => true,
			() => false,
		),
	requirePlatformOwner: (userId: unknown) => requirePlatformOwner(sql, userId),

	/** Write-once: the same org again is a no-op, another org is refused.
	 * Owner migration only; the runtime role cannot write the pin. */
	async pinPlatformOrg(org: string) {
		await sql.begin(async (tx) => {
			const orgId = await existingOrg(tx, org);
			const [pinned] = await tx`
				INSERT INTO auth_platform(one, org_id) VALUES (true, ${orgId})
				ON CONFLICT (one) DO NOTHING RETURNING org_id`;
			if (pinned) await audit(tx, "owner-migration", "platform.pin", orgId, {});
		});
		const [row] = await sql`SELECT org_id FROM auth_platform`;
		if (row?.org_id !== org) throw new Refused(409, "platform_org_pinned");
	},

	/** A refusal that is itself the event: its own transaction, so it is
	 * committed even though the request is refused. */
	record: (
		kind: string,
		actor: string,
		subject: string,
		detail: Record<string, unknown>,
	) =>
		sql`INSERT INTO auth_audit(actor, kind, subject, detail) VALUES (${actor}, ${kind}, ${subject}, ${sql.json(detail as never)})`,
});
