import {
	createHash,
	createHmac,
	hkdfSync,
	randomBytes,
	timingSafeEqual,
} from "node:crypto";
import type {
	BrowserSession,
	IssuerTokenConfig,
	issuerTokens,
} from "../../../packages/core-auth/src/issuer-tokens";
import { Denied } from "../../../packages/core-auth/src/store";
import type { AuthzRefusal } from "../../../packages/domain/src/authz";

/** Signing in from a browser (ADR 0021). The browser holds a session key in a
 * signed cookie its pages cannot read; Stellarc Auth answers for the key. */

const SESSION = "__Host-stellarc";
const ATTEMPT = /^__Host-stellarc-try-[A-Za-z0-9_-]{16}$/;
const ATTEMPT_SECONDS = 600;
const MAX_ATTEMPTS = 4;
const MAX_RETURN = 1024;
const STILL_SIGNED_IN =
	"You may still be signed in. Try again, or clear this site's data and Stellarc Auth's on a shared computer.";
const APP_ONLY = "You are still signed in to Stellarc Auth.";

type Headers_ = Readonly<Record<string, string | undefined>>;
type Kind = "session" | "attempt";

/** `KERNEL_ORIGIN`: the one address browsers use. Unset, nobody signs in from
 * a browser. */
export function browserOrigin(value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	const url = URL.canParse(value) ? new URL(value) : undefined;
	if (url?.protocol !== "https:" || url.origin !== value)
		throw new Error("KERNEL_ORIGIN must be an exact https origin");
	return value;
}

const cookies = (header: string | undefined) =>
	(header ?? "").split(";").map((part) => {
		const at = part.indexOf("=");
		// Without a name it is nobody's, whatever its value looks like.
		if (at < 1) return ["", ""] as const;
		return [part.slice(0, at).trim(), part.slice(at + 1).trim()] as const;
	});

/** No other origin may read an answer to a request with the browser session
 * cookie, though these routes never accept it (ADR 0021 §3). */
export const withoutCors = async (
	request: Request,
	response: Promise<Response>,
) => {
	const res = await response;
	if (
		!res ||
		!cookies(request.headers.get("cookie") ?? undefined).some(
			([name]) => name === SESSION,
		)
	)
		return res;
	const headers = new Headers(res.headers);
	for (const name of [...headers.keys()])
		if (name.startsWith("access-control-")) headers.delete(name);
	return new Response(res.body, { status: res.status, headers });
};

const setCookie = (name: string, value: string, seconds: number) =>
	`${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${seconds}`;

