// The one pending-approval shape allowed to cross the code-mode host
// boundary. `invocation` is the already-redacted projection created by the
// approved-write layer; this validator checks the envelope, not the
// operation-specific projection inside it.
export type PendingApproval = Readonly<{
	status: "approval-required";
	requestId: string;
	invocation: Record<string, unknown>;
	expiresAt: string;
	approvalUrl: string;
}>;

const requestId =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isoInstant = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const exactKeys = "approvalUrl,expiresAt,invocation,requestId,status";
const record = (value: unknown): value is Record<string, unknown> =>
	!!value && typeof value === "object" && !Array.isArray(value);

export function isPendingApproval(value: unknown): value is PendingApproval {
	if (!record(value)) return false;
	if (Object.keys(value).sort().join(",") !== exactKeys) return false;
	const pending = value as Record<string, unknown>;
	if (
		pending.status !== "approval-required" ||
		typeof pending.requestId !== "string" ||
		!requestId.test(pending.requestId) ||
		typeof pending.expiresAt !== "string" ||
		!isoInstant.test(pending.expiresAt) ||
		typeof pending.approvalUrl !== "string" ||
		pending.approvalUrl.length > 2048 ||
		!record(pending.invocation)
	)
		return false;
	try {
		const url = new URL(pending.approvalUrl);
		return url.protocol === "https:" || url.protocol === "http:";
	} catch {
		return false;
	}
}
