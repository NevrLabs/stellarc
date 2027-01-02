import { useState } from "react";
import { AssigneePick } from "@/components/board/AssigneePick";
import {
	DateInput,
	FormDialog,
	LabelsPick,
	PriorityPick,
	StatusPick,
} from "@/components/board/TicketPicks";
import { useGo, useOpen } from "@/components/shell/nav";
import { Ico } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { CrumbButton, HeaderButton } from "@/components/ui/kaneo/toolbar";
import { Menu, MenuGroup, MenuItem, MenuSeparator } from "@/components/ui/menu";
import { Textarea } from "@/components/ui/textarea";
import { Clash, type TicketFields, useTracker } from "@/data/boards";
import { useObjects, useStatuses } from "@/data/queries";
import { SAMPLE } from "@/lib/sample";

/** What a board's tickets are called after: "Mobile app" is MOBI. */
const prefixOf = (name: string) =>
	name
		.toUpperCase()
		.replace(/[^A-Z0-9]/g, "")
		.replace(/^[0-9]+/, "")
		.slice(0, 4);

export function NewBoard({ onClose }: { onClose: () => void }) {
	const tracker = useTracker();
	const go = useGo();
	const [name, setName] = useState("");
	const [prefix, setPrefix] = useState<string>();
	return (
		<FormDialog
			title="New board"
			action="Create board"
			onClose={onClose}
			onSubmit={async (text) => {
				const item = await tracker.createBoard({
					name: text("name"),
					prefix: text("prefix"),
				});
				go({ view: "resources", item });
			}}
		>
			<label htmlFor="board-name">
				Name
				<Input
					id="board-name"
					name="name"
					required
					maxLength={100}
					autoComplete="off"
					value={name}
					onChange={(e) => setName(e.target.value)}
				/>
			</label>
			<label htmlFor="board-prefix">
				Ticket prefix
				<Input
					id="board-prefix"
					name="prefix"
					required
					pattern="[A-Z][A-Z0-9]{0,9}"
					title="1 to 10 capital letters and digits, starting with a letter"
					autoComplete="off"
					value={prefix ?? prefixOf(name)}
					onChange={(e) => setPrefix(e.target.value.toUpperCase())}
					aria-describedby="prefix-note"
				/>
			</label>
			<small id="prefix-note">
				Its tickets are called {(prefix ?? prefixOf(name)) || "ABC"}-1,{" "}
				{(prefix ?? prefixOf(name)) || "ABC"}-2 and so on. This can't be changed
				later.
			</small>
		</FormDialog>
	);
}

/** The board's name, which opens the others. */
export function BoardPick({ id, name }: { id: string; name: string }) {
	const open = useOpen();
	const boards = useObjects()?.filter(
		(o) => o.type === "boards" && !o.archived,
	);
	const [adding, setAdding] = useState(false);
	return (
		<>
			<Menu button={<CrumbButton name={name} />}>
				<MenuGroup label="Boards">
					{boards?.map((b) => (
						<MenuItem
							key={b.id}
							selected={b.id === id}
							link={open({ view: "resources", item: b.id })}
						>
							<span className="max-w-60 truncate">{b.label}</span>
						</MenuItem>
					))}
				</MenuGroup>
				{!SAMPLE && (
					<>
						<MenuSeparator />
						<MenuItem onClick={() => setAdding(true)}>
							<Ico n="plus" sm />
							Add board
						</MenuItem>
					</>
				)}
			</Menu>
			{adding && <NewBoard onClose={() => setAdding(false)} />}
		</>
	);
}

