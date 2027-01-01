import { randomBytes } from "node:crypto";
import { Effect } from "effect";
import type { Statement } from "effect/sql";
import { ORG_ID } from "../../../packages/core-auth/src/identity";
import type { authApps } from "./apps";
import type { Sql } from "./db";
import { instanceId } from "./instance";
import type { stellarcIssuer } from "./issuer";
import type { Send } from "./mail";
import type { Secrets } from "./secrets";
import type { passwordTries } from "./signin-throttle";

/** A restored backup brings back what was taken away since it was made.
 * `clear`: delete the rows, because a person or program gets them back by
 * itself or with one click. `keep`: the operator checks them by hand. `sql`:
 * statements that keep the rows and end what must stay ended. */
export type Restore = "keep" | "clear" | { sql: string };

/** Work that is done again and again, by one process at a time (`jobs.ts`). */
export type Job = {
	/** Seconds from one start to the next, a minute at least. After a failure it is the
	 * next minute. */
	every: number;
	/** One piece of it, in a transaction of its own: `most` rows at most. How many there
	 * were. After as many as `most` it is asked again at once, so what it did must not come
	 * back. */
	run: (sql: Sql, most: number) => Effect.Effect<number, unknown>;
};

/** One area of the issuer: its tables and its routes, in one module.
 * `areas.ts` lists them all; nothing else knows which ones exist. */
export type Area = {
	/** Its tables, which the steps in `migrations/` create, and what happens to
	 * the rows of each after a backup is restored. A check refuses a table
	 * that no area names here. */
	restore: Record<string, Restore>;
	/** All that the runtime role may do, by table: the least the issuer needs,
	 * as GRANT takes it. A migration takes back every other right, and one more
	 * or one less refuses the start (`rights.ts`). */
	grants?: Record<string, string>;
	/** Throws unless the triggers and constraints that hold this area's rules
	 * are there. Not for `grants`. Runs at every startup. */
	assertReady?: (sql: Sql) => Promise<void>;
	/** Every kind of audit row it writes, refusals included: what one says, in a
	 * sentence, and who may see it, if not both the platform's owners and the
	 * organization it belongs to. A kind is never renamed or reused. A row of a
	 * kind that no area names is written all the same; a check refuses it. */
	events?: Record<string, { says: string; to?: "org" | "platform" }>;
	/** What happens to rows whose time is over. The columns that say until when: a row goes
	 * a day after the last of them is over. Or `keep`, with the reason
	 * beside it. One table or more, not only its own. A column named like an expiry that is
	 * not said here refuses the start. */
	expires?: Record<string, readonly [string, ...string[]] | "keep">;
	/** Its other work of that kind, by a name that no other job has. The name is logged. */
	jobs?: Record<string, Job>;
	routes?: (server: Server) => readonly Route[];
};

/** What the routes of an area are given. */
export type Server = {
	origin: string;
	/** What takes the place of a secret: `seal` and `open` for what is stored,
	 * `stableKey` for what is compared. */
	secrets: Secrets;
	sql: Sql;
	issuer: ReturnType<typeof stellarcIssuer>;
	apps: ReturnType<typeof authApps>;
	/** Every check of a password somebody typed goes through this one. */
	passwords: ReturnType<typeof passwordTries>;
	/** Sends one mail; absent while mail is off. */
	send?: Send;
	/** A user token the calling app holds: issued to its own client and
	 * audience, unexpired, for a user and bound to a session. */
	userToken: (
		client: Client,
		token: unknown,
		context: Context,
	) => Promise<{ sub: string; sid: string; jti: string; exp: number }>;
	/** Test seam: runs in decide() between eligibility and permissions. */
	afterEligibilityRead?: () => Promise<void>;
};

/** The calling app, by its client credentials token. */
export type Client = {
	clientId: string;
	app: string;
	audience: string;
	scopes: string[];
};

/** A person who asks, and the browser session they ask with. Whether it still
 * holds, and what they may do, is read in the transaction of the change. */
export type Who = { sub: string; sid: string };

