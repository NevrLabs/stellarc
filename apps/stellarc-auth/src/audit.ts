import { type Area, unready } from "./area";
import { assertConstraint, run, type Sql } from "./db";

/** The bodies of the triggers that number the rows and that take out what is not
 * for them, as the last step that touched each has it. A step that changes one
 * changes the other. */
const stampBody = `
BEGIN
	UPDATE public.auth_audit_head SET id = id + 1, at = greatest(at, clock_timestamp())
		RETURNING id, at INTO STRICT NEW.id, NEW.at;
	RETURN NEW;
END `;
const withholdBody = `
DECLARE
	fields text[] := CASE WHEN NEW.kind LIKE '%.deny' THEN ARRAY['address', 'device'] ELSE ARRAY['reason', 'address', 'device'] END;
BEGIN
	IF NEW.detail ?| fields THEN
		INSERT INTO public.auth_audit_private(audit_id, field, user_id, value)
		SELECT NEW.id, field, (SELECT id FROM public."user" WHERE id = substr(NEW.subject, 6) AND NEW.subject LIKE 'user:%'), NEW.detail->>field
		FROM unnest(fields) AS field WHERE NEW.detail->>field IS NOT NULL;
		NEW.detail := NEW.detail - fields;
	END IF;
	RETURN NEW;
END `;

/** The audit trail: who did what, to what, in which organization. */
export const area: Area = {
	restore: {
		auth_audit: "keep",
		auth_audit_head: "keep",
		auth_audit_private: "keep",
	},
	grants: {
		// Append-only, and the database chooses the number and the time. No right
		// on `auth_audit_head`, which holds the newest of both, nor on
		// `auth_audit_private`, which a trigger fills.
		auth_audit: "SELECT, INSERT (actor, kind, subject, detail)",
	},
	// pg_trigger.tgtype 7 = row (1) + before (2) + insert (4), no WHEN or column filter.
	async assertReady(sql) {
		const [audit] = await run(sql`
			SELECT (
					SELECT count(*) = 2 FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
						JOIN (VALUES ('auth_audit_stamp', ${stampBody}), ('auth_audit_withhold', ${withholdBody})) made(name, body)
							ON made.name = t.tgname AND made.body = p.prosrc AND t.tgfoid = to_regprocedure(made.name || '()')
					WHERE t.tgrelid = to_regclass('auth_audit') AND t.tgenabled = 'A'
						AND t.tgtype = 7 AND t.tgattr = ''::int2vector AND t.tgqual IS NULL
						AND p.prolang = (SELECT oid FROM pg_language WHERE lanname = 'plpgsql')
						AND p.prosecdef AND p.proconfig = ARRAY['search_path=pg_catalog']
				)
				AND EXISTS (
					SELECT 1 FROM pg_constraint c WHERE c.conrelid = to_regclass('auth_audit')
						AND c.conname = 'auth_audit_actor' AND c.convalidated AND c.contype = 'c'
						AND pg_get_expr(c.conbin, c.conrelid) = $expr$(actor ~ '^(anonymous|(user|client|agent|service|directory|system):.+)$'::text)$expr$
				)
			AS ready`);
		if (!audit?.ready) throw unready("audit");
		// No value without its audit row, and none of a person who is deleted.
		for (const [name, made] of [
			[
				"auth_audit_private_row",
				"FOREIGN KEY (audit_id) REFERENCES auth_audit(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED",
			],
			[
				"auth_audit_private_person",
				'FOREIGN KEY (user_id) REFERENCES "user"(id) ON DELETE CASCADE',
			],
			[
				"auth_audit_private_field",
				"CHECK ((field = ANY (ARRAY['reason'::text, 'address'::text, 'device'::text])))",
			],
		])
			await assertConstraint(
				sql,
				"audit-private",
				"auth_audit_private",
				name,
				made,
			);
	},
};

/** Writes one audit row, in the caller's transaction. **Last**: it holds a lock
 * that every other audited change waits for, until the commit, so whoever takes
 * another lock after it can deadlock. Not in a repeatable-read transaction: one
 * that began before another audit row was committed fails with 40001.
 *
 * Ids only, never an address, a name, a secret or typed text. But `reason` (what
 * somebody typed), `address` and `device` may be in `detail`: the database keeps them
 * in `auth_audit_private` and not in the row. In a refusal `reason` is a code of ours
 * and stays. `actor` and
 * `subject` are `user:<id>`, `client:<id>`, `org:<id>` and the like; the
 * organization goes in `detail.org`. In a refusal (`.deny`) that is what the
 * caller asked for, whoever it is. So it stays there only if the actor is a
 * member or an agent of it, or the subject is and an app asked: a person or a
 * stranger chooses the subject by the path. Else it becomes `asked_org`, or
 * nothing when there is no such organization: nobody writes in the log of one
 * that is not theirs, or their own words in any. */
export function audit(
	sql: Sql,
	actor: string,
	kind: string,
	subject: string,
	detail: Record<string, unknown>,
) {
	const { org, ...rest } = detail;
	const refused = kind.endsWith(".deny") && org !== undefined;
	const theirs = actor.startsWith("client:") ? [actor, subject] : [actor];
	const ids = (type: string) =>
		theirs.flatMap((who) =>
			who.startsWith(type) ? [who.slice(type.length)] : [],
		);
	return sql`
		INSERT INTO auth_audit(actor, kind, subject, detail)
		SELECT ${actor}, ${kind}, ${subject}, ${
			refused
				? sql`${sql.json(rest)}::jsonb || CASE
					WHEN EXISTS (SELECT 1 FROM member WHERE "organizationId" = ${org} AND "userId" = ANY(${ids("user:")}::text[]))
						OR EXISTS (SELECT 1 FROM auth_agent WHERE org_id = ${org} AND id = ANY(${ids("agent:")}::text[]))
					THEN jsonb_build_object('org', ${org}::text)
					WHEN EXISTS (SELECT 1 FROM organization WHERE id = ${org})
					THEN jsonb_build_object('asked_org', ${org}::text)
					ELSE '{}' END`
				: sql`${sql.json(detail)}::jsonb`
		}`;
}
