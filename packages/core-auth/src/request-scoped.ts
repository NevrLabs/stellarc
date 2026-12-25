import { AsyncLocalStorage } from "node:async_hooks";

/** Database clients that follow the request on Workers. workerd ties a socket
 * to the request that opened it, so a client kept across requests fails as
 * soon as another one uses it. Under Bun nothing calls `inRequest`, and each
 * client is the usual single long-lived instance. */
const requests = new AsyncLocalStorage<Map<object, object>>();
let perRequest = false;

/** Worker entry only: clients used inside `run` belong to this request.
 * They need no closing; the platform drops them when the request ends. */
export function inRequest<T>(run: () => T): T {
	perRequest = true;
	return requests.run(new Map(), run);
}

/** Stands in for the client `make` returns, resolved again on every use. */
export function requestScoped<T extends object>(make: () => T): T {
	let shared: T | undefined;
	const current = (): T => {
		if (!perRequest) {
			shared ??= make();
			return shared;
		}
		// No store (a stream callback can lose it): a fresh client is slower
		// but correct, where another request's client would fail.
		const clients = requests.getStore();
		const found = clients?.get(make) as T | undefined;
		if (found) return found;
		const client = make();
		clients?.set(make, client);
		return client;
	};
	// Callable only if the client is: Kysely calls a pool that is a function.
	const target = typeof current() === "function" ? () => {} : {};
	return new Proxy(target as T, {
		apply: (_, self, args) =>
			Reflect.apply(current() as unknown as () => unknown, self, args),
		get: (_, key) => {
			const client = current();
			const value = Reflect.get(client, key, client);
			return typeof value === "function" ? value.bind(client) : value;
		},
		// Better Auth recognises a pg Pool by `"connect" in database`.
		has: (_, key) => Reflect.has(current(), key),
	});
}
