import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac } from "node:crypto";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { z } from "zod";
import {
	type Area,
	type Context,
	Refused,
	SECURITY,
	type Server,
	unready,
} from "./area";
import { run, type Sql, transaction } from "./db";
import { instanceId } from "./instance";
import { SESSION_COOKIE } from "./issuer";
import {
	hashPassword,
	isOldHash,
	MAX_PASSWORD,
	verifyHash,
} from "./password-rule";
import {
	type Credential,
	credentialOf,
	keptPassword,
	newToken,
} from "./password-store";
import type { Secrets } from "./secrets";
import { endSessions } from "./sessions";
import { deviceCookie, deviceOf } from "./signin-throttle";

/** What is kept of a browser's name for itself, in bytes. */
const MAX_DEVICE = 512;

/** The HTML spec's `input type=email` grammar, verbatim: what the sign-in
 * form itself accepts. */
const HTML_EMAIL =
	/^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
/** One sign-in email rule for the owner CLI and the sign-in page: at most
 * 254 bytes, as given (padding is refused, not trimmed), valid both to the
 * browser's form and to Better Auth's own check, lowercased as Better Auth
 * stores and looks it up. Anything else is null. */
export const signInEmail = (value: string) =>
	Buffer.byteLength(value) <= 254 &&
	HTML_EMAIL.test(value) &&
	z.email().safeParse(value).success
		? value.toLowerCase()
		: null;

export const escapeHtml = (text: string) =>
	text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** In the largest unit that says it exactly. */
const duration = (seconds: number) => {
	const [size, unit] = (
		[
			[86_400, "day"],
			[3600, "hour"],
			[60, "minute"],
			[1, "second"],
		] as const
	).find(([size]) => seconds % size === 0) ?? [1, "second"];
	const n = seconds / size;
	return `${n} ${unit}${n === 1 ? "" : "s"}`;
};
/** A page of the issuer's own. `main` is markup: escape what goes in it. */
export const htmlPage = (
	title: string,
	main: string,
	status: number,
	headers: Record<string, string> = {},
) =>
	new Response(
		`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)} · Stellarc</title></head>
<body><main>
${main}
</main></body>
</html>
`,
		{
			status,
			headers: {
				...SECURITY,
				...headers,
				"content-type": "text/html; charset=utf-8",
			},
		},
	);
/** The sign-in page. `query` is the signed authorize request it resumes;
 * `stay` is how long "Stay signed in" lasts, null for no box. */
const signInPage = (
	query: string,
	stay: number | null,
	status = 200,
	alert = "",
) =>
	htmlPage(
		"Sign in",
		`<h1>Sign in to Stellarc</h1>
${
	status === 401
		? '<p role="alert">Email or password is incorrect.</p>\n'
		: alert
			? `<p role="alert">${escapeHtml(alert)}</p>\n`
			: ""
}<form method="post" action="/v1/sign-in">
<input type="hidden" name="oauth_query" value="${escapeHtml(query)}">
<p><label>Email <input type="email" name="email" autocomplete="username" required></label></p>
<p><label>Password <input type="password" name="password" autocomplete="current-password" required></label></p>
${stay ? `<p><label><input type="checkbox" name="stay" value="1"> Stay signed in for ${duration(stay)}</label></p>\n` : ""}<p><button type="submit">Sign in</button></p>
</form>`,
		status,
		{
			// No form-action: the post-submit redirect goes to the App's
			// callback on another origin, which form-action would block.
			"content-security-policy":
				"default-src 'self'; frame-ancestors 'none'; base-uri 'none'",
		},
	);

/** Whoever has shown a temporary password chooses another one here. Nobody is signed in
 * by it. */
export const newPasswordPage = (
	token: string,
	query: string,
	min: number,
	{ status = 200, alert = "" }: { status?: number; alert?: string } = {},
) =>
	htmlPage(
		"Choose a new password",
		`<h1>Choose a new password</h1>
<p>The password you used is a temporary one. Choose your own, then sign in with it.</p>
${alert ? `<p role="alert">${escapeHtml(alert)}</p>\n` : ""}<form method="post" action="/v1/password/new">
<input type="hidden" name="token" value="${escapeHtml(token)}">
<input type="hidden" name="oauth_query" value="${escapeHtml(query)}">
${newPasswordFields(min)}
<p><button type="submit">Set password</button></p>
</form>`,
		status,
	);
/** Where somebody types a password of their own choice, twice. */
export const newPasswordFields = (min: number) =>
	`<p><label>New password, at least ${min} characters <input type="password" name="password" autocomplete="new-password" minlength="${min}" maxlength="${MAX_PASSWORD}" required></label></p>
<p><label>The same again <input type="password" name="confirm" autocomplete="new-password" required></label></p>`;

