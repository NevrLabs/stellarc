import type { Sql, TransactionSql } from "postgres";
import type { IssuerTokenConfig } from "./issuer-tokens";
import type { gatewayStore } from "./store";

/** Which Stellarc Auth a database is bound to: its address, the audience it
 * knows this App by, and its own id. Another one at the same address has other
 * people under the same ids, or the same people with other rights, so changing
 * it takes an operator who names the row that is given up. The instance alone would
 * not do: it stays the same when only the address or audience changes, and a
 * setting that was left there would allow the next change too.
 *
 * The client is not here. An audience has one client, so it says nothing more,
 * and a client or secret that leaked must be replaceable without this.
 *
 * The newest row is the pin, and no row is ever changed. */
const PINNED = ["origin", "audience", "instance"] as const;
type Pin = Pick<IssuerTokenConfig, (typeof PINNED)[number]>;
/** `seq` is a bigint, which comes as text. Sorted as text, 9 is after 10. */
type Row = Pin & { seq: string };

export const GATEWAY_PREFIX = "GATEWAY_STELLARC_AUTH";
export const SERVER_PREFIX = "KERNEL_STELLARC_AUTH";
const GATEWAY = {
	table: "gw_issuer_binding",
	prefix: GATEWAY_PREFIX,
	rebind: "run the owner migration",
};
const SERVER = {
	table: "issuer_binding",
	prefix: SERVER_PREFIX,
	rebind: "start the server once",
};
type Service = typeof GATEWAY;

const pinned = async (
	sql: Sql | TransactionSql,
	{ table }: Service,
): Promise<Row | undefined> => {
	const [pin] = await sql<Row[]>`
		SELECT seq,origin,audience,instance FROM ${sql(table)} ORDER BY seq DESC LIMIT 1`;
	return pin;
};

const different = (pin: Pin, config: Pin) =>
	PINNED.filter((name) => pin[name] !== config[name]);
/** What REBIND has to be to give this row up. */
const named = (pin: Row) => `${pin.instance}:${pin.seq}`;

/** Says which settings name another one and what is bound, never what they hold:
 * a secret may be in the wrong one. */
const mismatch = ({ prefix, rebind }: Service, pin: Row, config: Pin) =>
	new Error(
		`This database is bound to another Stellarc Auth than the settings name. Different: ${different(
			pin,
			config,
		)
			.map((name) => `${prefix}_${name.toUpperCase()} (bound: ${pin[name]})`)
			.join(
				", ",
			)}. Correct the settings. Only if it was replaced on purpose, ${rebind} with ${prefix}_REBIND=${named(pin)}`,
	);

/** Binds a database that is not bound yet, or another one if `rebind` names the
 * row that is given up. Returns what was given up. */
async function bind(
	tx: TransactionSql,
	service: Service,
	config: Pin,
	rebind: string | undefined,
): Promise<Pin | undefined> {
	// One at a time: the second of two that start at once finds the first's.
	await tx`LOCK TABLE ${tx(service.table)} IN SHARE ROW EXCLUSIVE MODE`;
	const pin = await pinned(tx, service);
	if (pin && !different(pin, config).length) return undefined;
	if (pin && rebind !== named(pin)) throw mismatch(service, pin, config);
	await tx`
		INSERT INTO ${tx(service.table)}(origin,audience,instance)
		VALUES (${config.origin},${config.audience},${config.instance})`;
	return pin;
}

/** Someone of the one that is given up would be someone else at another one. */
const withoutPeople = async (sql: Sql | TransactionSql) => {
	const [person] =
		await sql`SELECT 1 FROM gw_principal WHERE origin='stellarc-auth' LIMIT 1`;
	if (person)
		throw new Error(
			`${GATEWAY_PREFIX}_REBIND is not possible in this database yet: it has people of the Stellarc Auth it is bound to (gw_principal), and their ids do not say which one they are from. Someone with the same id at another one would get what is theirs. The binding was not changed`,
		);
};

/** Refuses what `bindGatewayIssuer` would, before the owner migration writes. Not
 * for good: a Gateway that still runs can add a person after this. */
export async function checkGatewayIssuer(
	sql: Sql,
	config: Pin,
	rebind: string | undefined,
) {
	const [table] =
		await sql`SELECT to_regclass(${GATEWAY.table}) IS NOT NULL AS there`;
	const pin = table.there ? await pinned(sql, GATEWAY) : undefined;
	if (!pin || !different(pin, config).length) return;
	if (rebind !== named(pin)) throw mismatch(GATEWAY, pin, config);
	await withoutPeople(sql);
}

/** The Gateway's owner migration, as its last step: one that failed has bound
 * nothing. */
export const bindGatewayIssuer = (
	store: Pick<ReturnType<typeof gatewayStore>, "transaction" | "audit">,
	config: Pin,
	rebind: string | undefined,
) =>
	// Under the lock of every admission, so nobody is added meanwhile.
	store.transaction(async (tx) => {
		const before = await bind(tx, GATEWAY, config, rebind);
		if (!before) return;
		await withoutPeople(tx);
		await store.audit(
			tx,
			"system",
			"issuer.rebind",
			"system:owner-command",
			"stellarc-auth",
			crypto.randomUUID(),
			"",
			Object.fromEntries(
				PINNED.flatMap((name) => [
					[`from_${name}`, before[name]],
					[`to_${name}`, config[name]],
				]),
			),
			true,
		);
	});

/** The Gateway's start, which may only read. */
export async function assertGatewayIssuer(sql: Sql, config: Pin) {
	const pin = await pinned(sql, GATEWAY);
	if (!pin)
		throw new Error(
			`This database is not bound to a Stellarc Auth yet: run the owner migration with the five ${GATEWAY_PREFIX}_* variables`,
		);
	if (different(pin, config).length) throw mismatch(GATEWAY, pin, config);
}

/** The server's start, once its tables are there and before it serves. */
export const bindServerIssuer = (
	sql: Sql,
	config: Pin,
	rebind: string | undefined,
) => sql.begin((tx) => bind(tx, SERVER, config, rebind));
