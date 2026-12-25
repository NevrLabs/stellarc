import { expect, test } from "bun:test";
import { inRequest, requestScoped } from "./request-scoped";

// One test: `inRequest` switches the module over for good, as in a Worker.
test("one shared client until requests are scoped, then one per request", async () => {
	let made = 0;
	const client = requestScoped(() => {
		const id = ++made;
		return Object.assign((n: number) => id * 100 + n, {
			connect() {
				return this === undefined ? "unbound" : id;
			},
		});
	});
	expect([client(1), client(2), client.connect()]).toEqual([101, 102, 1]);
	expect("connect" in client).toBe(true);
	expect(typeof client).toBe("function");
	expect(typeof requestScoped(() => ({ connect() {} }))).toBe("object");

	const request = () =>
		inRequest(async () => {
			const before = client.connect();
			await new Promise((resolve) => setTimeout(resolve, 1));
			expect(client.connect()).toBe(before);
			return before;
		});
	const ids = await Promise.all([request(), request()]);
	expect(new Set([1, ...ids]).size).toBe(3);
	// Outside any request, never another request's client.
	expect(client.connect()).not.toBe(client.connect());
});