/** Attempts per key: at most `limit` in `windowMs`. Returns 0 and
 * records the attempt, or the seconds until one is allowed.
 * ponytail: per-process memory only. Not for passwords (`signin-throttle.ts`). */
export function signInWindow(
	limit = 10,
	windowMs = 15 * 60_000,
	maxKeys = 10_000,
) {
	const attempts = new Map<string, number[]>();
	return (key: string, now = Date.now()) => {
		const recent = (attempts.get(key) ?? []).filter(
			(at) => at >= now - windowMs,
		);
		attempts.set(key, recent);
		if (recent.length >= limit)
			return Math.max(1, Math.ceil((recent[0] + windowMs - now) / 1000));
		recent.push(now);
		if (attempts.size > maxKeys)
			attempts.delete(attempts.keys().next().value as string);
		return 0;
	};
}

/** A sign-in with a password: its "Stay signed in", and what became of it. */
type SigningIn = {
	stay: boolean;
	/** The length its session was given, and that session's token. */
	seconds: number;
	token: string;
	/** The password was right and is a temporary one, so there is no session. */
	mustChange: boolean;
};
const signingInAs = new AsyncLocalStorage<SigningIn>();
/** Test seam: after Better Auth wrote the session and before its last look; before the
 * page of a temporary password is made. */
export let beforeSettle: (() => Promise<void>) | undefined;
export const setBeforeSettle = (seam: (() => Promise<void>) | undefined) => {
	beforeSettle = seam;
};
/** How long the session being created lasts, or null when there is to be none: with a
 * password that has to be changed first. One whose time is over gets what a wrong one
 * does. Whoever signs in by other means is not asked. */
export async function newSession(
	sql: Sql,
	apps: Server["apps"],
	{ userId, token }: { userId: string; token: string },
) {
	const set = await apps.settings();
	const chosen = signingInAs.getStore();
	if (!chosen) return set.session_seconds;
	const person = await run(credentialOf(sql, { id: userId }));
	if (person?.must_change) {
		chosen.mustChange = !person.over;
		return null;
	}
	const seconds =
		(chosen.stay && set.stay_signed_in_seconds) || set.session_seconds;
	Object.assign(chosen, { seconds, token });
	return seconds;
}

/** After a sign-in with a password. The session is there, but the password was looked up
 * before it: somebody who changed it meanwhile has ended the sessions they saw, and may
 * not have seen this one. So it stays only while the password is still the same one. */
async function settle(
	sql: Sql,
	{ id, hash }: Credential & { hash: string },
	password: string,
	token: string,
) {
	// The database was not restored meanwhile: the gate was read before the
	// password was checked, and this session would be one made on the backup.
	if (
		!(await run(instanceId(sql)).then(
			() => true,
			() => false,
		))
	) {
		const [session] = await run(
			sql<{ id: string }>`SELECT id FROM session WHERE token = ${token}`,
		);
		if (session)
			await transaction(
				sql,
				endSessions(sql, id, {
					actor: `user:${id}`,
					by: "system",
					why: "restored",
					only: session.id,
					renewals: false,
				}),
			);
		throw new Refused(503, "unavailable");
	}
	let kept = hash;
	let upgrade = isOldHash(hash) ? await hashPassword(password) : undefined;
	for (;;) {
		const now = await transaction(sql, keptPassword(sql, id, kept, upgrade));
		if (now && (now === kept || now === upgrade)) return;
		// Another sign-in of theirs may have stored the same one in the newer format.
		if (!now || !(await verifyHash({ hash: now, password }))) break;
		kept = now;
		upgrade = undefined;
	}
	const [session] = await run(
		sql<{ id: string }>`SELECT id FROM session WHERE token = ${token}`,
	);
	if (session)
		await transaction(
			sql,
			endSessions(sql, id, {
				actor: `user:${id}`,
				by: "system",
				why: "password_change",
				only: session.id,
				renewals: false,
			}),
		);
	throw new Refused(409, "password_changed");
}

/** What stands for an address without an account in the audit trail: the same one
 * each time, and nothing that a reader can turn back or guess at without the
 * issuer's secret. Its key is made for this alone, so it equals nothing else
 * that comes from the secret. */
export const emailTag = (secrets: Pick<Secrets, "stableKey">, email: string) =>
	createHmac("sha256", secrets.stableKey("email tag"))
		.update(email)
		.digest("hex")
		.slice(0, 32);

/** The body of the trigger that records a session, as `migrations/` has it. */
const signedInBody = `
BEGIN
	INSERT INTO public.auth_audit(actor, kind, subject, detail)
	VALUES ('user:' || NEW."userId", 'signin.ok', 'user:' || NEW."userId", jsonb_build_object(
		'session', NEW.id, 'expires_at', floor(extract(epoch FROM NEW."expiresAt"))::bigint));
	RETURN NULL;
END `;

