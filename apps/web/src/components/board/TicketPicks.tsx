import { type ReactNode, useEffect, useRef, useState } from "react";
import { Prio, Sti } from "@/components/board/BoardWorkspace";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Ico } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Menu, MenuItem, MenuSeparator } from "@/components/ui/menu";
import { useTracker } from "@/data/boards";
import {
	useBoardStatuses,
	useLabels,
	useMe,
	usePerson,
	useStatuses,
} from "@/data/queries";
import type { Priority } from "@/fixtures/data";
import { PRIORITY_LABELS } from "@/lib/icons";

/*
 * The fields of a ticket that are picked rather than typed. The form for a new
 * ticket and an open ticket both use them.
 */

function Pick({
	label,
	shown,
	children,
}: {
	label: string;
	shown: ReactNode;
	children: ReactNode;
}) {
	return (
		<Menu
			variant="pick"
			label={label}
			trigger={
				<>
					{shown}
					<Ico n="chevron-down" sm />
				</>
			}
		>
			{children}
		</Menu>
	);
}

export function StatusPick({
	board,
	value,
	onPick,
}: {
	board: string;
	value: string;
	onPick: (status: string) => void;
}) {
	const all = useStatuses();
	return (
		<Pick
			label="Status"
			shown={
				<>
					<Sti s={value} />
					<span className="t">{all?.find((s) => s.id === value)?.label}</span>
				</>
			}
		>
			{useBoardStatuses(board)?.map((s) => (
				<MenuItem
					key={s.id}
					selected={s.id === value}
					onClick={() => onPick(s.id)}
				>
					<Sti s={s.id} />
					{s.label}
				</MenuItem>
			))}
		</Pick>
	);
}

export function PriorityPick({
	value,
	onPick,
}: {
	value: Priority;
	onPick: (priority: Priority) => void;
}) {
	return (
		<Pick
			label="Priority"
			shown={
				<>
					<Prio pri={value} />
					{PRIORITY_LABELS[value]}
				</>
			}
		>
			{(Object.keys(PRIORITY_LABELS) as Priority[]).map((p) => (
				<MenuItem key={p} selected={p === value} onClick={() => onPick(p)}>
					<Prio pri={p} />
					{PRIORITY_LABELS[p]}
				</MenuItem>
			))}
		</Pick>
	);
}

/** You or nobody, until the server can list an organization's members. */
export function AssigneePick({
	value,
	onPick,
}: {
	value: string | null;
	onPick: (person: string | null) => void;
}) {
	const me = useMe();
	const person = usePerson();
	return (
		<Pick
			label="Assignee"
			shown={
				<>
					<Ico n="user" sm />
					<span className="t">{value ? person(value).name : "Nobody"}</span>
				</>
			}
		>
			<MenuItem selected={value === me.id} onClick={() => onPick(me.id)}>
				Me
			</MenuItem>
			<MenuItem selected={value === null} onClick={() => onPick(null)}>
				Nobody
			</MenuItem>
		</Pick>
	);
}

export function LabelsPick({
	value,
	onPick,
}: {
	value: string[];
	onPick: (label: string, on: boolean) => void;
}) {
	const labels = useLabels() ?? [];
	const [adding, setAdding] = useState(false);
	const names = labels.filter((l) => value.includes(l.id)).map((l) => l.label);
	return (
		<>
			<Pick
				label="Labels"
				shown={<span className="t">{names.join(", ") || "No labels"}</span>}
			>
				{labels.map((l) => (
					<MenuItem
						key={l.id}
						selected={value.includes(l.id)}
						onClick={() => onPick(l.id, !value.includes(l.id))}
					>
						{l.label}
					</MenuItem>
				))}
				{labels.length > 0 && <MenuSeparator />}
				<MenuItem onClick={() => setAdding(true)}>
					<Ico n="plus" sm />
					New label
				</MenuItem>
			</Pick>
			{adding && (
				<NewLabel
					onClose={() => setAdding(false)}
					onMade={(label) => onPick(label, true)}
				/>
			)}
		</>
	);
}

