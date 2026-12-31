import { useNavigate, useRouterState } from "@tanstack/react-router";
import { useStore } from "@tanstack/react-store";
import { type ReactNode, useEffect, useLayoutEffect, useState } from "react";
import { parseUrl } from "@/components/shell/nav";
import { ThemeSync } from "@/components/shell/ThemeSync";
import { Button, buttonVariants } from "@/components/ui/button";
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyTitle,
} from "@/components/ui/empty";
import { Ico } from "@/components/ui/icon";
import { openTracker, TrackerContext, useTracker } from "@/data/boards";
import { useCurrentOrg } from "@/data/queries";
import { noticeStore, say } from "@/data/server";
import { SAMPLE } from "@/lib/sample";
import { lastOrg, orgStore } from "@/state/org";
import {
	followSession,
	loadSession,
	type Session,
	sessionStore,
	signOut,
} from "@/state/session";

/*
 * What stands in front of the app: who is signed in, which organization is
 * open, and whether its data is here. Nothing behind it has to ask.
 */

export function Message({
	title,
	children,
	action,
}: {
	title: string;
	children?: ReactNode;
	action?: ReactNode;
}) {
	return (
		<Empty>
			<EmptyHeader>
				<EmptyTitle>{title}</EmptyTitle>
				{children && <EmptyDescription>{children}</EmptyDescription>}
			</EmptyHeader>
			{action && <EmptyContent>{action}</EmptyContent>}
		</Empty>
	);
}

/** A page load: it leads to Stellarc Auth and back to this address. */
function SignIn() {
	const { pathname, search } = window.location;
	return (
		<a
			className={buttonVariants()}
			href={`/auth/sign-in?return=${encodeURIComponent(pathname + search)}`}
		>
			Sign in
		</a>
	);
}

function SessionMessage({ session }: { session: Session }) {
	switch (session.is) {
		case "loading":
			return <Message title="Loading" />;
		case "leaving":
			return <Message title="Signing out" />;
		case "out":
			return (
				<Message title="You're signed out" action={<SignIn />}>
					{session.note ?? "Sign in to see your organization's boards."}
				</Message>
			);
		case "unsure":
			return (
				<Message
					title="Signing out was not confirmed"
					action={<Button onClick={signOut}>Sign out again</Button>}
				>
					{session.note}
				</Message>
			);
		case "unreachable":
			return (
				<Message
					title="The server can't be reached"
					action={<Button onClick={loadSession}>Try again</Button>}
				>
					It didn't say who is signed in. Nothing you saved is affected.
				</Message>
			);
		case "in":
			// The address is about to name one.
			if (session.me.orgs.length) return <Message title="Loading" />;
			return (
				<Message
					title="You're not in an organization yet"
					action={
						<Button variant="outline" onClick={signOut}>
							Sign out
						</Button>
					}
				>
					Ask an administrator of this server to add {session.me.email}, then
					sign in again.
				</Message>
			);
	}
}

/** The address says which organization is open. If it names none, it gets the
 * last one. */
function useOpenOrg(session: Session) {
	const navigate = useNavigate();
	const named = useRouterState({
		select: (s) => parseUrl(s.location.href).org,
	});
	const orgs = session.is === "in" ? session.me.orgs : [];
	const wanted = named ?? lastOrg(orgs);
	useLayoutEffect(() => {
		if (named) orgStore.setState(() => named);
		else if (wanted)
			navigate({
				to: ".",
				search: (search) => ({ ...search, org: wanted }),
				replace: true,
				state: true,
			});
	}, [named, wanted, navigate]);
	const org = useStore(orgStore);
	// Never the page of one organization with the data of another.
	return SAMPLE || (orgs.length && named === org) ? org : "";
}

/** Keeps one organization's data, from when it is opened until it is left. */
function OrgData({
	person,
	org,
	children,
}: {
	person: string;
	org: string;
	children: ReactNode;
}) {
	const [tracker] = useState(() => openTracker({ person, org }, SAMPLE));
	useEffect(() => {
		say("");
		return tracker.follow();
	}, [tracker]);
	return <TrackerContext value={tracker}>{children}</TrackerContext>;
}

/** Shows the app to somebody who is signed in, and to anyone else why not. */
export function SignedIn({ children }: { children: ReactNode }) {
	const session = useStore(sessionStore);
	const org = useOpenOrg(session);
	useEffect(() => (SAMPLE ? undefined : followSession()), []);
	return (
		<>
			<ThemeSync />
			{session.is === "in" && org ? (
				// Another organization or person is another app: nothing carries over.
				<OrgData
					key={SAMPLE ? "" : `${session.me.id}/${org}`}
					person={session.me.id}
					org={org}
				>
					{children}
				</OrgData>
			) : (
				<main id="app" data-testid="gate">
					<SessionMessage session={session} />
				</main>
			)}
		</>
	);
}

/** The page, once the organization's data is here, and until then why not. */
export function Loaded({ children }: { children: ReactNode }) {
	const tracker = useTracker();
	const { loaded, failed } = useStore(tracker.state);
	const member = useCurrentOrg() !== undefined;
	if (loaded && failed !== "denied") return children;
	return (
		<main className="work" data-testid="org-state">
			<div className="toolbar" />
			{failed && !member ? (
				<Message
					title="You're not in this organization"
					action={<Button onClick={loadSession}>Try again</Button>}
				>
					Choose another one at the top left, or ask one of its administrators
					to add you.
				</Message>
			) : failed === "denied" ? (
				<Message
					title="You can't see this organization's boards"
					action={<Button onClick={loadSession}>Try again</Button>}
				>
					You don't have permission. Ask one of its administrators.
				</Message>
			) : failed ? (
				<Message
					title="The boards can't be loaded"
					action={<Button onClick={tracker.refresh}>Try again</Button>}
				>
					The server can't be reached or has a problem. What is on the boards is
					not affected.
				</Message>
			) : (
				<Message title="Loading" />
			)}
		</main>
	);
}

/** What went wrong last, over the bottom of the page. */
export function Notices() {
	const notice = useStore(noticeStore);
	const tracker = useTracker();
	const { loaded, failed } = useStore(tracker.state);
	return (
		<div className="notices" role="alert">
			{notice && (
				<div className="notice" data-testid="notice">
					<Ico n="alert-octagon" sm />
					<span>{notice}</span>
					<button
						type="button"
						className="ib"
						aria-label="Close message"
						onClick={() => say("")}
					>
						<Ico n="x" sm />
					</button>
				</div>
			)}
			{loaded && failed === "error" && (
				<div className="notice" data-testid="stale">
					<Ico n="alert-octagon" sm />
					<span>
						The server can't be reached. What you see may be out of date.
					</span>
					<Button variant="ghost" size="sm" onClick={tracker.refresh}>
						Try again
					</Button>
				</div>
			)}
		</div>
	);
}