/** What is known of the caller so far: a refusal is recorded against it. */
export type Context = {
	/** As `audit()` takes them. */
	actor: string;
	subject: string;
	/** What was asked for, theirs or not. */
	org: string;
	/** A password was tried, within the limits for that (`passwordTries`). */
	tried?: boolean;
	/** A page that answers a refusal itself. It is made before that is recorded,
	 * and sent after. */
	page?: (error: Refused) => Response | Promise<Response> | undefined;
};

export type Ask = {
	request: Request;
	/** The `:names` in the route's path. */
	params: Record<string, string>;
	context: Context;
	/** For a read to hand to its store call, which refuses what it does not
	 * know (`conventions.ts`). */
	query: URLSearchParams;
	/** A JSON object of at most 64 KiB, or the route's `body` and `types`, read
	 * under a deadline. */
	body: () => Promise<Record<string, unknown>>;
	/** A form of at most 16 KiB, or the route's `body` and `types`, read under
	 * a shorter deadline. */
	form: () => Promise<URLSearchParams>;
};

/** One request the issuer answers. `main.ts` finds the route, authenticates
 * its caller, records a 401 or 403 as `deny` and answers every refusal, so a
 * route has only its own work to do. */
export type Route = {
	method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
	/** Under `/v1/`. `:app` is an app id, `:domain` a lower-case host name,
	 * `:hash` 64 lower-case hex digits and `:file` one of `files`; any other
	 * `:name` is one id of at most 64 characters. Never an email address: logs
	 * keep paths. */
	path: string;
	/** Every value `:file` may have. */
	files?: readonly string[];
	/** The most bytes a body may have, up to 1 MiB, when the usual 64 KiB of
	 * JSON or 16 KiB of form is not right. */
	body?: number;
	/** The media types a body may have, instead of `application/json`; a form's
	 * is not looked at unless this names it. */
	types?: readonly Lowercase<string>[];
	/** For an app's route: the places it takes (`places.ts`), when not the app's own. */
	share?: "names";
	/** The audit kind of a refusal here, one of an area's `events`. */
	deny: string;
	/** What the path alone says a refusal is about, before the caller is known.
	 * Never who the caller is: `main.ts` takes nothing else from it. Nor what
	 * somebody typed: a subject has the form of an id. Without one it is `path`,
	 * as it stands here. */
	about?: (
		params: Record<string, string>,
	) => Partial<Pick<Context, "subject" | "org">>;
} & (
	| {
			/** Anyone, from anywhere: no session is read and no `Origin` is needed.
			 * The request it gets has no cookie, and no body but through `body` and
			 * `form`. A credential in the body or in `Authorization` is the
			 * route's own to check. */
			caller: "public";
			answer: (ask: Ask) => Promise<Response>;
	  }
	| {
			/** A browser that need not be signed in. As for a person, anything
			 * but a GET needs the issuer's exact `Origin`. */
			caller: "browser";
			answer: (ask: Ask) => Promise<Response>;
	  }
	| {
			/** Someone signed in, not banned: not someone allowed to. That is the
			 * store's check, in the transaction of the read or change, and before
			 * the input's: so the store gets `who`, and the whole `body` or
			 * `query`. That transaction is a `managed` one (`db.ts`). */
			caller: "person";
			answer: (ask: Ask & { who: Who }) => Promise<Response>;
	  }
	| {
			caller: "app";
			answer: (ask: Ask & { client: Client }) => Promise<Response>;
	  }
);

/** A refusal with its HTTP status. Thrown inside a transaction, it rolls the
 * transaction back, so a refused change leaves nothing behind. */
export class Refused extends Error {
	constructor(
		readonly status: number,
		readonly reason: string,
		readonly detail?: Record<string, unknown>,
	) {
		super(reason);
	}
}

/** What is asked for could be done, but not now: too much is under way. */
export const full = () => new Refused(429, "capacity", { retry_after: 1 });

/** What an app gets that has no token of its own, or one of a client that is no app's. */
export const noMachine = () =>
	new Refused(401, "client_credentials_token_required");

