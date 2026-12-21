// workerd entry for stellarc-gateway (toolgw + llmgw). Same app factory as
// main.ts; the platform terminates the public origin, so the Bun loopback
// host->origin re-pin reduces to the same host check.
//
// The app graph is imported dynamically inside the request phase: parts of
// the dependency graph do module-scope I/O that workerd forbids in global
// scope, and deferring evaluation makes it ordinary request-phase work.
// The first request pays evaluation + boot; later requests reuse the
// memoized app (per isolate).
//
// Database: pg connects through the HYPERDRIVE binding when the direct
// URL is absent (Cloudflare) and straight over TCP otherwise (selfhost).
type AppEnv = Record<string, string | undefined>;

const required = (env: AppEnv, key: string): string => {
	const value = env[key];
	if (typeof value !== "string" || value.length === 0)
		throw new Error(`Missing ${key}`);
	return value;
};

let boot: Promise<{
	handler: (request: Request) => Promise<Response>;
	configured: URL;
}> | undefined;

const init = (raw: AppEnv) => {
	const env: AppEnv = { ...raw };
	const hyperdrive = (raw as { HYPERDRIVE?: { connectionString?: string } })
		.HYPERDRIVE;
	env.GATEWAY_DATABASE_URL ??= hyperdrive?.connectionString;
	return (boot ??= import("./main").then(async ({ gatewayApp }) => {
		const app = await gatewayApp(env);
		return {
			handler: app.handler,
			configured: new URL(required(env, "GATEWAY_ORIGIN")),
		};
	}));
};

export default {
	async fetch(request: Request, env: AppEnv): Promise<Response> {
		// TEMP diagnostics — surface boot AND handler rejections as response
		// bodies until production is clean; then revert this hunk.
		let booted: Awaited<ReturnType<typeof init>>;
		try {
			booted = await init(env);
		} catch (e) {
			const err = e as Error;
			return new Response(`boot failed: ${err.message}\n${err.stack ?? ""}`, {
				status: 503,
				headers: { "content-type": "text/plain" },
			});
		}
		const { handler, configured } = booted;
		// wrangler dev rewrites Host to localhost; production keeps the pin.
		const unpin = env["GATEWAY_DEV_UNPIN_HOST"] === "1";
		if (!unpin && request.headers.get("host") !== configured.host)
			return new Response("wrong host", { status: 400 });
		const url = new URL(request.url);
		try {
			return await handler(
				new Request(configured.origin + url.pathname + url.search, request),
			);
		} catch (e) {
			const err = e as Error;
			return new Response(`handler failed: ${err.message}\n${err.stack ?? ""}`, {
				status: 503,
				headers: { "content-type": "text/plain" },
			});
		}
	},
};
