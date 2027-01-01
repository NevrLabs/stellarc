import {
	type RefObject,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { RunDetail } from "@/components/agents/RunDetail";
import { Composer } from "@/components/home/Composer";
import { SessionActions, useNow } from "@/components/home/SessionActions";
import { Facts, RefLink, RichText } from "@/components/objects/Preview";
import { useGo, useOpen, useTabId } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyTitle,
} from "@/components/ui/empty";
import { Ico } from "@/components/ui/icon";
import { useEntities } from "@/data/entities";
import { useSessions } from "@/data/queries";
import { answerApproval, reply, startSession } from "@/data/sessions";
import type { Message, Session } from "@/fixtures/sessions";

const total = (files: { add: number; del: number }[], k: "add" | "del") =>
	files.reduce((n, f) => n + f[k], 0);

function MessageRow({ m }: { m: Message }) {
	switch (m.from) {
		case "user":
			return (
				<div className="msg-user">
					<RichText text={m.text} />
				</div>
			);
		case "agent":
			return (
				<p className="msg-agent">
					<RichText text={m.text} />
				</p>
			);
		case "work":
			return (
				<details className="worklog">
					<summary>{m.label}</summary>
					<ul>
						{m.steps.map((s) => (
							<li key={s}>{s}</li>
						))}
					</ul>
				</details>
			);
		case "changes":
			return (
				<div className="changes">
					<div>
						<b>{m.files.length} changed files</b>
						<span className="add">+{total(m.files, "add")}</span>
						<span className="del">-{total(m.files, "del")}</span>
					</div>
					{m.files.map((f) => (
						<div key={f.path}>
							<span className="mono">{f.path}</span>
							<span className="add">+{f.add}</span>
							<span className="del">-{f.del}</span>
						</div>
					))}
				</div>
			);
	}
}

/** The conversation itself; shared by the session page and the Ask popup. */
export function Messages({ session }: { session: Session }) {
	return (
		<>
			{session.messages.map((m) => (
				<div className="msg" data-msg={m.id} key={m.id}>
					<MessageRow m={m} />
				</div>
			))}
			{(session.messages.at(-1)?.from === "user" ||
				session.status === "idle") && (
				<p className="faint" role="status">
					Saved here only. No agent is connected yet.
				</p>
			)}
		</>
	);
}

function Approval({ session }: { session: Session }) {
	return (
		<section className="approval" aria-label="Approval needed">
			<b>Allow this command?</b>
			<code>{session.approval}</code>
			<p>This is sample data. Nothing will run, whichever you pick.</p>
			<div>
				<Button onClick={() => answerApproval(session.id, true)}>
					Allow once
				</Button>
				<Button
					variant="outline"
					onClick={() => answerApproval(session.id, false)}
				>
					Decline
				</Button>
			</div>
		</section>
	);
}

const PLACES = "stellarc.reading";
/** The message at the top of the view, and how far it is from the top. */
type Place = { id: string; offset: number };

function readPlaces(): Record<string, Place> {
	try {
		return JSON.parse(localStorage.getItem(PLACES) ?? "{}") ?? {};
	} catch {
		return {};
	}
}

function savePlace(sessionId: string, place?: Place) {
	try {
		const { [sessionId]: _, ...rest } = readPlaces();
		localStorage.setItem(
			PLACES,
			JSON.stringify(place ? { ...rest, [sessionId]: place } : rest),
		);
	} catch {
		// No storage: the session opens on its latest message.
	}
}

const topOf = (el: Element) => el.getBoundingClientRect().top;

/** The page a session was started from. */
function AskedFrom({ about }: { about: NonNullable<Session["about"]> }) {
	const open = useOpen();
	return (
		<p className="msg-about">
			Asked from{" "}
			{about.ref ? (
				<RefLink id={about.ref} />
			) : (
				<a className="ref" {...open(about.target)}>
					<Ico n={about.icon} sm />
					<span>{about.label}</span>
				</a>
			)}
		</p>
	);
}

/**
 * The scrolling conversation. It reopens where you stopped reading, or on the
 * latest message if you had read to the end (agent-view-contracts.md, A5).
 * After that only you move it: by scrolling, or by sending from this page.
 */
