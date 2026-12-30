import { createHash } from "node:crypto";

// For checks alone: no check asks the real list of stolen passwords. Whoever imports this
// answers for it from this machine; a process that a check starts gets it by `--preload`
// (`standInArgs`) and asks the one that started it.
const LIST = "api.pwnedpasswords.com";
const NAME = "BREACH_STAND_IN";

/** What the list says, and what it was asked: the first five characters of a SHA-1. */
export const breach = {
	stolen: new Set<string>(),
	/** Takes the question and never answers, or answers that it can't. */
	how: "well" as "well" | "silent" | "broken" | "garbled",
	asked: [] as string[],
};

let url = process.env[NAME];
if (!url) {
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 30,
		fetch(request) {
			const prefix = new URL(request.url).pathname.split("/").at(-1) ?? "";
			breach.asked.push(prefix);
			if (breach.how === "silent") return new Promise<Response>(() => {});
			if (breach.how === "broken") return new Response("no", { status: 500 });
			const lines = [...breach.stolen]
				.map((word) =>
					createHash("sha1").update(word).digest("hex").toUpperCase(),
				)
				.filter((sha) => sha.startsWith(prefix))
				.map((sha) =>
					breach.how === "garbled" ? `${sha.slice(5)}:` : `${sha.slice(5)}:7`,
				);
			// Padding, as the real one adds: a count of 0 is no match.
			return new Response([...lines, `${"0".repeat(35)}:0`].join("\r\n"), {
				headers: { "content-type": "text/plain" },
			});
		},
	});
	// It must not keep a check from ending.
	server.unref();
	url = `http://127.0.0.1:${server.port}`;
}
const standIn = url;

const real = globalThis.fetch;
globalThis.fetch = Object.assign(
	(input: string | URL | Request, init?: RequestInit) => {
		const asked = new URL(input instanceof Request ? input.url : input);
		return asked.host === LIST
			? real(new URL(asked.pathname, standIn), init)
			: real(input, init);
	},
	real,
);

/** For a `bun` that a check starts: what comes before its file, and its environment. */
export const standInArgs = ["--preload", import.meta.path];
export const standInEnv = { [NAME]: standIn };
