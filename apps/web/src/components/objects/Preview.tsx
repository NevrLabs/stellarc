import { useRouter, useRouterState } from "@tanstack/react-router";
import {
	type MouseEvent,
	type ReactElement,
	useCallback,
	useEffect,
	useRef,
} from "react";
import { TicketBody } from "@/components/board/TicketBody";
import { AttachmentView } from "@/components/objects/AttachmentView";
import { PersonName } from "@/components/objects/Person";
import { CopyButton } from "@/components/shell/CopyButton";
import { parseUrl, urlOf, useGo, useOpen } from "@/components/shell/nav";
import { Tip } from "@/components/shell/Tip";
import {
	HoverCard,
	HoverCardContent,
	HoverCardTrigger,
} from "@/components/ui/hover-card";
import { Ico } from "@/components/ui/icon";
import { type Entity, useEntities } from "@/data/entities";
import { useSidebarItem, useTickets } from "@/data/queries";
import { ATTACHMENT, attachmentIn } from "@/lib/attachments";
import { SAMPLE } from "@/lib/sample";

/*
 * One way to look at anything. Hover a link for a card, click it for a drawer
 * beside the page, open its own page from there or with a new-tab click.
 */

/** The link that opened the drawer. Focus goes back to it on close. */
let opener: HTMLElement | null = null;

/** Opens, changes or closes the drawer on the current page, in its own tab. */
function useSetPeek() {
	const router = useRouter();
	const go = useGo();
	return useCallback(
		(peek?: string) => {
			const { href, state } = router.state.location;
			return go({ ...parseUrl(href), peek }, { tab: state.tab });
		},
		[router, go],
	);
}

export const usePeeking = () =>
	useRouterState({ select: (s) => parseUrl(s.location.href).peek });

/** Places to work in, not something to glance at: they open directly. */
const PLACES = new Set(["Board", "App", "Workflow", "Run"]);

/** Link props for an entity by id. The href is always its own page. */
export function usePeek() {
	const entities = useEntities();
	const router = useRouter();
	const setPeek = useSetPeek();
	const open = useOpen();
	const peeking = usePeeking();
	return (id: string) => {
		const entity = entities.get(id);
		if (!entity) return {};
		const link = open(entity.target);
		if (PLACES.has(entity.kind)) return link;
		return {
			...link,
			"aria-current": peeking === id || undefined,
			onClick: (e: MouseEvent<HTMLElement>) => {
				if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) {
					return link.onClick(e);
				}
				e.preventDefault();
				if (!e.currentTarget.closest(".peek")) opener = e.currentTarget;
				// A link to what is already shown, in the drawer or behind it.
				const { peek, item } = parseUrl(router.state.location.href);
				setPeek(id === peek || id === item ? undefined : id);
			},
		};
	};
}

function EntityIcon({ entity }: { entity: Entity }) {
	return entity.status ? (
		<span className={`st ${entity.status}`} />
	) : (
		<Ico n={entity.icon} sm />
	);
}

/** Shows an entity's card when its child link is hovered or focused. */
export function HoverPreview({
	id,
	side,
	children,
}: {
	id: string;
	side?: "right";
	children: ReactElement;
}) {
	const entity = useEntities().get(id);
	const peeking = usePeeking();
	if (!entity) return children;
	return (
		<HoverCard>
			<HoverCardTrigger delay={350} render={children} />
			{/* The drawer already shows more than the card would. */}
			{peeking !== id && (
				<HoverCardContent
					side={side ?? "bottom"}
					align="start"
					data-testid="hover-card"
				>
					<div className="hcard">
						<div className="hcard-k">
							<EntityIcon entity={entity} />
							{entity.kind}
							{entity.short && <span className="k">{entity.short}</span>}
							{entity.updated && <span className="when">{entity.updated}</span>}
						</div>
						<b>{entity.label}</b>
						{entity.body && (
							<p>
								<RichText text={entity.body} plain />
							</p>
						)}
						<dl className="facts">
							{entity.facts.slice(0, 3).map((f) => (
								<div key={f.label + f.value}>
									<dt>{f.label}</dt>
									<dd>{f.who ? <PersonName id={f.who} /> : f.value}</dd>
								</div>
							))}
						</dl>
					</div>
				</HoverCardContent>
			)}
		</HoverCard>
	);
}

/** An inline link to anything with an id. */
export function RefLink({ id, text }: { id: string; text?: string }) {
	const entity = useEntities().get(id);
	const peek = usePeek();
	if (!entity) return <span className="faint">{text ?? id}</span>;
	return (
		<HoverPreview id={id}>
			<a className="ref" data-ref={id} {...peek(id)}>
				<EntityIcon entity={entity} />
				<span>{text ?? entity.short ?? entity.label}</span>
			</a>
		</HoverPreview>
	);
}

const RICH = new RegExp(
	`(${ATTACHMENT.source}|\\[\\[[^\\]]+\\]\\]|\`[^\`]+\`)`,
);
/** Text with `[[id]]` links, `code`, pictures and files. Plain has only their
 * names, for cards. */
export function RichText({ text, plain }: { text: string; plain?: boolean }) {
	const entities = useEntities();
	return text.split(RICH).map((part, i) => {
		const key = `${i}${part}`;
		// What fits is at every second place.
		if (i % 2 === 0) return part;
		if (part.startsWith("`")) return <code key={key}>{part.slice(1, -1)}</code>;
		// The name of a file may begin with a bracket as well.
		if (!/^\[\[[^\]]+\]\]$/.test(part)) {
			const of = attachmentIn(part);
			if (plain) return ` ${of.name} `;
			return <AttachmentView key={key} of={of} text={part} />;
		}
		const id = part.slice(2, -2);
		if (!plain) return <RefLink key={key} id={id} />;
		return entities.get(id)?.short ?? entities.get(id)?.label ?? id;
	});
}

