import { useStore } from "@tanstack/react-store";
import { useState } from "react";
import { SessionRow } from "@/components/home/SessionRow";
import { ViewEditor } from "@/components/home/ViewEditor";
import { HoverPreview } from "@/components/objects/Preview";
import { useOpen } from "@/components/shell/nav";
import { Ico } from "@/components/ui/icon";
import { Menu, MenuItem, MenuSeparator } from "@/components/ui/menu";
import { useEntities } from "@/data/entities";
import { useSessions } from "@/data/queries";
import type { Session } from "@/fixtures/sessions";
import { type Grouping, prefsStore, setPrefs } from "@/state/prefs";

const useView = () =>
	useStore(
		prefsStore,
		({ views, viewId }) => views.find((v) => v.id === viewId) ?? views[0],
	);

/** Switches how sessions are listed, and opens the editor for the current way. */
export function ViewMenu() {
	const views = useStore(prefsStore, (s) => s.views);
	const view = useView();
	const [editing, setEditing] = useState(false);
	return (
		<>
			<Menu
				variant="icon"
				align="end"
				label={`Session view: ${view.name}`}
				trigger={<Ico n="sliders-horizontal" sm />}
			>
				{views.map((v) => (
					<MenuItem
						key={v.id}
						selected={v.id === view.id}
						onClick={() => setPrefs({ viewId: v.id })}
					>
						{v.name || "Untitled view"}
					</MenuItem>
				))}
				<MenuSeparator />
				<MenuItem onClick={() => setEditing(true)}>
					<Ico n="square-pen" sm />
					Customize this view
				</MenuItem>
			</Menu>
			<ViewEditor view={view} open={editing} onOpenChange={setEditing} />
		</>
	);
}

const STATUS_GROUPS = ["Needs you", "Working", "Recent"];
const statusGroup = (s: Session) =>
	STATUS_GROUPS[
		s.approval || s.status === "err" ? 0 : s.status === "run" ? 1 : 2
	];

/** Home's sidebar: every session, listed the way the current view says. */
export function SessionList({ activeItem }: { activeItem?: string }) {
	const sessions = useSessions() ?? [];
	const entities = useEntities();
	const open = useOpen();
	const view = useView();
	const name = (id?: string) => entities.get(id ?? "")?.label;
	const groupOf: Record<Grouping, (s: Session) => string> = {
		status: statusGroup,
		repo: (s) => name(s.repoId) ?? "No project",
		machine: (s) => name(s.machineId) ?? "No machine",
		agent: (s) => name(s.agentId) ?? "",
		none: () => "Sessions",
	};
	const labels = [...new Set(sessions.map(groupOf[view.group]))];
	if (view.group === "status") {
		labels.sort((a, b) => STATUS_GROUPS.indexOf(a) - STATUS_GROUPS.indexOf(b));
	}
	return (
		<div data-testid="session-list">
			{labels.map((label) => {
				const items = sessions.filter((s) => groupOf[view.group](s) === label);
				return (
					<details className="grp" key={label} open>
						<summary className="grp-h">
							<Ico n="chevron-right" sm />
							<span>{label}</span>
							<span className="n">{items.length}</span>
						</summary>
						{items.map((s) => (
							<HoverPreview key={s.id} id={s.id} side="right">
								<a
									className={`srow ${activeItem === s.id ? "on" : ""}`}
									data-item={s.id}
									aria-current={activeItem === s.id ? "page" : undefined}
									{...open({ view: "home", item: s.id })}
								>
									<SessionRow s={s} view={view} />
								</a>
							</HoverPreview>
						))}
					</details>
				);
			})}
		</div>
	);
}