function NewLabel({
	onClose,
	onMade,
}: {
	onClose: () => void;
	onMade: (label: string) => void;
}) {
	const tracker = useTracker();
	return (
		<FormDialog
			title="New label"
			action="Create label"
			onClose={onClose}
			onSubmit={async (text) => onMade(await tracker.createLabel(text("name")))}
		>
			<label htmlFor="label-name">
				Name
				<Input
					id="label-name"
					name="name"
					required
					maxLength={100}
					autoComplete="off"
				/>
			</label>
		</FormDialog>
	);
}

export const IDLE = { busy: false, error: "" };

/** Saves what a form holds, one save at a time, and keeps why it was refused.
 * If the form is gone by then, a message says so with `failed`. */
export function useSave(
	[{ busy, error }, set]: readonly [typeof IDLE, (next: typeof IDLE) => void],
	failed: string,
) {
	const { lost } = useTracker();
	// The state is one render late, and Enter can be quicker.
	const running = useRef(false);
	const shown = useRef(false);
	useEffect(() => {
		shown.current = true;
		return () => {
			shown.current = false;
		};
	}, []);
	const save = async (send: () => Promise<unknown>) => {
		if (busy || running.current) return;
		running.current = true;
		set({ busy: true, error: "" });
		try {
			await send();
			set(IDLE);
		} catch (refused) {
			set({ busy: false, error: (refused as Error).message });
			if (!shown.current) lost(failed, refused);
		}
		running.current = false;
	};
	return { busy, error, save };
}

/** Why a form was not saved. */
export const Refusal = ({ error }: { error: string }) =>
	error && (
		<p className="err" role="alert">
			{error}
		</p>
	);

/** A form that stays open, with what was typed, until the server took it. */
export function FormDialog({
	title,
	action,
	wide,
	again,
	onClose,
	onSubmit,
	children,
}: {
	title: string;
	action: string;
	wide?: boolean;
	/** It can be sent twice, so it stays open for what was typed meanwhile. */
	again?: boolean;
	onClose: () => void;
	onSubmit: (text: (name: string) => string) => Promise<unknown>;
	children: ReactNode;
}) {
	const { busy, error, save } = useSave(
		useState(IDLE),
		`"${title}" was not saved`,
	);
	// What was disabled while it was saved has lost the focus.
	const left = useRef<HTMLElement>(null);
	useEffect(() => {
		if (error && !again) left.current?.focus();
	}, [error, again]);
	return (
		// Closed while it is saved, it could not show a refusal.
		<Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
			<DialogContent className={wide ? "sm:max-w-lg" : undefined}>
				<DialogHeader>
					<DialogTitle>{title}</DialogTitle>
				</DialogHeader>
				<form
					className="form"
					onSubmit={(e) => {
						e.preventDefault();
						// Portals keep React's tree: this may be a form inside a form.
						e.stopPropagation();
						const form = e.currentTarget;
						left.current = document.activeElement as HTMLElement;
						const sent = new FormData(form);
						save(async () => {
							await onSubmit((name) => String(sent.get(name) ?? "").trim());
							const now = new FormData(form);
							if (!again || [...now].every(([k, v]) => sent.get(k) === v))
								onClose();
						});
					}}
				>
					<fieldset className="contents" disabled={busy && !again}>
						{children}
					</fieldset>
					<Refusal error={error} />
					<DialogFooter>
						<Button type="submit" disabled={busy}>
							{busy ? "Saving" : action}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

const FIRST_DAY = "1900-01-01";
/** A day, saved as soon as it is a whole one. */
export function DateInput({
	id,
	label,
	value,
	onPick,
}: {
	/** For a `<label>`, or else a name of its own. */
	id?: string;
	label?: string;
	value: string;
	onPick: (day: string | null) => void;
}) {
	const [typed, setTyped] = useState(value);
	const [left, setLeft] = useState(false);
	const early = typed !== "" && typed < FIRST_DAY;
	useEffect(() => setTyped(value), [value]);
	return (
		<>
			<Input
				type="date"
				id={id}
				aria-label={label}
				aria-invalid={(left && early) || undefined}
				min={FIRST_DAY}
				value={typed}
				onChange={(e) => {
					const day = e.target.value;
					setTyped(day);
					setLeft(false);
					// While a year is typed, "0002" is a year, too.
					if (day !== value && !(day && day < FIRST_DAY)) onPick(day || null);
				}}
				onBlur={() => setLeft(true)}
			/>
			<Refusal error={left && early ? "Choose a day from 1900 on." : ""} />
		</>
	);
}
