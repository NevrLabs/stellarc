import {
	Fragment,
	type KeyboardEvent,
	type PointerEvent,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { useNow } from "@/components/home/SessionActions";
import { SessionRow } from "@/components/home/SessionRow";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Ico } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { useSessions } from "@/data/queries";
import {
	copyView,
	GROUPS,
	type Grouping,
	itemOf,
	moveItem,
	presetOf,
	ROW_ITEMS,
	ROW_LINES,
	type RowLine,
	type Rows,
	resetView,
	type SessionView,
	type Spot,
	saveView,
} from "@/state/prefs";

const LINE_LABEL: Record<RowLine, string> = {
	top: "Top",
	middle: "Middle",
	bottom: "Bottom",
	hidden: "Hidden",
};
const labelOf = (token: string) =>
	token === "space" ? "Space" : ROW_ITEMS[itemOf(token)].label;
const same = (a?: Spot, b?: Spot) =>
	a?.line === b?.line && a?.index === b?.index;

/**
 * The row's items, moved by dragging or with the arrow keys. A mark shows where
 * a dragged item will land; the layout changes once, on drop.
 */
function RowLayout({
	rows,
	onChange,
}: {
	rows: Rows;
	onChange: (rows: Rows) => void;
}) {
	const root = useRef<HTMLDivElement>(null);
	const start = useRef<{ x: number; y: number }>(undefined);
	const refocus = useRef<Spot>(undefined);
	const [drag, setDrag] = useState<{ from: Spot; to?: Spot }>();
	const [said, setSaid] = useState("");

	// An item that changes line is a new element; keep focus on it.
	useLayoutEffect(() => {
		const at = refocus.current;
		if (!at) return;
		refocus.current = undefined;
		root.current
			?.querySelector<HTMLElement>(`[data-spot="${at.line}:${at.index}"]`)
			?.focus();
	});

	const move = (from: Spot, to: Spot) => {
		const next = moveItem(rows, from, to);
		if (next === rows) return;
		const token = rows[from.line][from.index];
		const gone = token === "space" && to.line === "hidden";
		refocus.current = gone
			? { ...from, index: Math.max(0, from.index - 1) }
			: to;
		setSaid(
			gone
				? "Space removed"
				: `${labelOf(token)} moved to ${LINE_LABEL[to.line]}, place ${to.index + 1}`,
		);
		onChange(next);
	};

	/** The place under the pointer, counted without the dragged item. */
	const spotAt = (x: number, y: number, dragged: Element): Spot | undefined => {
		for (const lane of root.current?.querySelectorAll<HTMLElement>(
			"[data-line]",
		) ?? []) {
			const box = lane.getBoundingClientRect();
			if (y < box.top || y > box.bottom) continue;
			const before = [...lane.querySelectorAll("[data-spot]")].filter((el) => {
				if (el === dragged) return false;
				const b = el.getBoundingClientRect();
				return b.bottom < y || (b.top <= y && b.left + b.width / 2 < x);
			});
			return { line: lane.dataset.line as RowLine, index: before.length };
		}
	};

	const stop = (el: HTMLElement) => {
		start.current = undefined;
		el.style.translate = "";
		setDrag(undefined);
	};
	const onPointerMove = (e: PointerEvent<HTMLElement>, from: Spot) => {
		if (!start.current) return;
		const [dx, dy] = [e.clientX - start.current.x, e.clientY - start.current.y];
		if (!drag && Math.hypot(dx, dy) < 4) return;
		e.currentTarget.style.translate = `${dx}px ${dy}px`;
		const to = spotAt(e.clientX, e.clientY, e.currentTarget);
		if (!drag || !same(drag.to, to)) setDrag({ from, to });
	};
	const onPointerUp = (e: PointerEvent<HTMLElement>, from: Spot) => {
		// Aim at the release point: the last move may not have rendered yet.
		const to = drag && spotAt(e.clientX, e.clientY, e.currentTarget);
		stop(e.currentTarget);
		if (to) move(from, to);
	};
	const onKeyDown = (e: KeyboardEvent<HTMLElement>, from: Spot) => {
		if (e.key === "Escape" && drag) {
			e.stopPropagation(); // the dialog stays open
			return stop(e.currentTarget);
		}
		const line = ROW_LINES.indexOf(from.line);
		const to = {
			ArrowLeft: { ...from, index: from.index - 1 },
			ArrowRight: { ...from, index: from.index + 1 },
			ArrowUp: { ...from, line: ROW_LINES[line - 1] },
			ArrowDown: { ...from, line: ROW_LINES[line + 1] },
		}[e.key];
		if (!to) return;
		e.preventDefault();
		if (!to.line || to.index < 0) return;
		const last = rows[to.line].length - (to.line === from.line ? 1 : 0);
		if (to.line === from.line && to.index > last) return;
		move(from, { ...to, index: Math.min(to.index, last) });
	};

	return (
		<div className="lanes" ref={root}>
			<div className="sr-only" aria-live="polite">
				{said}
			</div>
			{ROW_LINES.map((line) => {
				const target = drag?.to?.line === line ? drag.to.index : undefined;
				const mark = <span className="drop" aria-hidden="true" />;
				let place = 0;
				return (
					<fieldset
						className={`rlane ${line === "hidden" ? "off" : ""}`}
						data-line={line}
						key={line}
					>
						<legend className="sr-only">{LINE_LABEL[line]}</legend>
						<span className="rlane-l" aria-hidden="true">
							{LINE_LABEL[line]}
						</span>
						<div className="rlane-items">
							{rows[line].map((token, index) => {
								const from = { line, index };
								const dragged = same(drag?.from, from);
								const marked = !dragged && place === target;
								if (!dragged) place++;
								const space = token === "space";
								const item = space ? undefined : ROW_ITEMS[itemOf(token)];
								const forms = item && "forms" in item ? item.forms : undefined;
								const alt = token.endsWith(":alt");
								return (
									<Fragment
										key={space ? `space-${line}-${index}` : itemOf(token)}
									>
										{marked && mark}
										<span
											className={`ritem ${space ? "space" : ""} ${dragged ? "up" : ""}`}
										>
											<button
												type="button"
												className="grip"
												data-spot={`${line}:${index}`}
												aria-label={`Move ${labelOf(token)}`}
												aria-describedby="row-help"
												onPointerDown={(e) => {
													if (e.button !== 0) return;
													e.currentTarget.setPointerCapture(e.pointerId);
													start.current = { x: e.clientX, y: e.clientY };
												}}
												onPointerMove={(e) => onPointerMove(e, from)}
												onPointerUp={(e) => onPointerUp(e, from)}
												onPointerCancel={(e) => stop(e.currentTarget)}
												onKeyDown={(e) => onKeyDown(e, from)}
											>
												<Ico n="grip" sm />
												{item && <Ico n={item.icon} sm />}
												{labelOf(token)}
											</button>
											{forms && line !== "hidden" && (
												<button
													type="button"
													className="form"
													aria-label={`${labelOf(token)} shows as ${forms[alt ? 1 : 0]}. Change to ${forms[alt ? 0 : 1]}`}
													onClick={() =>
														onChange({
															...rows,
															[line]: rows[line].with(
																index,
																alt ? itemOf(token) : `${token}:alt`,
															),
														})
													}
												>
													{forms[alt ? 1 : 0]}
												</button>
											)}
										</span>
									</Fragment>
								);
							})}
							{target !== undefined && place <= target && mark}
							{line === "hidden" && !rows.hidden.length && (
								<span className="faint">Drag an item here to hide it</span>
							)}
						</div>
					</fieldset>
				);
			})}
		</div>
	);
}

