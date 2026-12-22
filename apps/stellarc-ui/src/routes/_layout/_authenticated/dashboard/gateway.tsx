import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import PageTitle from "@/components/page-title";
import { Badge } from "@/components/ui/badge";
import {
	decideGatewayApproval,
	getGatewayAgents,
	getGatewayApprovals,
	getGatewayCredentials,
	getGatewayDelegations,
	getGatewayStatus,
} from "@/fetchers/gateway";

function Section({
	title,
	children,
}: {
	title: string;
	children: React.ReactNode;
}) {
	return (
		<section className="rounded-lg border bg-card">
			<h2 className="border-b px-4 py-2.5 font-medium text-muted-foreground text-sm">
				{title}
			</h2>
			<div className="divide-y">{children}</div>
		</section>
	);
}

function Row({ children }: { children: React.ReactNode }) {
	return (
		<div className="flex items-center justify-between gap-4 px-4 py-2.5 text-sm">
			{children}
		</div>
	);
}

function GatewayPage() {
	const status = useQuery({ queryKey: ["gateway-status"], queryFn: getGatewayStatus });
	const agents = useQuery({ queryKey: ["gateway-agents"], queryFn: getGatewayAgents });
	const credentials = useQuery({
		queryKey: ["gateway-credentials"],
		queryFn: getGatewayCredentials,
	});
	const delegations = useQuery({
		queryKey: ["gateway-delegations"],
		queryFn: getGatewayDelegations,
	});
	const approvals = useQuery({
		queryKey: ["gateway-approvals"],
		queryFn: getGatewayApprovals,
	});

	const decide = async (id: string, decision: string) => {
		await decideGatewayApproval(id, decision);
		await approvals.refetch();
	};

	return (
		<div className="space-y-4">
			<PageTitle title="Gateway" />
			<Section title="Status">
				<Row>
					<span>{status.data?.service ?? "…"}</span>
					<Badge variant={status.data?.status === "ready" ? "default" : "secondary"}>
						{status.data?.status ?? "loading"}
					</Badge>
				</Row>
			</Section>
			<Section title={`Agents (${agents.data?.length ?? 0})`}>
				{(agents.data ?? []).map((a) => (
					<Row key={a.id}>
						<span className="font-mono">{a.id}</span>
						<span className="text-muted-foreground">{(a.actions ?? []).join(", ")}</span>
					</Row>
				))}
				{agents.data?.length === 0 && (
					<Row>
						<span className="text-muted-foreground">No agents registered.</span>
					</Row>
				)}
			</Section>
			<Section title={`Credentials (${credentials.data?.length ?? 0})`}>
				{(credentials.data ?? []).map((c) => (
					<Row key={c.id}>
						<span className="font-mono">{c.id}</span>
						<span className="text-muted-foreground">{c.principal}</span>
					</Row>
				))}
			</Section>
			<Section title={`Delegations (${delegations.data?.length ?? 0})`}>
				{(delegations.data ?? []).map((d) => (
					<Row key={d.id}>
						<span className="font-mono">{d.id}</span>
						<span className="text-muted-foreground">{d.actor}</span>
					</Row>
				))}
			</Section>
			<Section title={`Approvals (${approvals.data?.length ?? 0})`}>
				{(approvals.data ?? []).map((a) => (
					<Row key={a.id}>
						<span className="font-mono">{a.id}</span>
						<div className="flex gap-2">
							<button
								className="rounded-md bg-primary px-2.5 py-1 text-primary-foreground text-xs"
								onClick={() => decide(a.id, "approved")}
								type="button"
							>
								Approve
							</button>
							<button
								className="rounded-md border px-2.5 py-1 text-xs"
								onClick={() => decide(a.id, "denied")}
								type="button"
							>
								Deny
							</button>
						</div>
					</Row>
				))}
				{approvals.data?.length === 0 && (
					<Row>
						<span className="text-muted-foreground">Nothing pending approval.</span>
					</Row>
				)}
			</Section>
		</div>
	);
}

export const Route = createFileRoute("/_layout/_authenticated/dashboard/gateway")({
	component: GatewayPage,
});
