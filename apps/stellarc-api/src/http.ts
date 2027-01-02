import { Effect, Layer, type Scope } from "effect";
import {
	HttpRouter,
	HttpServer,
	HttpServerRequest,
	HttpServerResponse,
} from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import type { Sql } from "postgres";
import { FoundationApi } from "../../../packages/contracts/src/api";
import type { Authorize, Principals } from "../../../packages/domain/src/authz";
import type { ShapeEngine } from "../../../packages/sync/src/index";
import { errorResponse, refused } from "./errors";
import { trackerRoutes } from "./tracker";

// Shared by the foundation and fixture handlers so every request — including
// the test-only mutation routes — carries a server span in one trace.
// Receives the inner application as an Effect yielding the response, per
// HttpRouter.toWebHandler's middleware contract.
export const requestTelemetry = <
	E,
	R extends HttpServerRequest.HttpServerRequest | Scope.Scope,
>(
	httpApp: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
): Effect.Effect<
	HttpServerResponse.HttpServerResponse,
	E,
	R | HttpServerRequest.HttpServerRequest
> =>
	Effect.fn("stellarc.http.request")(function* () {
		const request = yield* HttpServerRequest.HttpServerRequest;
		const pathname = new URL(request.url, "http://localhost").pathname;
		// A malformed escape is no org, and must not fail the request here.
		const orgMatch = /^\/orgs\/((?:[^/%]|%[0-7][0-9A-Fa-f])+)\//.exec(pathname);
		const shape = /^\/orgs\/[^/]+\/v1\/shape$/.test(pathname);
		yield* Effect.annotateCurrentSpan({
			"http.route": shape
				? "/orgs/:org/v1/shape"
				: pathname === "/health"
					? "/health"
					: "unmatched",
			"http.request.method": request.method,
			...(orgMatch ? { "stellarc.org": decodeURIComponent(orgMatch[1]) } : {}),
		});
		const response = yield* httpApp;
		yield* Effect.annotateCurrentSpan(
			"http.response.status_code",
			response.status,
		);
		// Success responses carry the authenticated principal in a dedicated
		// header; denied requests never receive it, so denied spans record
		// error.type without any principal attribute (fail-closed telemetry).
		const principal = (response.headers as Record<string, string>)[
			"x-stellarc-principal"
		];
		if (response.status < 400 && principal)
			yield* Effect.annotateCurrentSpan({
				"stellarc.principal.kind": "actor",
				"stellarc.principal.id": principal,
			});
		const errorTypes: Record<number, string> = {
			400: "BadRequest",
			401: "Unauthenticated",
			403: "Forbidden",
			404: "NotFound",
			409: "Conflict",
			413: "TooLarge",
			429: "TooManyRequests",
			500: "InternalError",
			503: "Unavailable",
		};
		if (response.status >= 400)
			yield* Effect.annotateCurrentSpan(
				"error.type",
				errorTypes[response.status] ?? "InternalError",
			);
		return response;
	})();

export function foundationHandler(
	sql: Sql,
	engine: ShapeEngine,
	authorize: Authorize,
	healthQuery?: Effect.Effect<unknown, unknown>,
	telemetry: Layer.Layer<never> = Layer.empty,
	// Share one memo map across every build of `telemetry` (handler + fixture
	// server runtime): OTel metric readers reject a second MeterProvider bind.
	memoMap?: Layer.MemoMap,
	// Without it nobody learns who is in an org.
	principals: Principals = () => "unavailable",
) {
	const group = HttpApiBuilder.group(FoundationApi, "foundation", (handlers) =>
		handlers
			.handleRaw("health", () =>
				(healthQuery ?? Effect.tryPromise(() => sql`SELECT 1`)).pipe(
					Effect.as(HttpServerResponse.jsonUnsafe({ status: "ok" })),
					Effect.catch((error) => Effect.succeed(errorResponse(error))),
					// A database that hangs is as good as none.
					Effect.timeoutOrElse({
						duration: "3 seconds",
						orElse: () => Effect.succeed(refused("unavailable")),
					}),
				),
			)
			.handleRaw("shape", ({ params, request }) =>
				Effect.gen(function* () {
					// The signal is the request's own: a caller that leaves stops
					// waiting on the issuer.
					const decide = Effect.tryPromise({
						try: async (signal) =>
							authorize(params.org, request.headers, "shape:read", signal),
						catch: (cause) => cause,
					});
					const decision = yield* decide;
					if (typeof decision === "string" && decision !== "ok")
						return refused(decision);
					const principal = decision === "ok" ? "" : decision.principal;
					const ended = decision === "ok" ? undefined : decision.ended;
					const response = yield* engine
						.shapeEffect(
							params.org,
							new URL(request.url, "http://localhost"),
							ended,
							decision === "ok" ? undefined : decision,
						)
						.pipe(
							Effect.catch((error) =>
								ended?.aborted ? Effect.succeed(null) : Effect.fail(error),
							),
						);
					// Signed out while this read was waiting.
					if (!response) return refused("unauthenticated");
					// Asked again: a live read can wait 20 s for its data.
					const resumed = yield* decide;
					if (typeof resumed === "string" && resumed !== "ok")
						return refused(resumed);
					if (response.status === 204)
						return HttpServerResponse.empty({
							status: 204,
							headers: principalHeaders(
								Object.fromEntries(response.headers),
								principal,
							),
						});
					const body = yield* Effect.tryPromise(() => response.text());
					// Pass the engine payload through unmodified: the engine already
					// declared application/json (§3) and must not be re-encoded into a
					// text response whose content type depends on header precedence.
					return HttpServerResponse.raw(body, {
						status: response.status,
						headers: principalHeaders(
							Object.fromEntries(response.headers),
							principal,
						),
					});
				}).pipe(Effect.catch((error) => Effect.succeed(errorResponse(error)))),
			),
	);
	const apiRoutes = HttpApiBuilder.layer(FoundationApi).pipe(
		Layer.provide(group),
	);
	return HttpRouter.toWebHandler(
		Layer.mergeAll(apiRoutes, trackerRoutes(sql, authorize, principals)).pipe(
			Layer.provide(HttpServer.layerServices),
			// provideMerge, not provide: the telemetry services (Tracer, Logger,
			// metrics) must remain in the final context — the request middleware's
			// spans/reads resolve from the built layer context, so `provide`
			// (private deps) would leave them on the no-op native tracer.
			Layer.provideMerge(telemetry),
		),
		{
			memoMap,
			middleware: requestTelemetry,
		},
	);
}

const principalHeaders = (
	headers: Record<string, string>,
	principal: string,
): Record<string, string> =>
	principal ? { ...headers, "x-stellarc-principal": principal } : headers;
