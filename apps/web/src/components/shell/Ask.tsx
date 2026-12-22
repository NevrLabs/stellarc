import { useHotkeys } from "@tanstack/react-hotkeys";
import { useRouterState } from "@tanstack/react-router";
import { useState } from "react";
import { appById } from "@/apps";
import { Composer } from "@/components/home/Composer";
import { Messages } from "@/components/home/SessionView";
import { parseUrl, useOpen } from "@/components/shell/nav";
import { Tip } from "@/components/shell/Tip";
import { Ico } from "@/components/ui/icon";
import {
	Popover,
	PopoverContent,
	PopoverTitle,
	PopoverTrigger,
} from "@/components/ui/popover";
import { useEntities } from "@/data/entities";
import { useSessions, useSidebarItem } from "@/data/queries";
import { reply, startSession } from "@/data/sessions";

/**
 * A small popup for asking an agent about the page you are on. It opens over
 * the sidebar, so the page stays in view, and stays open while you work. What
 * you ask is a normal session: it shows up in Home and continues there.
 */
export function Ask() {
	const [shown, setShown] = useState(false);
	const [sessionId, setSessionId] = useState<string>();
	const session = useSessions()?.find((s) => s.id === sessionId);
	const entities = useEntities();
	const itemAt = useSidebarItem();
	const openLink = useOpen();
	const { peek, ...page } = parseUrl(
		useRouterState({ select: (s) => s.location.href }),
	);
	const entity = entities.get(peek ?? "") ?? entities.get(page.item);
	const app = appById(page.view);
	const at = entity ?? itemAt(page.view, page.item);
	const here = {
		label: at?.label ?? app.label,
		icon: at?.icon ?? app.icon,
		target: entity?.target ?? page,
		ref: entity?.id,
	};
	// Follows you until you send; after that it's what the session is about.
	const about = session?.about ?? here;
	useHotkeys([{ hotkey: "Mod+J", callback: () => setShown((s) => !s) }]);

	return (
		<Popover
			open={shown}
			onOpenChange={(next, { reason }) => {
				// Clicking around the app must not close it.
				if (reason !== "outside-press" && reason !== "focus-out") {
					setShown(next);
				}
			}}
		>
			<Tip label="Ask an agent (Ctrl J)" side="right">
				<PopoverTrigger
					data-testid="ask"
					render={<button type="button" className="v" />}
				>
					<Ico n="sparkles" />
					<span className="lb">Ask an agent</span>
				</PopoverTrigger>
			</Tip>
			<PopoverContent
				side="right"
				align="end"
				sideOffset={16}
				className="w-80"
				data-testid="ask-popup"
			>
				<div className="ask">
					<div className="ask-h">
						<PopoverTitle>Ask</PopoverTitle>
						<span className="chip">
							<Ico n={about.icon} sm />
							<span className="t">{about.label}</span>
						</span>
						<span className="sp" />
						{session && (
							<>
								<button
									type="button"
									className="ib"
									aria-label="Ask something else"
									onClick={() => setSessionId(undefined)}
								>
									<Ico n="plus" sm />
								</button>
								<a
									className="ib"
									{...openLink({ view: "home", item: session.id })}
								>
									<Ico n="arrow-up-right" sm />
									<span className="sr-only">Open in Home</span>
								</a>
							</>
						)}
						<button
							type="button"
							className="ib"
							aria-label="Close"
							onClick={() => setShown(false)}
						>
							<Ico n="x" sm />
						</button>
					</div>
					{session && (
						<div className="ask-log">
							{/* One child in a reversed column: it stays on the latest. */}
							<div>
								<Messages session={session} />
							</div>
						</div>
					)}
					<Composer
						key={sessionId}
						by={entities.get(sessionId ?? "")?.by}
						keep={`ask/${sessionId ?? "new"}`}
						autoFocus
						placeholder={session ? "Reply" : "Ask about this page"}
						onSend={(text, by) =>
							session
								? reply(session.id, text)
								: setSessionId(startSession(text, by, here))
						}
					/>
				</div>
			</PopoverContent>
		</Popover>
	);
}