export function ViewEditor({
	view,
	open,
	onOpenChange,
}: {
	view: SessionView;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const sessions = useSessions() ?? [];
	const now = useNow();
	const preset = presetOf(view.id);
	const change = (part: Partial<SessionView>) => saveView({ ...view, ...part });
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				className="max-h-dvh overflow-y-auto sm:max-w-2xl"
				data-testid="view-editor"
			>
				<DialogHeader>
					<DialogTitle>{preset ? view.name : "Your view"}</DialogTitle>
					<DialogDescription>
						Choose how sessions are grouped and what each row shows. Changes
						apply as you make them.
					</DialogDescription>
				</DialogHeader>
				<div className="veditor">
					{!preset && (
						<div className="vfield">
							<span aria-hidden="true">Name</span>
							<Input
								aria-label="Name"
								value={view.name}
								onChange={(e) => change({ name: e.target.value })}
							/>
						</div>
					)}
					<div className="vfield">
						<span>Group by</span>
						<fieldset className="seg" aria-label="Group by">
							{Object.entries(GROUPS).map(([id, label]) => (
								<button
									key={id}
									type="button"
									className={view.group === id ? "on" : ""}
									aria-pressed={view.group === id}
									onClick={() => change({ group: id as Grouping })}
								>
									{label}
								</button>
							))}
						</fieldset>
					</div>
					<div className="rpreview" data-testid="row-preview">
						<div>
							{sessions.slice(0, 4).map((s) => (
								<div className="srow" key={s.id}>
									<SessionRow s={s} view={view} now={now} />
								</div>
							))}
						</div>
					</div>
					<div className="vhead">
						<span id="row-help">
							Drag items to move them, or use the arrow keys
						</span>
						<Button
							variant="ghost"
							onClick={() =>
								change({
									rows: {
										...view.rows,
										bottom: [...view.rows.bottom, "space"],
									},
								})
							}
						>
							<Ico n="plus" sm />
							Space
						</Button>
					</div>
					<RowLayout rows={view.rows} onChange={(rows) => change({ rows })} />
					<div className="vfield">
						<span>Row height</span>
						<fieldset className="seg" aria-label="Row height">
							{["Fit each session", "Same height"].map((label, i) => (
								<button
									key={label}
									type="button"
									className={view.even === (i === 1) ? "on" : ""}
									aria-pressed={view.even === (i === 1)}
									onClick={() => change({ even: i === 1 })}
								>
									{label}
								</button>
							))}
						</fieldset>
					</div>
				</div>
				<DialogFooter>
					<Button variant="ghost" onClick={() => copyView(view)}>
						Save as new view
					</Button>
					<Button
						variant="ghost"
						disabled={view === preset}
						onClick={() => {
							resetView(view.id);
							if (!preset) onOpenChange(false);
						}}
					>
						{preset ? "Reset" : "Delete view"}
					</Button>
					<DialogClose render={<Button />}>Done</DialogClose>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