/** Rename and archive, beside a board's name. */
export function BoardMenu({
	id,
	archived,
}: {
	id: string;
	archived?: boolean;
}) {
	const tracker = useTracker();
	const board = useObjects()?.find((o) => o.id === id);
	/** The name as it was when Rename was pressed, while the form is open. */
	const [from, setFrom] = useState<string>();
	return (
		<>
			<Menu
				align="end"
				button={
					<HeaderButton aria-label="Board actions" title="Board actions">
						<Ico n="more-horizontal" sm />
					</HeaderButton>
				}
			>
				<MenuItem onClick={() => setFrom(board?.label)}>
					<Ico n="square-pen" sm />
					Rename
				</MenuItem>
				<MenuItem onClick={() => tracker.archiveBoard(id, !archived)}>
					<Ico n="archive" sm />
					{archived ? "Restore" : "Archive"}
				</MenuItem>
			</Menu>
			{from !== undefined && (
				<FormDialog
					title="Rename board"
					action="Rename"
					again
					onClose={() => setFrom(undefined)}
					onSubmit={async (text) => {
						try {
							await tracker.renameBoard(id, text("name"), from);
							setFrom(text("name"));
						} catch (error) {
							if (error instanceof Clash) setFrom(error.now.title);
							throw error;
						}
					}}
				>
					<label htmlFor="board-name">
						Name
						<Input
							id="board-name"
							name="name"
							required
							maxLength={100}
							autoComplete="off"
							defaultValue={from}
						/>
					</label>
				</FormDialog>
			)}
		</>
	);
}

export function NewTicket({
	board: given,
	status: wanted,
	who = null,
	onClose,
}: {
	/** Without one, the form asks. */
	board?: string;
	status?: string;
	who?: string | null;
	onClose: () => void;
}) {
	const tracker = useTracker();
	const statuses = useStatuses() ?? [];
	// Only a board that has a status can take a ticket.
	const boards = (useObjects() ?? []).filter(
		(o) =>
			o.type === "boards" &&
			!o.archived &&
			statuses.some((s) => !s.boardId || s.boardId === o.id),
	);
	const [chosen, setChosen] = useState(given);
	const board = chosen ?? boards[0]?.id ?? "";
	const [picked, setStatus] = useState(wanted);
	const own = statuses.filter((s) => !s.boardId || s.boardId === board);
	const status = own.find((s) => s.id === picked) ?? own[0];
	const [fields, setFields] = useState<TicketFields>({ pri: "none", who });
	const [labels, setLabels] = useState<string[]>([]);
	const set = (more: TicketFields) => setFields({ ...fields, ...more });
	return (
		<FormDialog
			title="New ticket"
			action="Create ticket"
			wide
			onClose={onClose}
			onSubmit={(text) =>
				tracker.createTicket(
					board,
					status?.id ?? "",
					{ ...fields, title: text("title"), body: text("body") },
					labels,
				)
			}
		>
			<label htmlFor="ticket-title">
				Title
				<Input
					id="ticket-title"
					name="title"
					required
					maxLength={500}
					autoComplete="off"
				/>
			</label>
			<label htmlFor="ticket-body">
				Description
				<Textarea id="ticket-body" name="body" maxLength={50_000} rows={4} />
			</label>
			<div className="picks">
				{!given && (
					<Menu
						variant="pick"
						label="Board"
						trigger={
							<>
								<Ico n="kanban-square" sm />
								<span className="t">
									{boards.find((b) => b.id === board)?.label ?? "No board"}
								</span>
								<Ico n="chevron-down" sm />
							</>
						}
					>
						{boards.map((b) => (
							<MenuItem
								key={b.id}
								selected={b.id === board}
								onClick={() => setChosen(b.id)}
							>
								{b.label}
							</MenuItem>
						))}
					</Menu>
				)}
				{status && (
					<StatusPick board={board} value={status.id} onPick={setStatus} />
				)}
				<PriorityPick
					value={fields.pri ?? "none"}
					onPick={(pri) => set({ pri })}
				/>
				<AssigneePick
					value={fields.who ?? null}
					onPick={(who) => set({ who })}
				/>
				<LabelsPick
					value={labels}
					onPick={(id, on) =>
						setLabels(on ? [...labels, id] : labels.filter((l) => l !== id))
					}
				/>
			</div>
			<div className="dates">
				<label htmlFor="ticket-start">
					Start
					<DateInput
						id="ticket-start"
						value={fields.start ?? ""}
						onPick={(start) => set({ start })}
					/>
				</label>
				<label htmlFor="ticket-due">
					Due
					<DateInput
						id="ticket-due"
						value={fields.due ?? ""}
						onPick={(due) => set({ due })}
					/>
				</label>
			</div>
		</FormDialog>
	);
}
