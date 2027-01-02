import type { BoardView } from "@/fixtures/data";
import { SAMPLE } from "@/lib/sample";

const all: BoardView[] = [
	{ id: "board", label: "Board", icon: "kanban-square", custom: false },
	{ id: "list", label: "List", icon: "list", custom: false },
	{ id: "timeline", label: "Timeline", icon: "gantt", custom: false },
	{ id: "backlog", label: "Backlog", icon: "archive", custom: false },
	{ id: "calendar", label: "Calendar", icon: "calendar", custom: false },
	{
		id: "agentwork",
		label: "Agent work",
		icon: "bot",
		custom: true,
		desc: "Assigned to an agent, grouped by agent",
	},
	{
		id: "mine",
		label: "Mine",
		icon: "user",
		custom: true,
		desc: "Assigned to me",
	},
];

/** How the tickets of a saved view are shown. A later version may have saved a
 * way that is not known here. */
export const shapeOf = (kind: string) =>
	all.find((view) => view.id === kind && !view.custom) ?? all[0];

/** The server can't assign a ticket to an agent yet. */
export const BOARD_VIEWS = SAMPLE
	? all
	: all.filter((view) => view.id !== "agentwork");
