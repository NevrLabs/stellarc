import { Effect } from "effect";
import { type Area, existingOrg, Refused, roles } from "./area";
import { audit } from "./audit";
import { run, type Sql, transaction } from "./db";

/** The record of migrations and the platform org pin. */
export const area: Area = {
	restore: {
		auth_migration: "keep",
		auth_platform: "keep",
	},
	grants: {
		auth_platform: "SELECT",
		auth_migration: "SELECT",
	},
	events: {
		"platform.migrate": {
			says: "The database was brought up to date",
			to: "platform",
		},
		"platform.pin": {
			says: "An organization became the platform's own",
			to: "platform",
		},
		"owner.bootstrap": {
			says: "The first platform owner was made",
			to: "platform",
		},
		"owner.recover": {
			says: "Whoever runs the server made somebody a platform owner again",
			to: "platform",
		},
		"manage.deny": { says: "A request to manage something was refused" },
	},
};

/** Whether somebody owns the platform, banned or not. About somebody else: whoever asks
 * for something is asked by `requirePlatformOwner`. The caller holds the platform org's
 * lock, or it can be another answer at the commit. */
export const ownsIt = Effect.fnUntraced(function* (sql: Sql, user: string) {
	const [theirs] = yield* sql<{ role: string }>`
		SELECT m.role FROM auth_platform p JOIN member m ON m."organizationId" = p.org_id
		WHERE m."userId" = ${user}`;
	return roles(theirs?.role).includes("owner");
});

export const platformStore = (sql: Sql) => ({
	/** For Better Auth, which knows no session here. A route of ours asks
	 * `requirePlatformOwner`. */
	isPlatformOwner: (userId: string) =>
		run(ownsIt(sql, userId)).catch(() => false),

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
					yield* audit(
						sql,
						"system:owner-command",
						"platform.pin",
						`org:${orgId}`,
						{ org: orgId },
					);
			}),
		);
		const [row] = await run(sql`SELECT org_id FROM auth_platform`);
		if (row?.org_id !== org) throw new Refused(409, "platform_org_pinned");
	},

	/** A row that belongs to no change: its own transaction. A refused request is
	 * recorded by `refusals.ts`. */
	record: (
		kind: string,
		actor: string,
		subject: string,
		detail: Record<string, unknown>,
	) => run(audit(sql, actor, kind, subject, detail)),
});
