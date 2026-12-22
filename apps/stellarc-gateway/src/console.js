const $ = (id) => document.getElementById(id);
let state;
function notice(text, error = false) {
	$("notice").textContent = text;
	$("notice").toggleAttribute("data-error", error);
}
async function api(path, data) {
	const response = await fetch(path, {
		method: data === undefined ? "GET" : "POST",
		credentials: "same-origin",
		headers: { "content-type": "application/json" },
		...(data === undefined ? {} : { body: JSON.stringify(data) }),
	});
	const value = await response.json().catch(() => ({}));
	if (!response.ok) throw new Error(value.error || "Request failed");
	return value;
}
function rows(id, values) {
	const parent = $(id);
	parent.replaceChildren();
	for (const fields of values) {
		const row = document.createElement("tr");
		for (const field of fields) {
			const cell = document.createElement("td");
			if (field instanceof Node) cell.append(field);
			else cell.textContent = String(field);
			row.append(cell);
		}
		parent.append(row);
	}
}
function revoke(id, delegation) {
	const button = document.createElement("button");
	button.textContent = "Revoke";
	button.onclick = () =>
		action(async () => {
			await api("/manage/revoke", { id, delegation });
			await refresh();
		});
	return button;
}
function renderOperationGrants() {
	const parent = $("operation-grants");
	parent.replaceChildren();
	const operations = state?.mcpOperations ?? [];
	if (!operations.length) {
		const empty = document.createElement("p");
		empty.className = "muted";
		empty.textContent = "No registry operations are visible in this org.";
		parent.append(empty);
		return;
	}
	for (const operation of operations) {
		const label = document.createElement("label");
		const input = document.createElement("input");
		input.type = "checkbox";
		input.className = "operation-grant";
		input.value = operation.action;
		label.append(
			input,
			` ${operation.title} · ${operation.integration}.${operation.operation}`,
		);
		parent.append(label);
	}
}
let approvalCursor = null;
function decisionButtons(row) {
	const cell = document.createElement("span");
	const choices =
		row.state === "pending"
			? [
					["accept", "Accept"],
					["decline", "Decline"],
					["cancel", "Cancel"],
				]
			: row.state === "approved"
				? [["cancel", "Cancel"]]
				: [];
	if (!choices.length) return "—";
	for (const [value, label] of choices) {
		const button = document.createElement("button");
		button.textContent = label;
		button.onclick = () =>
			action(async () => {
				await api(`/manage/approvals/${row.id}/decide`, { action: value });
				await loadApprovals(true);
			});
		cell.append(button);
	}
	return cell;
}
async function loadApprovals(reset) {
	if (reset) approvalCursor = null;
	const query = approvalCursor
		? `?cursor=${encodeURIComponent(approvalCursor)}`
		: "";
	const page = await api(`/manage/approvals${query}`);
	const lines = page.approvals.map((row) => [
		row.id,
		row.operation,
		JSON.stringify(row.projection?.arguments ?? {}),
		new Date(row.expiresAt).toLocaleString(),
		row.state,
		decisionButtons(row),
	]);
	if (reset) rows("approval-rows", lines);
	else $("approval-rows").append(...lines.map(rowOf));
	approvalCursor = page.next;
	$("more-approvals").hidden = !page.next;
}
function rowOf(fields) {
	const row = document.createElement("tr");
	for (const field of fields) {
		const cell = document.createElement("td");
		if (field instanceof Node) cell.append(field);
		else cell.textContent = String(field);
		row.append(cell);
	}
	return row;
}
async function refresh() {
	$("secret-value").value = "";
	$("secret").hidden = true;
	try {
		state = await api("/manage/status");
		$("login").hidden = true;
		$("workspace").hidden = false;
		$("identity").textContent = state.principal.id;
		$("provider").textContent = state.provider;
		$("mcp").textContent = state.mcp;
		notice(`Signed in · ${state.principal.org}`);
		rows(
			"principal-rows",
			state.principals.map((p) => [
				p.id,
				p.kind,
				p.permissions.join(" · "),
				p.enabled ? "Active" : "Disabled",
			]),
		);
		rows(
			"credential-rows",
			state.credentials.map((c) => [
				c.id,
				c.principal,
				new Date(c.expires_at).toLocaleString(),
				c.revoked ? "Revoked" : "Issued",
				c.revoked ? "—" : revoke(c.id, false),
			]),
		);
		rows(
			"delegation-rows",
			state.delegations.map((d) => [
				d.id,
				`${d.actor} → ${d.subject}`,
				d.remaining,
				d.revoked ? "Revoked" : "Issued",
				d.revoked ? "—" : revoke(d.id, true),
			]),
		);
		$("audit").textContent = state.audit
			? `${state.audit.seq} durable events · receiver accepted through ${state.audit.delivered}${state.audit.gap ? " · ATTENTION: audit gap state" : ""}`
			: "No audit events yet";
		$("llm-url").textContent =
			`${state.origin}/orgs/${state.principal.org}/v1/chat/completions`;
		$("mcp-url").textContent = `${state.origin}/mcp`;
		renderOperationGrants();
		await loadApprovals(true).catch(() => rows("approval-rows", []));
	} catch (error) {
		$("workspace").hidden = true;
		$("login").hidden = false;
		notice(
			error.message === "sign_in_required"
				? "Sign in to manage your gateway."
				: error.message,
			error.message !== "sign_in_required",
		);
	}
}
async function action(fn) {
	try {
		await fn();
	} catch (error) {
		notice(error.message, true);
	}
}
$("refresh").onclick = refresh;
$("login").onclick = () =>
	action(async () => {
		const result = await api("/auth/login", {});
		location.assign(result.url);
	});
