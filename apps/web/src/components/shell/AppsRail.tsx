import { useStore } from "@tanstack/react-store";
import { APPS, appById } from "@/apps";
import { AccountSwitcher, UserMenu } from "@/components/shell/AccountMenus";
import { Ask } from "@/components/shell/Ask";
import { CommandPalette } from "@/components/shell/CommandPalette";
import { type parseUrl, type Target, useOpen } from "@/components/shell/nav";
import { Tip } from "@/components/shell/Tip";
import { Ico } from "@/components/ui/icon";
import { useApps, useInbox } from "@/data/queries";
import { siteOf } from "@/fixtures/apps";
import { SAMPLE } from "@/lib/sample";
import { prefsStore, RAIL } from "@/state/prefs";

/**
 * Where you are at the top, then Home, search and inbox, the other apps, and
 * the apps your organization added. Asking an agent, settings and you are at the bottom.
 */
export function AppsRail({ at }: { at: ReturnType<typeof parseUrl> }) {
	const open = useOpen();
	const wide = useStore(prefsStore, (s) => s.rail === RAIL.sidebar);
	const custom = useApps() ?? [];
	const unread = (useInbox() ?? []).filter((n) => n.unread).length;

	const link = (
		key: string,
		label: string,
		icon: string,
		on: boolean,
		target: Target,
	) => (
		<Tip key={key} label={label} side="right">
			<a
				className={`v ${on ? "on" : ""}`}
				aria-current={on ? "page" : undefined}
				data-testid={`rail-${key}`}
				{...open(target)}
			>
				<Ico n={icon} />
				<span className="lb">{label}</span>
			</a>
		</Tip>
	);
	const appLink = ({ id, label, icon }: (typeof APPS)[number]) =>
		link(id, label, icon, at.view === id && !made(at.item), { view: id });
	const made = (item: string) => custom.some((a) => a.id === item);
	const [home, ...rest] = APPS.filter((a) => !a.pinned);

	return (
		<nav className="rail" aria-label="Apps" data-wide={wide || undefined}>
			<AccountSwitcher />
			<div className="rail-apps">
				{appLink(home)}
				<CommandPalette />
				{SAMPLE && (
					<Tip label="Inbox" side="right">
						<a
							className="v"
							data-testid="inbox-button"
							{...open({ view: "home", item: "inbox" })}
						>
							<Ico n="inbox" />
							<span className="lb" aria-hidden="true">
								Inbox
							</span>
							<span className="sr-only">
								{unread ? `Inbox, ${unread} unread` : "Inbox"}
							</span>
							{unread > 0 && (
								<span className="badge" aria-hidden="true">
									{unread}
								</span>
							)}
						</a>
					</Tip>
				)}
				{rest.filter((a) => a.id !== "apps").map(appLink)}
				{SAMPLE && <hr />}
				{custom.map((a) => {
					const site = siteOf(a);
					// An app with its own site opens there; you are already signed in.
					if (site) {
						return (
							<Tip key={a.id} label={`${a.name}, opens its site`} side="right">
								<a
									className="v"
									data-testid={`rail-${a.id}`}
									href={site.url}
									target="_blank"
									rel="noopener"
								>
									<Ico n={a.icon} />
									<span className="lb">{a.name}</span>
									<span className="ext">
										<Ico n="arrow-up-right" sm />
									</span>
								</a>
							</Tip>
						);
					}
					return link(a.id, a.name, a.icon, at.item === a.id, {
						view: "apps",
						item: a.id,
					});
				})}
				{SAMPLE && appLink(appById("apps"))}
			</div>
			{SAMPLE && <Ask />}
			{APPS.filter((a) => a.pinned).map(appLink)}
			<UserMenu />
		</nav>
	);
}