/** An area's startup refusal. */
export const unready = (what: string) =>
	new Error(
		`Unsafe or incomplete stellarc-auth ${what} privileges: run the owner migration. It restores a missing grant, not a changed table`,
	);

export const SECURITY = {
	"cache-control": "no-store",
	// Not no-referrer: under it a browser posts a same-origin form with
	// `Origin: null`, which sameOrigin() refuses. same-origin still sends
	// nothing cross-origin, so URLs carrying requests and codes stay here.
	"referrer-policy": "same-origin",
	"x-content-type-options": "nosniff",
	"content-security-policy":
		"default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};
export const json = (value: unknown, status = 200) =>
	Response.json(value, { status, headers: SECURITY });

/** `<app>:<resource>:<action>`. The app prefix must equal the app id. */
const PERMISSION =
	/^[a-z][a-z0-9-]{0,62}:[a-z][a-z0-9-]{0,62}:[a-z][a-z0-9-]{0,62}$/;
export const ROLE = /^[a-z][a-z0-9_-]{0,63}$/;
export const ORG = ORG_ID;
export const MAX_LIST = 256;
export const id = () => randomBytes(16).toString("hex");
/** A member's role names, as Better Auth stores them: comma-separated. */
export const roles = (value: unknown) =>
	String(value ?? "")
		.split(",")
		.map((role) => role.trim());

/** What people read: something to see, no control characters or line breaks,
 * nothing that Unicode says is not shown (DI; what turns the text around is in
 * it), no half of a character, and no space at either end. Two joiners and the mark that
 * makes an emoji one stay: some scripts and emoji are not written without. */
const SHOWN =
	/^(?=.*[\p{L}\p{N}\p{P}\p{S}])(?!\s)(?:[^\p{Cc}\p{Cs}\p{DI}\p{Zl}\p{Zp}]|\u200C|\u200D|\uFE0F)+(?<!\s)$/u;
const isShown = (value: string, most: number) =>
	[...value].length <= most && SHOWN.test(value);
/** The name of an org or a role, or a refusal. It is for people: names need not
 * differ, and nothing is decided by one. */
export function displayName(value: unknown): string {
	if (typeof value !== "string" || !isShown(value, 64))
		throw new Refused(400, "invalid_name");
	return value;
}
const MAX_REASON = 200;
/** Why somebody did something to somebody else, as they typed it, or a refusal. It
 * goes in an audit row under `private`, and from there to `auth_audit_private`. */
export function typedReason(value: unknown): string {
	const reason = typeof value === "string" ? value.trim() : "";
	if (!isShown(reason, MAX_REASON))
		throw new Refused(400, "invalid_reason", { max: MAX_REASON });
	return reason;
}

export function permissions(value: unknown): string[] {
	if (!Array.isArray(value) || value.length > MAX_LIST)
		throw new Refused(400, "invalid_permissions");
	const out: string[] = [];
	for (const permission of value) {
		if (typeof permission !== "string" || !PERMISSION.test(permission))
			throw new Refused(400, "invalid_permissions");
		out.push(permission);
	}
	return [...new Set(out)].sort();
}
/** One canonical spelling per audience: a whole-origin audience is the bare
 * origin (`https://gateway.test`), anything else is the URL as serialized. */
export function audience(value: unknown): string {
	if (typeof value !== "string" || value.length > 512)
		throw new Refused(400, "invalid_audience");
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Refused(400, "invalid_audience");
	}
	if (
		url.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.hash ||
		url.search
	)
		throw new Refused(400, "invalid_audience");
	return url.pathname === "/" ? url.origin : url.href;
}

/** Whether a ban holds now. */
export const isBanned = ({
	banned,
	banExpires,
}: {
	banned?: boolean | null;
	banExpires?: Date | string | null;
}) =>
	banned === true &&
	// An end that is no date ('infinity') is none.
	!(banExpires && new Date(banExpires).getTime() <= Date.now());

/** The roles that whoever asks holds in an org now; nothing when they are no
 * member. Their session, their ban and those roles are one statement, so all of
 * one moment, and it is asked in the transaction of the read or change. */