$("logout").onclick = () =>
	action(async () => {
		await api("/api/auth/sign-out", {});
		await refresh();
	});
$("clear-secret").onclick = () => {
	$("secret-value").value = "";
	$("secret").hidden = true;
};
$("more-approvals").onclick = () => action(() => loadApprovals(false));
$("new-agent").onclick = () => $("agent-dialog").showModal();
$("agent-dialog").addEventListener("close", () => {
	if ($("agent-dialog").returnValue !== "create") return;
	action(async () => {
		const form = $("agent-dialog").querySelector("form");
		const actions = [];
		if (form.elements.llm.checked) actions.push("llm:stream");
		if (form.elements.mcp.checked) actions.push("mcp:status");
		if (form.elements.approve.checked) actions.push("approvals:accept");
		for (const input of form.querySelectorAll("input.operation-grant:checked"))
			actions.push(input.value);
		await api("/manage/agents", { actions });
		await refresh();
	});
});
let selectionMode;
function select(mode) {
	const agents =
		state?.principals.filter((p) => p.kind === "agent" && p.enabled) || [];
	if (!agents.length) {
		notice("Create an agent first.");
		return;
	}
	selectionMode = mode;
	$("select-title").textContent =
		mode === "credential"
			? "Issue one-hour credential"
			: "Delegate 100 metadata calls";
	$("agent-select").replaceChildren(
		...agents.map((p) => {
			const option = document.createElement("option");
			option.value = p.id;
			option.textContent = p.id;
			return option;
		}),
	);
	$("select-dialog").showModal();
}
$("new-key").onclick = () => select("credential");
$("new-delegation").onclick = () => select("delegation");
$("select-dialog").addEventListener("close", () => {
	if ($("select-dialog").returnValue !== "confirm") return;
	action(async () => {
		const principal = $("agent-select").value;
		if (selectionMode === "credential") {
			const result = await api("/manage/credentials", { principal, ttl: 3600 });
			await refresh();
			$("secret-value").value = result.raw;
			$("secret").hidden = false;
		} else {
			await api("/manage/delegations", {
				actor: principal,
				actions: ["mcp:status"],
				resource: "gateway",
				ttl: 3600,
				calls: 100,
			});
			await refresh();
		}
	});
});
refresh();
