// workerd entry for stellarc-auth. Same app factory as main.ts; the
// platform terminates the public origin, so the Bun loopback host->origin
// re-pin reduces to the same host check.
//
// The app graph is imported dynamically inside the request phase (module
// scope of the dependency graph does I/O workerd forbids in global scope;
// deferred evaluation makes it ordinary request-phase work). The first
// request pays evaluation + boot; later requests reuse the memoized app.
//
// Database: pg connects through the HYPERDRIVE binding when the direct
// URL is absent (Cloudflare) and straight over TCP otherwise (selfhost).
//
// The memoized app keeps its in-memory state; its database clients are
// per request (see request-scoped.ts).
import { inRequest } from "../../../packages/core-auth/src/request-scoped";

type AppEnv = Record<string, string | undefined>;

const required = (env: AppEnv, key: string): string => {
	const value = env[key];
	if (typeof value !== "string" || value.length === 0)
		throw new Error(`Missing ${key}`);
	return value;
};

let boot:
	| Promise<{
			handler: (request: Request) => Promise<Response>;
			configured: URL;
	  }>
	| undefined;

const init = (raw: AppEnv) => {
	const env: AppEnv = { ...raw };
	const hyperdrive = (raw as { HYPERDRIVE?: { connectionString?: string } })
		.HYPERDRIVE;
	env.STELLARC_AUTH_DATABASE_URL ??= hyperdrive?.connectionString;
	boot ??= import("./main")
		.then(async ({ stellarcAuthApp }) => {
			const app = await stellarcAuthApp(env);
			return {
				handler: app.handler,
				configured: new URL(required(env, "STELLARC_AUTH_ORIGIN")),
			};
		})
		.catch((error) => {
			// A failed boot is retried by the next request, not remembered.
			boot = undefined;
			throw error;
		});
	return boot;
};

export default {
	fetch(
		request: Request,
		env: AppEnv,
		ctx: { waitUntil(promise: Promise<unknown>): void },
	): Promise<Response> {
		return inRequest(async () => {
			const booting = init(env);
			// Other requests may be waiting on this boot: finish it even if
			// this client disconnects.
			ctx.waitUntil(booting.catch(() => {}));
			const { handler, configured } = await booting;
			// wrangler dev rewrites Host to localhost; production keeps the pin.
			const unpin = env["STELLARC_AUTH_DEV_UNPIN_HOST"] === "1";
			if (!unpin && request.headers.get("host") !== configured.host)
				return new Response("wrong host", { status: 400 });
			const url = new URL(request.url);
			return handler(
				new Request(configured.origin + url.pathname + url.search, request),
			);
		});
	},
};