export const rolesIn = Effect.fnUntraced(function* (
	sql: Sql,
	{ sub, sid }: Who,
	org: string | Statement.Fragment,
) {
	const [row] = yield* sql<{
		until: Date;
		banned: boolean | null;
		banExpires: Date | null;
		role: string | null;
	}>`
		SELECT s."expiresAt" AS until, u.banned, u."banExpires", m.role
		FROM session s JOIN "user" u ON u.id = s."userId"
			LEFT JOIN member m ON m."userId" = u.id AND m."organizationId" = ${org}
		WHERE s.id = ${sid} AND s."userId" = ${sub}`;
	// This way round, a date that is none is refused.
	if (!(row && row.until.getTime() > Date.now()))
		throw new Refused(401, "sign_in_required");
	if (isBanned(row)) throw new Refused(403, "user_banned");
	return row.role === null ? undefined : roles(row.role);
});

export const ownsPlatform = Effect.fnUntraced(function* (sql: Sql, who: Who) {
	const held = yield* rolesIn(
		sql,
		who,
		sql`(SELECT org_id FROM auth_platform)`,
	);
	return held?.includes("owner") === true;
});
/** Platform authority is membership of the pinned org with the `owner` role. A
 * read asks this in its `SNAPSHOT`. A change asks `ownerWithLocks` (`orgs.ts`):
 * without its lock somebody demoted before the commit still gets it through. */
export const requirePlatformOwner = Effect.fnUntraced(function* (
	sql: Sql,
	who: Who,
) {
	// Not on a database that was restored under this service: its roles are
	// the backup's. Read here, inside the route's turn.
	yield* instanceId(sql);
	if (!(yield* ownsPlatform(sql, who)))
		throw new Refused(403, "platform_owner_required");
	return who.sub;
});
/** The app that asks, or a refusal: its client was replaced, or it is switched off.
 * The one place that decides either, asked in the transaction of the answer by every
 * route with `caller: "app"` but signing out, which must always work. `main.ts` has
 * looked before that, to know who asks: by now that is old. `lock` it to change
 * something, so that whoever replaces the client or switches it off waits, or is waited
 * for; `KEY SHARE` holds off a replacement alone. */
export const callingApp = Effect.fnUntraced(function* (
	sql: Sql,
	clientId: string,
	lock?: "KEY SHARE" | "NO KEY UPDATE",
) {
	const [app] = yield* sql<{
		app: string;
		client_id: string;
		version: number;
		app_sessions: boolean;
		sign_out: string;
		off: boolean;
	}>`
		SELECT app, client_id, version, app_sessions, sign_out, off_at IS NOT NULL AS off
		FROM auth_app WHERE client_id = ${clientId} ${sql.literal(lock ? `FOR ${lock}` : "")}`;
	if (!app) throw noMachine();
	if (app.off) throw new Refused(403, "app_off");
	return app;
});
/** Refuses whoever does not run an org, by what they hold there. The same for an
 * org that is not there. */
export const requireOrgAdmin = (held?: readonly string[]) => {
	if (!held?.some((role) => role === "owner" || role === "admin"))
		throw new Refused(403, "org_admin_required");
	return held;
};
/** Who may look at how an org is run: its owners and admins, and platform
 * owners. For a read, in its `SNAPSHOT`: these are two questions. A change may ask
 * it only while it holds the locks of both, as `ownerOrAdmin` (`orgs.ts`) does. */
export const requireOrgReader = Effect.fnUntraced(function* (
	sql: Sql,
	who: Who,
	org: string,
) {
	if (!(yield* ownsPlatform(sql, who)))
		requireOrgAdmin(yield* rolesIn(sql, who, org));
});
export const existingOrg = Effect.fnUntraced(function* (
	sql: Sql,
	org: unknown,
) {
	if (typeof org !== "string" || !ORG.test(org))
		throw new Refused(400, "invalid_org");
	const [row] = yield* sql`SELECT 1 FROM organization WHERE id = ${org}`;
	if (!row) throw new Refused(404, "unknown_org");
	return org;
});
