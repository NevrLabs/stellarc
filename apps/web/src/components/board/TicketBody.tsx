import { useStore } from "@tanstack/react-store";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { AssigneePick } from "@/components/board/AssigneePick";
import {
	DateInput,
	IDLE,
	LabelsPick,
	PriorityPick,
	Refusal,
	StatusPick,
	useSave,
} from "@/components/board/TicketPicks";
import { Avatar, PersonName } from "@/components/objects/Person";
import { RefLink, RichText } from "@/components/objects/Preview";
import { useGo, useTabId } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Ico } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Menu, MenuItem } from "@/components/ui/menu";
import { Textarea } from "@/components/ui/textarea";
import { type Draft, type Tracker, useTracker } from "@/data/boards";
import { useBoardTickets, useComments, useMe } from "@/data/queries";
import { Refused, say, UNSURE } from "@/data/server";
import type { Comment, Ticket } from "@/fixtures/data";
import { ago } from "@/lib/format";
import { keptStore, useKept } from "@/state/tabs";

const when = (date: Date) => {
	const said = ago(date);
	return said === "now" ? "just now" : `${said} ago`;
};

/** Asks before something is gone for good. */
export function Confirm({
	title,
	children,
	onYes,
	onClose,
}: {
	title: string;
	children: ReactNode;
	onYes: () => void;
	onClose: () => void;
}) {
	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{title}</DialogTitle>
					<DialogDescription>{children}</DialogDescription>
				</DialogHeader>
				<DialogFooter>
					<Button variant="outline" onClick={onClose}>
						Cancel
					</Button>
					<Button
						onClick={() => {
							onClose();
							onYes();
						}}
					>
						Delete
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

/** For a field while its text is saved. Disabled by itself, it would lose the
 * focus. */
const LOCKED = {
	readOnly: true,
	"aria-disabled": true,
	className: "opacity-50",
};

/** Text being changed. It is kept outside the page until the server took it, so
 * neither a refusal nor a closed drawer loses it. */
function useDraft<T>(id: string, failed: string) {
	const key = `${useTabId()}/draft/${useTracker().org}/${id}`;
	const [draft, setDraft] = useKept<T | undefined>(key, undefined);
	const [saving, setSaving] = useKept(`${key}/saving`, IDLE);
	/** This save. By the time of its answer somebody else may be signed in, who
	 * writes in the same place. Then the answer changes nothing here. */
	const own = useRef(IDLE);
	const isOwn = () => keptStore.state[`${key}/saving`] === own.current;
	const save = useSave(
		[
			saving,
			(next) => {
				if (!next.busy && !isOwn()) return;
				own.current = next;
				setSaving(next);
			},
		],
		failed,
	);
	return {
		draft,
		setDraft,
		...save,
		cancel() {
			setDraft(undefined);
			setSaving(IDLE);
		},
		/** The draft that was sent got its answer, and this is what is left of it.
		 * What was typed since then stays. */
		answered(sent: T, next?: T) {
			if (isOwn() && keptStore.state[key] === sent)
				keptStore.setState((kept) => ({ ...kept, [key]: next }));
		},
	};
}

/** A draft that changes a text which is there already. While it is saved nothing
 * can be typed in it (LOCKED), so the answer is about what it shows. */
function useRewrite(
	id: string,
	failed: string,
	send: (draft: Draft) => Promise<unknown>,
) {
	const { answered, save, ...form } = useDraft<Draft>(id, failed);
	const { draft } = form;
	const submit = async () => {
		if (!draft) return;
		try {
			await send(draft);
			answered(draft);
		} catch (error) {
			const {
				tag,
				message,
				draft: next,
			} = error as Refused & { draft?: Draft };
			if (next) answered(draft, next);
			if (!draft.unsure || UNSURE.includes(tag)) throw error;
			// An earlier save may have arrived, whatever was wrong with this one.
			throw new Refused(
				"Unavailable",
				(next ?? draft).unsure
					? `It is not known whether the earlier save arrived. ${message}`
					: message,
			);
		}
	};
	return { ...form, submit: () => save(submit) };
}

/** Says so when what is written in was removed elsewhere, and goes away. */
function useGone(
	{ gone }: { gone: (key: string) => boolean },
	key: string,
	name: string,
	writing = true,
) {
	useEffect(() => {
		if (!writing) return;
		return () => {
			if (gone(key))
				say(`${name} is no longer there, so nothing more can be saved in it.`);
		};
	}, [gone, key, name, writing]);
}

function TicketTextForm({ t }: { t: Ticket }) {
	const tracker = useTracker();
	const { draft, setDraft, busy, error, cancel, submit } = useRewrite(
		`${t.id}/text`,
		"The ticket was not changed",
		(draft) => tracker.rewriteTicket(t, draft),
	);
	const saved = tracker.savedText(t);
	if (!draft) {
		return (
			<>
				<div className="ticket-h">
					<h1>{saved.title}</h1>
					<Button
						variant="ghost"
						size="sm"
						onClick={() => setDraft({ ...saved, from: saved })}
					>
						<Ico n="square-pen" sm />
						Edit
					</Button>
				</div>
				{saved.body && (
					<p className="body-text">
						<RichText text={saved.body} />
					</p>
				)}
			</>
		);
	}
	return (
		<form
			className="form"
			onSubmit={(e) => {
				e.preventDefault();
				submit();
			}}
		>
			<label htmlFor="edit-title">
				Title
				<Input
					id="edit-title"
					required
					maxLength={500}
					pattern=".*\S.*"
					autoComplete="off"
					autoFocus
					{...(busy && LOCKED)}
					value={draft.title}
					onChange={(e) => setDraft({ ...draft, title: e.target.value })}
				/>
			</label>
			<label htmlFor="edit-body">
				Description
				<Textarea
					id="edit-body"
					maxLength={50_000}
					rows={6}
					{...(busy && LOCKED)}
					value={draft.body}
					onChange={(e) => setDraft({ ...draft, body: e.target.value })}
				/>
			</label>
			<Refusal error={error} />
			<div className="acts">
				<Button type="submit" disabled={busy}>
					{busy ? "Saving" : "Save"}
				</Button>
				<Button variant="ghost" disabled={busy} onClick={cancel}>
					Cancel
				</Button>
			</div>
		</form>
	);
}

/** Where it is among the tickets of its status, and moves within them. */
function PlacePick({ t }: { t: Ticket }) {
	const tracker = useTracker();
	const column = (useBoardTickets(t.boardId) ?? []).filter(
		(c) => c.status === t.status,
	);
	const at = column.findIndex((c) => c.key === t.key);
	const end = column.length - 1;
	const to = (index: number) => () => tracker.moveTicket(t, t.status, index);
	const first = at <= 0 ? "Already first" : undefined;
	const last = at >= end ? "Already last" : undefined;
	return (
		<Menu
			variant="pick"
			label="Place"
			trigger={
				<>
					{at + 1} of {column.length}
					<Ico n="chevron-down" sm />
				</>
			}
		>
			<MenuItem disabled={first} onClick={to(at - 1)}>
				Move up
			</MenuItem>
			<MenuItem disabled={last} onClick={to(at + 1)}>
				Move down
			</MenuItem>
			<MenuItem disabled={first} onClick={to(0)}>
				Move to the top
			</MenuItem>
			<MenuItem disabled={last} onClick={to(end)}>
				Move to the bottom
			</MenuItem>
		</Menu>
	);
}

function TicketFacts({ t }: { t: Ticket }) {
	const tracker = useTracker();
	const column = useBoardTickets(t.boardId) ?? [];
	const row = (label: string, value: ReactNode) => (
		<div>
			<dt>{label}</dt>
			<dd>{value}</dd>
		</div>
	);
	return (
		<dl className="facts edit">
			{row(
				"Status",
				<StatusPick
					board={t.boardId}
					value={t.status}
					onPick={(status) => {
						if (status !== t.status)
							tracker.moveTicket(
								t,
								status,
								column.filter((c) => c.status === status).length,
							);
					}}
				/>,
			)}
			{row("Place", <PlacePick t={t} />)}
			{row(
				"Priority",
				<PriorityPick
					value={t.pri}
					onPick={(pri) => tracker.updateTicket(t, { pri })}
				/>,
			)}
			{row(
				"Assignee",
				<AssigneePick
					value={t.who}
					onPick={(who) => tracker.updateTicket(t, { who })}
				/>,
			)}
			{row(
				"Labels",
				<LabelsPick
					value={t.labels}
					onPick={(label, on) => tracker.setLabel(t, label, on)}
				/>,
			)}
			{row(
				"Start",
				<DateInput
					label="Start"
					value={t.start ?? ""}
					onPick={(start) => tracker.updateTicket(t, { start })}
				/>,
			)}
			{row(
				"Due",
				<DateInput
					label="Due"
					value={t.due ?? ""}
					onPick={(due) => tracker.updateTicket(t, { due })}
				/>,
			)}
			{row("Board", <RefLink id={t.boardId} />)}
			{t.by &&
				t.at &&
				row(
					"Created",
					<>
						{when(t.at)} by <PersonName id={t.by} />
					</>,
				)}
		</dl>
	);
}

function CommentForm({
	draft,
	action,
	busy,
	locked,
	error,
	onChange,
	onSave,
	onCancel,
}: {
	draft: string;
	action: string;
	busy: boolean;
	/** Nothing can be typed while it is saved. */
	locked?: boolean;
	error: string;
	onChange: (text: string) => void;
	onSave: (text: string) => void;
	onCancel?: () => void;
}) {
	return (
		<form
			className="form"
			onSubmit={(e) => {
				e.preventDefault();
				if (draft.trim()) onSave(draft);
			}}
		>
			<Textarea
				aria-label={action}
				placeholder="Write a comment"
				maxLength={50_000}
				{...(busy && locked && LOCKED)}
				value={draft}
				onChange={(e) => onChange(e.target.value)}
			/>
			<Refusal error={error} />
			<div className="acts">
				<Button
					type="submit"
					variant="outline"
					disabled={busy || !draft.trim()}
				>
					{busy ? "Saving" : action}
				</Button>
				{onCancel && (
					<Button variant="ghost" disabled={busy} onClick={onCancel}>
						Cancel
					</Button>
				)}
			</div>
		</form>
	);
}

function CommentItem({
	comment: c,
	comments,
}: {
	comment: Comment;
	comments: ReturnType<Tracker["comments"]>;
}) {
	const me = useMe();
	const { draft, setDraft, busy, error, cancel, submit } = useRewrite(
		c.id,
		"The comment was not changed",
		(draft) => comments.edit(c.id, draft),
	);
	useGone(comments, c.id, "The comment", draft !== undefined);
	const saved = { title: "", body: c.body };
	const [removing, setRemoving] = useState(false);
	return (
		<li className="comment" data-testid="comment">
			<Avatar id={c.by} beside />
			<div>
				<div className="comment-h">
					<b>
						<PersonName id={c.by} />
					</b>
					<span className="faint">
						{when(c.at)}
						{c.edited && ", edited"}
					</span>
					{c.by === me.id && draft === undefined && (
						<span className="acts">
							<button
								type="button"
								className="ib"
								aria-label="Edit comment"
								onClick={() => setDraft({ ...saved, from: saved })}
							>
								<Ico n="square-pen" sm />
							</button>
							<button
								type="button"
								className="ib"
								aria-label="Delete comment"
								onClick={() => setRemoving(true)}
							>
								<Ico n="trash" sm />
							</button>
						</span>
					)}
				</div>
				{draft === undefined ? (
					<p className="body-text">
						<RichText text={c.body} />
					</p>
				) : (
					<CommentForm
						draft={draft.body}
						action="Save comment"
						busy={busy}
						locked
						error={error}
						onChange={(body) => setDraft({ ...draft, body })}
						onCancel={cancel}
						onSave={submit}
					/>
				)}
			</div>
			{removing && (
				<Confirm
					title="Delete this comment?"
					onYes={() => comments.remove(c.id)}
					onClose={() => setRemoving(false)}
				>
					It is gone for everybody. This can't be undone.
				</Confirm>
			)}
		</li>
	);
}

function Comments({ t }: { t: Ticket }) {
	const tracker = useTracker();
	const [comments] = useState(() => tracker.comments(t.id));
	useEffect(() => comments.follow(), [comments]);
	const { loaded, failed } = useStore(comments.state);
	const all = useComments(comments);
	const { draft, setDraft, busy, error, save, answered } = useDraft<string>(
		`${t.id}/comment`,
		"The comment was not saved",
	);
	return (
		<section aria-label="Comments">
			<h2>Comments</h2>
			{loaded ? (
				<>
					{all.length > 0 && (
						<ul className="comments">
							{all.map((c) => (
								<CommentItem key={c.id} comment={c} comments={comments} />
							))}
						</ul>
					)}
					<CommentForm
						draft={draft ?? ""}
						action="Add comment"
						busy={busy}
						error={error}
						onChange={setDraft}
						onSave={(body) =>
							save(async () => {
								await comments.add(body);
								answered(body);
							})
						}
					/>
				</>
			) : failed ? (
				<p className="err" role="alert">
					The comments can't be loaded.{" "}
					<Button variant="ghost" size="sm" onClick={comments.refresh}>
						Try again
					</Button>
				</p>
			) : (
				<p className="faint">Loading</p>
			)}
		</section>
	);
}

/** An open ticket, in the drawer and on its own page. */
export function TicketBody({
	ticket: t,
	children,
}: {
	ticket: Ticket;
	children: ReactNode;
}) {
	const tracker = useTracker();
	const go = useGo();
	const [deleting, setDeleting] = useState(false);
	useGone(tracker, t.key, t.key);
	return (
		<div className="entity" data-testid="ticket">
			<TicketTextForm key={t.id} t={t} />
			<TicketFacts t={t} />
			<Comments key={t.id} t={t} />
			{children}
			<div>
				<Button variant="outline" size="sm" onClick={() => setDeleting(true)}>
					<Ico n="trash" sm />
					Delete ticket
				</Button>
			</div>
			{deleting && (
				<Confirm
					title={`Delete ${t.key}?`}
					onYes={() => {
						tracker.deleteTicket(t);
						// Its own page has nothing left to show.
						if (new URLSearchParams(location.search).get("item") === t.key)
							go({ view: "resources", item: t.boardId });
					}}
					onClose={() => setDeleting(false)}
				>
					"{t.title}" and its comments are gone for everybody. This can't be
					undone.
				</Confirm>
			)}
		</div>
	);
}