/** The sign-in page and what it posts, and the record of every session. */
export const area: Area = {
	restore: {},
	events: {
		"signin.ok": { says: "Someone signed in", to: "platform" },
		"signin.deny": { says: "Someone could not sign in", to: "platform" },
	},
	// pg_trigger.tgtype 5 = row (1) + insert (4), after, no WHEN or column filter.
	async assertReady(sql) {
		const [sessions] = await run(sql`
			SELECT EXISTS (
				SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
				WHERE t.tgrelid = to_regclass('session') AND t.tgname = 'session_signed_in'
					AND t.tgenabled = 'A' AND t.tgfoid = to_regprocedure('session_signed_in()')
					AND t.tgtype = 5 AND t.tgattr = ''::int2vector AND t.tgqual IS NULL
					AND t.tgdeferrable AND t.tginitdeferred
					AND p.prolang = (SELECT oid FROM pg_language WHERE lanname = 'plpgsql') AND p.prosrc = ${signedInBody}
					AND NOT p.prosecdef AND p.proconfig = ARRAY['search_path=pg_catalog']
			) AS ready`);
		if (!sessions?.ready) throw unready("sign-in");
	},
	routes({ apps, issuer, passwords, secrets, sql }) {
		/** Who a refused sign-in is about, never by address. It works out and asks
		 * as much whether there is an account or not: Better Auth has looked for the
		 * password of a user it found, so this looks when there is none. After a
		 * password that Better Auth never saw, nobody looks for the account. */
		async function attempted(email: string | null, password: string) {
			if (!email) return "email:invalid";
			const tag = emailTag(secrets, email);
			if (password.length > MAX_PASSWORD) return `email:${tag}`;
			const [user] = await run(
				sql<{ id: string }>`SELECT id FROM "user" WHERE email = ${email}`,
			);
			if (user) return `user:${user.id}`;
			await run(sql`SELECT 1 FROM account WHERE "userId" = ${tag} LIMIT 1`);
			return `email:${tag}`;
		}
		/** The signed authorize request the sign-in page resumes, or 400. */
		async function signedQuery(query: string) {
			if (!(await verifyOAuthQueryParams(query, secrets.signing)))
				throw new Refused(400, "invalid_request");
			return query;
		}
		/** Email and password sign-in for the signed authorize request it
		 * resumes. Only these three fields reach Better Auth, whose JSON reply is
		 * never forwarded: the browser gets the session cookie and a redirect to
		 * the authorize result. Malformed input never reaches it; the concurrency
		 * cap and the count of tries come before the password hash,
		 * which runs here, in the request, outside any transaction. `device` is
		 * kept with the session, for the list of where somebody is signed in. A temporary
		 * password signs nobody in: the answer is a page that asks for another one. */
		async function signIn(
			form: URLSearchParams,
			query: string,
			context: Context,
			device: string,
			request: Request,
		) {
			const email = signInEmail(form.get("email") ?? "");
			const password = form.get("password") ?? "";
			if (!email || password.length > MAX_PASSWORD)
				throw new Refused(401, "invalid_credentials");
			// Not on a database that was restored under this service.
			await run(instanceId(sql)).catch(() => {
				throw new Refused(503, "unavailable");
			});
			const chosen: SigningIn = {
				stay: form.get("stay") === "1",
				seconds: 0,
				token: "",
				mustChange: false,
			};
			// `oauth_query` is read by the provider's hook, not typed on the route.
			const body = { email, password, oauth_query: query };
			// Before Better Auth looks it up, so that a change since then shows. It says
			// too when the password last changed, which the browser's cookie is signed for.
			const before = await run(credentialOf(sql, { email }));
			const bucket = {
				subject: `email:${emailTag(secrets, email)}`,
				device: deviceOf(request, secrets, email, before?.changed_at),
			};
			const result = await passwords.tried(bucket, context, async (right) => {
				const answer = await signingInAs
					.run(chosen, () =>
						issuer.auth.api.signInEmail({
							body,
							headers: new Headers({
								accept: "application/json",
								"user-agent": device,
							}),
							asResponse: true,
						}),
					)
					// An expired ban is lifted by a write of its end, which the runtime role
					// cannot make: refuse it like an active ban. So is a ban that came after
					// Better Auth asked for one: the database takes no session then (`users.ts`).
					.catch(async (error: unknown) => {
						const [banned] = await run(sql`
							SELECT 1 FROM "user" WHERE email = ${email} AND banned`);
						if (banned) throw new Refused(403, "sign_in_refused");
						throw error;
					});
				// Nobody who is banned gets here: Better Auth asks that first.
				if (chosen.mustChange && before?.hash) {
					const { id, hash } = before;
					// Not on a database restored since the password was checked.
					await run(instanceId(sql)).catch(() => {
						throw new Refused(503, "unavailable");
					});
					await beforeSettle?.();
					const token = await transaction(sql, newToken(sql, id, hash));
					right();
					const { password_min_length } = await apps.settings();
					return newPasswordPage(token, query, password_min_length);
				}
				if (answer.status === 401)
					throw new Refused(401, "invalid_credentials");
				if (answer.status === 403) throw new Refused(403, "sign_in_refused");
				if (answer.ok) {
					if (!before?.hash || !chosen.token)
						throw new Error("Signed in without a password");
					// Test seam: the moment between the session and its last look.
					await beforeSettle?.();
					await settle(
						sql,
						{ ...before, hash: before.hash },
						password,
						chosen.token,
					);
					right();
				}
				return answer;
			});
			if (chosen.mustChange) return result;
			const next = (result.ok ? await result.json() : null) as {
				redirect?: unknown;
				url?: unknown;
			} | null;
			if (next?.redirect !== true || typeof next.url !== "string")
				throw new Error("Sign-in did not resume the authorize request");
			const response = new Response(null, {
				status: 303,
				headers: { ...SECURITY, location: next.url },
			});
			// Better Auth always writes its one configured length; the session
			// cookie must end with the session row.
			let dated = false;
			for (const cookie of result.headers.getSetCookie()) {
				const mine = cookie.startsWith(`${SESSION_COOKIE}=`);
				const line = mine
					? cookie.replace(/; Max-Age=\d+/i, `; Max-Age=${chosen.seconds}`)
					: cookie;
				dated ||= mine && chosen.seconds > 0 && /; Max-Age=/i.test(cookie);
				response.headers.append("set-cookie", line);
			}
			if (!dated) throw new Error("Sign-in set no session cookie to date");
			response.headers.append(
				"set-cookie",
				deviceCookie(secrets, email, before?.changed_at),
			);
			return response;
		}
		const page = async (query: string, status = 200, alert = "") =>
			signInPage(
				query,
				(await apps.settings()).stay_signed_in_seconds,
				status,
				alert,
			);
		/** What a person reads of a 429 or a 409, as a page. A browser asks for one;
		 * anything else, the checks included, gets the JSON. */
		const said = (error: Refused) =>
			String(
				(error as { detail?: { message?: unknown } }).detail?.message ?? "",
			) ||
			(error.status === 409
				? "The password changed meanwhile. Sign in again with the new one."
				: "Too many tries at once. Wait a moment and try again.");
		/** The page keeps what the JSON answer would have said about waiting. */
		const withRetryAfter = async (
			answer: Response | Promise<Response>,
			error: Refused,
		) => {
			const page = await answer;
			const seconds = (error as { detail?: { retry_after?: unknown } }).detail
				?.retry_after;
			if (typeof seconds !== "number") return page;
			const headers = new Headers(page.headers);
			headers.set("retry-after", String(seconds));
			return new Response(page.body, { status: page.status, headers });
		};
		return [
			{
				method: "GET",
				path: "/v1/sign-in",
				deny: "signin.deny",
				caller: "browser",
				answer: async ({ request }) =>
					page(await signedQuery(new URL(request.url).search.slice(1))),
			},
			{
				method: "POST",
				path: "/v1/sign-in",
				deny: "signin.deny",
				caller: "browser",
				async answer({ context, form, request }) {
					const fields = await form();
					const query = fields.get("oauth_query") ?? "";
					if (!query) throw new Refused(400, "oauth_query_required");
					// A wrong password gets the page again, still resuming the request.
					context.page = (error) =>
						error.reason === "invalid_credentials"
							? page(query, 401)
							: error.status === 429 || error.status === 409
								? request.headers.get("accept")?.includes("text/html")
									? withRetryAfter(
											page(query, error.status, said(error)),
											error,
										)
									: undefined
								: undefined;
					await signedQuery(query);
					// Never a reason to refuse: what is not plain text is replaced.
					const device = (request.headers.get("user-agent") ?? "")
						.replace(/[^\x20-\x7e]/g, "?")
						.slice(0, MAX_DEVICE);
					return await signIn(fields, query, context, device, request).catch(
						async (error: unknown) => {
							// Only what is recorded is worth a question.
							if (error instanceof Refused && error.status !== 429)
								context.subject = await attempted(
									signInEmail(fields.get("email") ?? ""),
									fields.get("password") ?? "",
								);
							throw error;
						},
					);
				},
			},
		];
	},
};
