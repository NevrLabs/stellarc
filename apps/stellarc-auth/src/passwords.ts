import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { Effect } from "effect";
import { type Area, Refused, rolesIn, SECURITY } from "./area";
import { audit } from "./audit";
import { managed, run } from "./db";
import {
	checkNewPassword,
	hashPassword,
	MAX_PASSWORD,
	passwordAlert,
	typed,
	verifyHash,
} from "./password-rule";
import { credentialOf, setPassword, tokenHash } from "./password-store";
import { endSessions } from "./sessions";
import {
	escapeHtml,
	htmlPage,
	newPasswordFields,
	newPasswordPage,
} from "./sign-in";
import { deviceCookie } from "./signin-throttle";

/** Somebody's own password: another one while they are signed in, or in the place of a
 * temporary one. */
export const area: Area = {
	// Its tables are in `password-store.ts`.
	restore: {},
	events: {
		"password.change": {
			says: "Someone changed their own password",
			to: "platform",
		},
		"password.new": {
			says: "Someone chose a password in the place of a temporary one",
			to: "platform",
		},
		"password.deny": {
			says: "Someone could not set another password",
			to: "platform",
		},
	},
	routes: ({ apps, passwords, secrets, sql }) => [
		{
			// Nothing in it is about whoever asks, so a link from anywhere may lead here.
			method: "GET",
			path: "/v1/password",
			deny: "password.deny",
			caller: "public",
			answer: async () =>
				changePage((await apps.settings()).password_min_length),
		},
		{
			method: "POST",
			path: "/v1/password",
			deny: "password.deny",
			caller: "person",
			async answer({ context, form, who }) {
				context.subject = `user:${who.sub}`;
				const fields = await form();
				const set = await apps.settings();
				context.page = (error) => {
					const alert =
						error.reason === "wrong_current_password"
							? "That is not your current password."
							: error.reason === "no_password"
								? "Your account has no password to change."
								: passwordAlert(error);
					return alert
						? changePage(set.password_min_length, {
								status: error.status,
								alert,
							})
						: undefined;
				};
				const current = fields.get("current") ?? "";
				const password = chosen(fields);
				const person = await run(credentialOf(sql, { id: who.sub }));
				const from = person?.hash;
				if (!from) throw new Refused(400, "no_password");
				// Counted by itself: neither a stranger at the sign-in page nor whoever sits
				// at this browser can use up the tries of the other.
				const own = { subject: `user:${who.sub}`, device: "signed-in" };
				await passwords.tried(own, context, async (right) => {
					if (
						current.length > MAX_PASSWORD ||
						!(await verifyHash({ hash: from, password: current })) ||
						person.over
					)
						throw new Refused(403, "wrong_current_password");
					right();
				});
				if (typed(password) === typed(current))
					throw new Refused(400, "password_unchanged");
				await checkNewPassword(password, person.email, set);
				const hash = await passwords.hashed(() => hashPassword(password));
				const { sessions, changed_at } = await managed(
					sql,
					Effect.gen(function* () {
						// Whether they are signed in still. No org has an id of none.
						yield* rolesIn(sql, who, "");
						yield* setPassword(sql, who.sub, hash, { from });
						const actor = `user:${who.sub}`;
						const { sessions, renewals } = yield* endSessions(sql, who.sub, {
							actor,
							by: "self",
							why: "password_change",
							keep: [who.sid],
							renewals: true,
						});
						yield* audit(sql, actor, "password.change", actor, {
							sessions,
							renewals,
						});
						const [stamped] = yield* sql<{ changed_at: Date }>`
							SELECT changed_at FROM auth_password_state WHERE user_id = ${who.sub}`;
						return { sessions, changed_at: stamped.changed_at };
					}),
				);
				// This browser is known again at once: every cookie from before is worth
				// nothing now.
				const answer = htmlPage(
					"Password changed",
					`<h1>Your password is changed</h1>
<p>You are still signed in here. ${sessions === 0 ? "You were signed in nowhere else." : `Signed out elsewhere: ${sessions}.`}</p>`,
					200,
				);
				answer.headers.append(
					"set-cookie",
					deviceCookie(secrets, person.email, changed_at as Date),
				);
				return answer;
			},
		},
		{
			method: "POST",
			path: "/v1/password/new",
			deny: "password.deny",
			caller: "browser",
			async answer({ context, form }) {
				const fields = await form();
				const token = fields.get("token") ?? "";
				const query = fields.get("oauth_query") ?? "";
				const set = await apps.settings();
				context.page = (error) => {
					if (error.reason === "password_page_gone") return gonePage();
					const alert = passwordAlert(error);
					return alert
						? newPasswordPage(token, query, set.password_min_length, {
								status: error.status,
								alert,
							})
						: undefined;
				};
				// One that opens nothing costs no hash.
				const person = await run(credentialOf(sql, { token }));
				const from = person?.hash;
				if (!from) throw gone();
				context.subject = `user:${person.id}`;
				const password = chosen(fields);
				await checkNewPassword(password, person.email, set);
				const hash = await passwords.hashed(async () => {
					if (await verifyHash({ hash: from, password }))
						throw new Refused(400, "password_unchanged");
					return hashPassword(password);
				});
				await managed(
					sql,
					Effect.gen(function* () {
						// First, as everybody who changes a password does. Then the page: of two
						// posts of it the second finds it used.
						yield* sql`
							SELECT 1 FROM account WHERE "userId" = ${person.id} AND "providerId" = 'credential' FOR NO KEY UPDATE`;
						const [used] = yield* sql`
							DELETE FROM auth_password_token
							WHERE token_hash = ${tokenHash(token)} AND expires_at > clock_timestamp() RETURNING 1`;
						if (!used) throw gone();
						const [{ banned }] = yield* sql<{ banned: boolean | null }>`
							SELECT banned FROM "user" WHERE id = ${person.id}`;
						if (banned) throw new Refused(403, "sign_in_refused");
						yield* setPassword(sql, person.id, hash, { from });
						const actor = `user:${person.id}`;
						const { sessions, renewals } = yield* endSessions(sql, person.id, {
							actor,
							by: "self",
							why: "password_new",
							renewals: true,
						});
						yield* audit(sql, actor, "password.new", actor, {
							sessions,
							renewals,
						});
					}),
				);
				// The request that led to the sign-in is good for ten minutes, the page for
				// longer. Never a query that the issuer did not sign.
				return (await verifyOAuthQueryParams(query, secrets.signing))
					? new Response(null, {
							status: 303,
							headers: { ...SECURITY, location: `/v1/sign-in?${query}` },
						})
					: htmlPage(
							"Password set",
							`<h1>Your password is set</h1>
<p>Open the app you want to use, and sign in with it.</p>`,
							200,
						);
			},
		},
	],
};

/** The new password, typed the same twice. */
function chosen(fields: URLSearchParams) {
	const password = fields.get("password") ?? "";
	if (password !== fields.get("confirm"))
		throw new Refused(400, "password_mismatch");
	return password;
}

const gone = () => new Refused(410, "password_page_gone");
const gonePage = () =>
	htmlPage(
		"Page used",
		`<h1>This page does not work any more</h1>
<p>It was used already, or it is too old. Sign in again: with the temporary password you get a new one.</p>`,
		410,
	);

const changePage = (
	min: number,
	{ status = 200, alert = "" }: { status?: number; alert?: string } = {},
) =>
	htmlPage(
		"Change your password",
		`<h1>Change your password</h1>
<p>You stay signed in here, and are signed out everywhere else.</p>
${alert ? `<p role="alert">${escapeHtml(alert)}</p>\n` : ""}<form method="post" action="/v1/password">
<p><label>Current password <input type="password" name="current" autocomplete="current-password" required></label></p>
${newPasswordFields(min)}
<p><button type="submit">Change password</button></p>
</form>`,
		status,
	);
