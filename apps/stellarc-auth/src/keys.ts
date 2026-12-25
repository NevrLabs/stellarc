import { compactVerify, createLocalJWKSet, type JSONWebKeySet } from "jose";
import { type Area, unready } from "./area";
import { run } from "./db";
import type { stellarcIssuer } from "./issuer";

/** What the issuer believes without asking anyone else: which keys are its own
 * and which org runs it. The runtime role reads these tables and no more.
 * ponytail: its direct rights; a view or function that the owner makes to write
 * them is the owner's doing and not looked for. */
export const READ_ONLY = ["auth_platform", "jwks"] as const;

/** The signing keys. Only the owner migration makes one. */
export const area: Area = {
	// A key replaced after a leak stays dead: the restore makes a new one.
	restore: { jwks: "clear" },
	grants: { jwks: "SELECT" },
	// Any right but SELECT, on a table or on one column of it, the role's own or
	// everyone's. Read from the lists of rights, so one that a later PostgreSQL
	// adds counts too. `main.ts` has made sure that the role owns nothing and is
	// a member of nothing: these are all the rights it has.
	async assertReady(sql) {
		for (const table of READ_ONLY) {
			const [rights] = await run(sql`
				SELECT has_table_privilege(c.oid, 'SELECT') AND NOT EXISTS (
					SELECT 1 FROM (
						SELECT c.relacl AS acl
						UNION ALL SELECT a.attacl FROM pg_attribute a WHERE a.attrelid = c.oid AND NOT a.attisdropped
					) held, aclexplode(held.acl) r
					WHERE r.grantee IN (0, (SELECT oid FROM pg_roles WHERE rolname = current_user))
						AND (r.privilege_type <> 'SELECT' OR r.is_grantable)
				) AS ready
				FROM pg_class c WHERE c.oid = to_regclass(${table})`);
			if (!rights?.ready) throw unready(table);
		}
	},
};

/** What the startup proof signs. It ran out in 1970 and names no client, no
 * user and no session, so nothing that reads a token takes it. */
export const PROBE = { aud: "stellarc-auth:startup", exp: 1 };

/** Throws unless a signature of this issuer verifies against the keys that its
 * own key route publishes. Everything is read anew and thrown away: the
 * verifier for real tokens keeps its keys for minutes, and must not get them
 * from here. The database pool's limits end it when the database hangs.
 *
 * The errors behind a refusal are left out on purpose: a parser quotes what it
 * could not read, which here can be a private key. */
export async function assertSigns(
	{ auth, handler }: ReturnType<typeof stellarcIssuer>,
	origin: string,
) {
	const signed = await auth.api
		.signJWT({ body: { payload: PROBE } })
		.catch(() => undefined);
	// Second, so that a database that is gone is not taken for a wrong secret.
	const published = await handler(new Request(`${origin}/api/auth/jwks`))
		.then((answer) =>
			answer.ok ? (answer.json() as Promise<JSONWebKeySet>) : undefined,
		)
		.catch(() => undefined);
	if (!published)
		throw new Error(
			"Cannot publish the signing keys: the database did not answer, or a public key in jwks is damaged",
		);
	if (!signed)
		throw new Error(
			"Cannot sign: STELLARC_AUTH_SECRET is not the one the signing key was made with, or the private key in jwks is damaged or past its end, or the database was too slow to read it",
		);
	try {
		// The signature alone: the probe has run out.
		await compactVerify(signed.token, createLocalJWKSet(published), {
			algorithms: ["EdDSA"],
		});
	} catch {
		throw new Error(
			"Signatures do not verify: the private and the public half of the signing key in jwks do not belong together, or it is not an EdDSA key",
		);
	}
}
