const source = "https://integrations.sh/api/resend.com/surface";
const maxBytes = 65_536;

const object = (value: unknown): Record<string, unknown> | undefined =>
	value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;

// Offline review input only: never download the linked spec, build an
// OperationPlan, resolve credentials, or edit the checked-in registry here.
export async function discoverResend(fetchCatalog = fetch) {
	const unavailable = () =>
		new Error("Integration catalog unavailable or invalid");
	try {
		const reply = await fetchCatalog(source, {
			headers: { accept: "application/json" },
			redirect: "error",
			credentials: "omit",
			signal: AbortSignal.timeout(5_000),
		});
		if (
			!reply.ok ||
			!reply.body ||
			reply.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
				"application/json"
		) {
			void reply.body?.cancel().catch(() => {});
			throw unavailable();
		}
		const reader = reply.body.getReader();
		const decoder = new TextDecoder("utf-8", { fatal: true });
		let size = 0;
		let text = "";
		try {
			for (;;) {
				const part = await reader.read();
				if (part.done) break;
				size += part.value.byteLength;
				if (size > maxBytes) throw unavailable();
				text += decoder.decode(part.value, { stream: true });
			}
			text += decoder.decode();
		} finally {
			void reader.cancel().catch(() => {});
			reader.releaseLock();
		}
		const data = object(JSON.parse(text));
		const revision = data?.discoveredAt;
		if (
			data?.version !== 3 ||
			data.domain !== "resend.com" ||
			typeof revision !== "string" ||
			!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(revision) ||
			new Date(revision).toISOString() !== revision ||
			!Array.isArray(data.surfaces)
		)
			throw unavailable();
		const surfaces = data.surfaces
			.map(object)
			.filter((entry) => entry?.slug === "resend-rest-api-2");
		const surface = surfaces[0];
		const reportedAuth = object(surface?.auth)?.status;
		if (
			surfaces.length !== 1 ||
			surface?.type !== "http" ||
			surface.url !== "https://api.resend.com" ||
			(reportedAuth !== "required" && reportedAuth !== "unknown")
		)
			throw unavailable();
		return {
			status: "candidate",
			source,
			sourceVersion: 3,
			sourceRevision: revision,
			domain: "resend.com",
			surface: "resend-rest-api-2",
			reportedAuth,
		} as const;
	} catch {
		throw unavailable();
	}
}

if (import.meta.main) {
	try {
		console.log(JSON.stringify(await discoverResend(), null, 2));
	} catch {
		console.error("Integration catalog unavailable or invalid");
		process.exitCode = 1;
	}
}