export function browserSignIn(
	origin: string,
	config: IssuerTokenConfig,
	issuer: ReturnType<typeof issuerTokens>,
) {
	const host = new URL(origin).host;
	const callback = `${origin}/auth/callback`;
	// One key per kind, so that neither cookie can pass for the other.
	const key = (kind: Kind) =>
		Buffer.from(
			hkdfSync(
				"sha256",
				config.clientSecret,
				config.clientId,
				`stellarc ${kind} cookie`,
				32,
			),
		);
	const keys = { session: key("session"), attempt: key("attempt") };
	const mac = (kind: Kind, body: string) =>
		createHmac("sha256", keys[kind]).update(body).digest();
	const signed = (kind: Kind, body: string) =>
		`${body}.${mac(kind, body).toString("base64url")}`;
	const seal = (kind: Kind, end: number, fields: string[]) => {
		const body = Buffer.from(JSON.stringify([1, end, ...fields])).toString(
			"base64url",
		);
		return signed(kind, body);
	};
	/** The fields of a cookie this server signed and that has not ended. */
	const unseal = (kind: Kind, value: string) => {
		// The whole cookie as it was written: decoding its signature would
		// accept other spellings of it.
		const [body] = value.split(".");
		const given = Buffer.from(value);
		const right = Buffer.from(signed(kind, body));
		if (given.length !== right.length || !timingSafeEqual(given, right))
			return undefined;
		const [version, end, ...fields] = JSON.parse(
			Buffer.from(body, "base64url").toString(),
		) as [number, number, ...string[]];
		return version === 1 && end > Date.now() / 1000
			? { end, fields }
			: undefined;
	};

	/** Where to go after signing in: a page of this origin, or the start. */
	const returnPage = (value: string | null | undefined) => {
		if (
			!value ||
			value.length > MAX_RETURN ||
			!/^\/(?!\/)/.test(value) ||
			// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point
			/[\\\u0000-\u001f\u007f]/.test(value) ||
			!URL.canParse(value, origin)
		)
			return "/";
		const url = new URL(value, origin);
		const page = `${url.pathname}${url.search}${url.hash}`;
		let path: string;
		try {
			path = decodeURIComponent(url.pathname);
		} catch {
			return "/";
		}
		return url.origin !== origin ||
			page.length > MAX_RETURN ||
			// A proxy in front may decode a slash and then resolve `..`.
			/%(2f|5c)/i.test(url.pathname) ||
			/^\/+(auth|api)(\/|$)/i.test(path)
			? "/"
			: page;
	};

	const HEADERS = {
		"cache-control": "no-store",
		"referrer-policy": "no-referrer",
		"x-content-type-options": "nosniff",
		"content-security-policy":
			"default-src 'none'; base-uri 'none'; frame-ancestors 'none'",
	};
	const reply = (
		status: number,
		body: string | null,
		set: string[] = [],
		extra: Record<string, string> = {},
	) => {
		const headers = new Headers({ ...HEADERS, ...extra });
		for (const line of set) headers.append("set-cookie", line);
		return new Response(body, { status, headers });
	};
	const json = (status: number, body: unknown, set?: string[]) =>
		reply(status, JSON.stringify(body), set, {
			"content-type": "application/json",
		});
	const refuse = (status: number, error: string, message?: string) =>
		json(status, { error, ...(message ? { message } : {}) });
	/** Fixed text: nothing from the address is ever shown. */
	const page = (status: number, text: string, set?: string[]) =>
		reply(
			status,
			`<!doctype html><html lang="en"><meta charset="utf-8"><title>Sign in</title><p>${text}</p><p><a href="/auth/sign-in">Sign in</a></p></html>`,
			set,
			{ "content-type": "text/html; charset=utf-8" },
		);
	const go = (location: string, set: string[]) =>
		reply(303, null, set, { location });

	const isPageLoad = (headers: Headers) =>
		headers.get("sec-fetch-mode") === "navigate" &&
		headers.get("sec-fetch-dest") === "document";

	/** The session in a request's cookie: none, or a refusal, or whose it is.
	 * A cookie counts only from this origin's own pages, and never beside a
	 * bearer token; for what changes something, only with this `Origin` (§3). */
	const held = (
		headers: Headers_,
		changes: boolean,
	): (BrowserSession & { signOut: string }) | AuthzRefusal | undefined => {
		const found = cookies(headers.cookie).filter(([name]) => name === SESSION);
		if (!found.length) return undefined;
		if (
			headers.host !== host ||
			headers["sec-fetch-site"] !== "same-origin" ||
			(changes && headers.origin !== origin) ||
			headers.authorization !== undefined
		)
			return "forbidden";
		const cookie = found.length === 1 ? unseal("session", found[0][1]) : null;
		if (!cookie) return "unauthenticated";
		const [key, subject, signOut] = cookie.fields;
		return { key, subject, signOut };
	};

	function signIn(request: Request, url: URL) {
		const site = request.headers.get("sec-fetch-site");
		// Not as a picture, nor from another site: either could fill the
		// browser's cookie store and push the session out.
		if (
			!isPageLoad(request.headers) ||
			(site !== "same-origin" && site !== "none")
		)
			return refuse(403, "page_load_required");
		const now = Math.floor(Date.now() / 1000);
		const state = randomBytes(32).toString("base64url");
		const verifier = randomBytes(32).toString("base64url");
		const end = now + ATTEMPT_SECONDS;
		const older = cookies(request.headers.get("cookie") ?? undefined)
			.filter(([name]) => ATTEMPT.test(name))
			.map(([name, value]) => ({
				name,
				end: unseal("attempt", value)?.end ?? 0,
			}))
			// Newest first; browsers send the older of two first.
			.reverse()
			.sort((a, b) => b.end - a.end)
			.slice(MAX_ATTEMPTS - 1);
		const target = new URL("/api/auth/oauth2/authorize", config.origin);
		target.search = new URLSearchParams({
			response_type: "code",
			client_id: config.clientId,
			redirect_uri: callback,
			scope: "openid",
			state,
			code_challenge: createHash("sha256").update(verifier).digest("base64url"),
			code_challenge_method: "S256",
			resource: config.audience,
		}).toString();
		return go(target.href, [
			...older.map(({ name }) => setCookie(name, "", 0)),
			setCookie(
				`__Host-stellarc-try-${state.slice(0, 16)}`,
				seal("attempt", end, [
					state,
					verifier,
					returnPage(url.searchParams.get("return")),
				]),
				ATTEMPT_SECONDS,
			),
		]);
	}

	async function finish(request: Request, url: URL) {
		if (!isPageLoad(request.headers)) return refuse(403, "page_load_required");
		const state = url.searchParams.get("state") ?? "";
		const name = `__Host-stellarc-try-${state.slice(0, 16)}`;
		const failed = "Signing in did not work. Please try again.";
		if (!/^[A-Za-z0-9_-]{43}$/.test(state)) return page(400, failed);
		const found = cookies(request.headers.get("cookie") ?? undefined).filter(
			([given]) => given === name,
		);
		const attempt =
			found.length === 1 ? unseal("attempt", found[0][1]) : undefined;
		// Used up whatever happens next.
		const used = setCookie(name, "", 0);
		const [expected, verifier, back] = attempt?.fields ?? [];
		if (expected !== state) return page(400, failed, [used]);
		const code = url.searchParams.get("code");
		if (!code || code.length > 2048) return page(400, failed, [used]);
		try {
			const opened = await issuer.openSession(code, verifier, callback);
			const seconds = opened.expiresAt - Math.floor(Date.now() / 1000);
			if (seconds <= 0) return page(401, failed, [used]);
			return go(`${origin}${returnPage(back)}`, [
				used,
				setCookie(
					SESSION,
					seal("session", opened.expiresAt, [
						opened.key,
						opened.subject,
						opened.signOut,
					]),
					seconds,
				),
			]);
		} catch (error) {
			return error instanceof Denied && error.status !== 503
				? page(401, failed, [used])
				: page(503, "Signing in is not available right now.", [used]);
		}
	}

	async function who(request: Request) {
		const session = held(Object.fromEntries(request.headers), false);
		if (session === "forbidden") return refuse(403, "same_origin_required");
		if (!session || typeof session === "string")
			return refuse(401, "sign_in_required");
		try {
			return json(200, await issuer.person(session, request.signal));
		} catch (error) {
			return error instanceof Denied && error.status === 401
				? refuse(401, "sign_in_required")
				: refuse(503, "unavailable");
		}
	}

	async function signOut(request: Request) {
		if (
			request.headers.get("origin") !== origin ||
			request.headers.get("sec-fetch-site") !== "same-origin"
		)
			return refuse(403, "same_origin_required");
		const session = held(Object.fromEntries(request.headers), true);
		if (session === undefined) return json(200, { ended: "already" });
		if (session === "forbidden") return refuse(403, "same_origin_required");
		// A cookie this server cannot read may still have a session behind it.
		if (typeof session === "string")
			return refuse(401, "sign_out_unconfirmed", STILL_SIGNED_IN);
		try {
			const ended = await issuer.endSession(session);
			return json(
				200,
				{ ended, ...(session.signOut === "app" ? { message: APP_ONLY } : {}) },
				[setCookie(SESSION, "", 0)],
			);
		} catch {
			// The cookie stays: without it nobody could try again, and the next
			// "Sign in" would let the same person back in without a password.
			return refuse(503, "sign_out_unconfirmed", STILL_SIGNED_IN);
		}
	}

	const ROUTES: Record<
		string,
		[string, (request: Request, url: URL) => Response | Promise<Response>]
	> = {
		"/auth/sign-in": ["GET", signIn],
		"/auth/callback": ["GET", finish],
		"/auth/session": ["GET", who],
		"/auth/sign-out": ["POST", signOut],
	};
	return {
		held,
		/** Every `/auth` request. Never traced or logged: addresses here carry
		 * codes. */
		async handle(request: Request): Promise<Response> {
			const url = new URL(request.url);
			const route = Object.hasOwn(ROUTES, url.pathname)
				? ROUTES[url.pathname]
				: undefined;
			if (request.headers.get("host") !== host)
				return refuse(421, "wrong_host");
			if (!route) return refuse(404, "not_found");
			if (request.method !== route[0]) return refuse(405, "method_not_allowed");
			try {
				return await route[1](request, url);
			} catch {
				return refuse(503, "unavailable");
			}
		},
	};
}
