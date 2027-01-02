import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Where the server answers itself, whatever files there are. */
const SERVER = /^\/(api|auth|health|orgs|v1)(\/|$)/;

/** What a page may load. Its own scripts, and the ones written in it: those are
 * known from the build, so each is named by its hash and no other runs. Styles
 * are not held to that, because Base UI writes some while it runs. People's
 * pictures come from any server; everything else, the files of tickets too, from
 * this one. */
const policyOf = (html: string) => {
	const inline = html.matchAll(
		/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g,
	);
	const hashes = [...inline].map(
		([, code]) =>
			`'sha256-${createHash("sha256").update(code).digest("base64")}'`,
	);
	return [
		"default-src 'none'",
		["script-src 'self'", ...new Set(hashes)].join(" "),
		"style-src 'self' 'unsafe-inline'",
		"img-src 'self' https:",
		"font-src 'self'",
		"connect-src 'self'",
		"frame-ancestors 'none'",
		"base-uri 'none'",
		"form-action 'none'",
	].join("; ");
};

/** The built web app in `dir` (`WEB_DIR`): a file where there is one, or else
 * the start page if a page is asked for. Nothing for the server's own addresses
 * and for anything else.
 *
 * The files are listed once, at the start, and an address is only looked up in
 * that list, so none can lead out of `dir`. */
export function webFiles(dir: string) {
	const files = new Map<string, () => Response>();
	for (const name of new Bun.Glob("**/*").scanSync({ cwd: dir })) {
		const path = join(dir, name);
		const headers: Record<string, string> = {
			"x-content-type-options": "nosniff",
			// Or the servers of people's pictures would learn this address.
			"referrer-policy": "no-referrer",
			"cache-control": "no-cache",
		};
		if (name.endsWith(".html"))
			headers["content-security-policy"] = policyOf(readFileSync(path, "utf8"));
		// Only these have a hash of what is in them in their name.
		else if (name.startsWith("assets/"))
			headers["cache-control"] = "public, max-age=31536000, immutable";
		files.set(`/${name}`, () => new Response(Bun.file(path), { headers }));
	}
	const start = files.get("/index.html");
	if (!start) throw new Error("it has no index.html");
	return (request: Request): Response | undefined => {
		const { pathname } = new URL(request.url);
		if (SERVER.test(pathname) || !["GET", "HEAD"].includes(request.method))
			return undefined;
		const file =
			files.get(pathname) ??
			files.get(`${pathname.replace(/\/$/, "")}/index.html`) ??
			// A script that is gone must fail, and not arrive as a page.
			(request.headers.get("accept")?.includes("text/html")
				? start
				: undefined);
		return file?.();
	};
}