function Thread({
	session,
	sent,
}: {
	session: Session;
	/** Set when the next message is one sent from this page. */
	sent: RefObject<boolean>;
}) {
	const ref = useRef<HTMLDivElement>(null);
	const shown = useRef<string>(undefined);
	const atEnd = useRef(true);
	const [behind, setBehind] = useState(false);
	const last = session.messages.at(-1)?.id;

	const measure = useCallback(() => {
		const el = ref.current;
		if (!el) return;
		atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
		setBehind(!atEnd.current);
	}, []);

	const toEnd = () => {
		if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
	};

	useLayoutEffect(() => {
		const el = ref.current;
		if (!el || shown.current === last) return;
		const opening = shown.current === undefined;
		shown.current = last;
		const place = opening ? readPlaces()[session.id] : undefined;
		const row =
			place && el.querySelector(`[data-msg="${CSS.escape(place.id)}"]`);
		if (row) el.scrollTop += topOf(row) - topOf(el) - place.offset;
		else if (opening || atEnd.current || sent.current) {
			el.scrollTop = el.scrollHeight;
		}
		sent.current = false;
		measure();
	}, [session.id, last, sent, measure]);

	// Sizes change without a scroll: the window, the composer, an opened log.
	useEffect(() => {
		const el = ref.current;
		if (!el?.firstElementChild) return;
		const ro = new ResizeObserver((entries) => {
			if (atEnd.current && entries.some((e) => e.target === el)) {
				el.scrollTop = el.scrollHeight;
			}
			measure();
		});
		ro.observe(el);
		ro.observe(el.firstElementChild);
		return () => ro.disconnect();
	}, [measure]);

	const onScroll = () => {
		const el = ref.current;
		if (!el) return;
		measure();
		const row = [...el.querySelectorAll<HTMLElement>("[data-msg]")].find(
			(r) => r.getBoundingClientRect().bottom > topOf(el),
		);
		savePlace(
			session.id,
			atEnd.current || !row?.dataset.msg
				? undefined
				: { id: row.dataset.msg, offset: topOf(row) - topOf(el) },
		);
	};

	return (
		<div className="thread-box">
			<div
				className="thread"
				data-testid="thread"
				ref={ref}
				onScroll={onScroll}
			>
				<div className="lane">
					{session.about && <AskedFrom about={session.about} />}
					<Messages session={session} />
				</div>
			</div>
			{behind && (
				<div className="latest">
					<Button variant="outline" onClick={toEnd}>
						<Ico n="chevron-down" sm />
						Latest
					</Button>
				</div>
			)}
		</div>
	);
}

export function SessionView({
	id,
	context,
}: {
	id: string;
	/** Show what the agent was given instead of the conversation. */
	context: boolean;
}) {
	const session = useSessions()?.find((s) => s.id === id);
	const entity = useEntities().get(id);
	const sent = useRef(false);
	const open = useOpen();
	const now = useNow();

	if (!session || !entity) {
		return (
			<main className="work">
				<div className="toolbar" />
				<Empty>
					<EmptyHeader>
						<EmptyTitle>Session not found</EmptyTitle>
						<EmptyDescription>
							Sessions you start here are kept until you reload.
						</EmptyDescription>
					</EmptyHeader>
				</Empty>
			</main>
		);
	}
	const { view, item } = entity.target;
	return (
		<main className="work">
			<div className="toolbar">
				<div className="crumbs">
					{session.repoId && (
						<>
							<RefLink id={session.repoId} />
							<span>/</span>
						</>
					)}
					<b>{session.title}</b>
				</div>
				<span className="sp" />
				<span className="owner">
					<RefLink id={session.agentId} text={entity.by} />
				</span>
				<SessionActions s={session} now={now} />
				<nav className="seg" aria-label="Session views">
					<a
						className={context ? "" : "on"}
						aria-current={context ? undefined : "page"}
						{...open({ view, item })}
					>
						Chat
					</a>
					<a
						className={context ? "on" : ""}
						aria-current={context ? "page" : undefined}
						{...open({ view, item, bview: "context" })}
					>
						Context
					</a>
				</nav>
			</div>
			{context ? (
				<RunDetail item={id} />
			) : (
				<div className="session" data-testid="session">
					<Thread session={session} sent={sent} />
					<div className="lane dock">
						{session.approval && <Approval session={session} />}
						<Composer
							placeholder="Reply, or ask for changes"
							by={entity.by}
							keep={`session/${id}`}
							onSend={(text) => {
								sent.current = true;
								reply(id, text);
							}}
						/>
					</div>
					<aside className="session-info" aria-label="Session details">
						<Facts
							facts={entity.facts.filter(
								(f) => f.label !== "Agent" && f.label !== "Acting as",
							)}
						/>
					</aside>
				</div>
			)}
		</main>
	);
}

export function NewSession() {
	const go = useGo();
	const tab = useTabId();
	return (
		<main className="work">
			<div className="toolbar">
				<div className="crumbs">
					<b>New session</b>
				</div>
			</div>
			<div className="newsession" data-testid="new-session">
				<h1>What should we work on?</h1>
				<Composer
					keep={`${tab}/new`}
					autoFocus
					placeholder="Describe a task, or ask a question"
					onSend={(text, by) =>
						go({ view: "home", item: startSession(text, by) })
					}
				/>
			</div>
		</main>
	);
}
