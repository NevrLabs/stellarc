import { useStore } from "@tanstack/react-store";
import { useState } from "react";
import { SessionActions, useNow } from "@/components/home/SessionActions";
import { SessionRow } from "@/components/home/SessionRow";
import { ViewEditor } from "@/components/home/ViewEditor";
import { HoverPreview } from "@/components/objects/Preview";
import { useOpen } from "@/components/shell/nav";
import { Ico } from "@/components/ui/icon";
import { Menu, MenuItem, MenuSeparator } from "@/components/ui/menu";
import { useEntities } from "@/data/entities";
import { useSessions } from "@/data/queries";
import type { Session } from "@/fixtures/sessions";
import { needsYou, type Section, sectionOf } from "@/lib/session-lifecycle";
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

/** Put away: below everything else in every view, and folded. */
const SHELVES: string[] = ["Snoozed", "Settled"] satisfies Section[];
const SECTIONS = ["Active", "Working", ...SHELVES];

/** Home's sidebar: every session, listed the way the current view says. */
export function SessionList({ activeItem }: { activeItem?: string }) {
	const sessions = useSessions() ?? [];
	const entities = useEntities();
	const open = useOpen();
	const view = useView();
	const now = useNow();
	const name = (id?: string) => entities.get(id ?? "")?.label;
	const groupOf: Record<Grouping, (s: Session) => string> = {
		status: (s) => sectionOf(s, now),
		repo: (s) => name(s.repoId) ?? "No project",
		machine: (s) => name(s.machineId) ?? "No machine",
		agent: (s) => name(s.agentId) ?? "",
		none: () => "Sessions",
	};
	const labelOf = (s: Session) => {
		const section = sectionOf(s, now);
		return SHELVES.includes(section) ? section : groupOf[view.group](s);
	};
	// A stable sort: groups that aren't sections keep their newest-first order.
	const labels = [...new Set(sessions.map(labelOf))].sort(
		(a, b) => SECTIONS.indexOf(a) - SECTIONS.indexOf(b),
	);
	return (
		<div data-testid="session-list">
			{labels.map((label) => {
				const items = sessions.filter((s) => labelOf(s) === label);
				if (label === "Active") {
					items.sort((a, b) => Number(needsYou(b)) - Number(needsYou(a)));
				}
				return (
					<details className="grp" key={label} open={!SHELVES.includes(label)}>
						<summary className="grp-h">
							<Ico n="chevron-right" sm />
							<span>{label}</span>
							<span className="n">{items.length}</span>
						</summary>
						{items.map((s) => (
							<div className="srow-w" key={s.id}>
								<HoverPreview id={s.id} side="right">
									<a
										className={`srow ${activeItem === s.id ? "on" : ""}`}
										data-item={s.id}
										aria-current={activeItem === s.id ? "page" : undefined}
										{...open({ view: "home", item: s.id })}
									>
										<SessionRow s={s} view={view} now={now} />
									</a>
								</HoverPreview>
								<span className="srow-acts">
									<SessionActions s={s} now={now} />
								</span>
							</div>
						))}
					</details>
				);
			})}
		</div>
	);
}