export function Facts({ facts }: { facts: Entity["facts"] }) {
	return (
		<dl className="facts">
			{facts.map((f) => (
				<div key={f.label + f.value}>
					<dt>{f.label}</dt>
					<dd>
						{f.ref ? (
							<RefLink id={f.ref} text={f.value} />
						) : f.who ? (
							<PersonName id={f.who} />
						) : (
							f.value
						)}
					</dd>
				</div>
			))}
		</dl>
	);
}

/** What the drawer and the full page both show. */
function EntityBody({ entity }: { entity: Entity }) {
	const entities = useEntities();
	const open = useOpen();
	// Links work both ways: this lists everything that mentions the entity.
	const mentions = [...entities.values()].filter((e) =>
		e.refs.includes(entity.id),
	);
	const live =
		entity.kind === "Ticket"
			? mentions.find((e) => e.kind === "Session" && e.status === "run")
			: undefined;
	const linked = mentions.filter((e) => e !== live);
	const mentioned = linked.length > 0 && (
		<section>
			<h2>Mentioned in</h2>
			{linked.map((e) => (
				<div className="linked" key={e.id}>
					<RefLink id={e.id} text={e.label} />
					<span className="faint">{e.kind}</span>
				</div>
			))}
		</section>
	);
	const ticket = useTickets()?.find((t) => t.key === entity.id);
	// Only a server keeps comments and says what may be changed.
	if (ticket && !SAMPLE)
		return <TicketBody ticket={ticket}>{mentioned}</TicketBody>;
	return (
		<div className="entity">
			<h1>{entity.label}</h1>
			<Facts facts={entity.facts} />
			{entity.body && (
				<p className="body-text">
					<RichText text={entity.body} />
				</p>
			)}
			{live && (
				<a className="live-card" {...open(live.target)}>
					<span className="st run" />
					<span>
						<b>{live.by} is working on this</b>
						<small>{live.label}. Open the session.</small>
					</span>
					<Ico n="chevron-right" sm />
				</a>
			)}
			{mentioned}
			{entity.owner && (
				<p className="faint">Contents aren't connected to live data yet.</p>
			)}
		</div>
	);
}

/** Everything about an entity, on its own page. */
export function EntityPage({ entity }: { entity: Entity }) {
	const open = useOpen();
	const { view } = entity.target;
	const parent = useSidebarItem()(view, entity.parent ?? "");
	return (
		<main className="work">
			<div className="toolbar">
				<div className="crumbs">
					{parent ? (
						<a {...open({ view, item: parent.id })}>{parent.label}</a>
					) : (
						<span>{entity.kind}</span>
					)}
					<Ico n="chevron-right" sm />
					<b>{entity.short ?? entity.label}</b>
				</div>
			</div>
			<div className="vp">
				<div className="pad" data-testid="entity-page">
					<EntityBody entity={entity} />
				</div>
			</div>
		</main>
	);
}

/** The preview drawer: `?peek=<id>` on any page. */
export function PeekDrawer() {
	const { peek = "", item } = parseUrl(
		useRouterState({ select: (s) => s.location.href }),
	);
	const found = useEntities().get(peek);
	// The page itself isn't previewed beside itself.
	const entity = peek === item ? undefined : found;
	const id = entity?.id;
	const shown = Boolean(entity);
	const setPeek = useSetPeek();
	const open = useOpen();
	const ref = useRef<HTMLElement>(null);

	// Follow the click into the drawer. A page that loads with one open keeps
	// its own focus.
	useEffect(() => {
		if (id && opener) ref.current?.focus({ preventScroll: true });
	}, [id]);

	useEffect(() => {
		if (!shown) return;
		// Capture phase, to see which popups are still open: they get Escape first.
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape" || e.isComposing) return;
			const popup =
				"[data-open]:is([role=dialog], [role=menu], [data-slot=hover-card-content])";
			if (!document.querySelector(popup)) setPeek();
		};
		window.addEventListener("keydown", onKey, true);
		return () => {
			window.removeEventListener("keydown", onKey, true);
			// Only if focus went away with the drawer.
			const { activeElement, body } = document;
			if (!activeElement || activeElement === body) opener?.focus();
			opener = null;
		};
	}, [shown, setPeek]);

	if (!entity) return null;
	return (
		<aside
			className="peek"
			aria-label={`Preview of ${entity.label}`}
			data-testid="peek"
			tabIndex={-1}
			ref={ref}
		>
			<div className="toolbar">
				<span className="k">{entity.short ?? entity.kind}</span>
				<span className="sp" />
				<Tip label="Open page" side="bottom">
					<a className="ib" {...open(entity.target)}>
						<Ico n="arrow-up-right" sm />
						<span className="sr-only">Open page</span>
					</a>
				</Tip>
				{/* ponytail: on desktop this is the app's own origin; use the chosen
				 * server's address once the account switcher drives connections. */}
				<CopyButton
					key={entity.id}
					label="Copy link"
					text={() =>
						new URL(urlOf(entity.target), window.location.origin).href
					}
				/>
				<Tip label="Close (Esc)" side="bottom">
					<button
						type="button"
						className="ib"
						aria-label="Close preview"
						onClick={() => setPeek()}
					>
						<Ico n="x" sm />
					</button>
				</Tip>
			</div>
			<div
				className="vp"
				key={entity.id}
				data-scroll-restoration-id={`peek-${entity.id}`}
			>
				<EntityBody entity={entity} />
			</div>
		</aside>
	);
}
