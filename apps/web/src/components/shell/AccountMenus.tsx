import { useStore } from "@tanstack/react-store";
import { Fragment } from "react";
import { useOpen } from "@/components/shell/nav";
import { Ico } from "@/components/ui/icon";
import { Menu, MenuGroup, MenuItem, MenuSeparator } from "@/components/ui/menu";
import { useCurrentOrg, useOrgs } from "@/data/queries";
import { me } from "@/fixtures/data";
import { orgStore } from "@/state/org";
import { themeStore, toggleTheme } from "@/state/theme";

/**
 * Top left: server, then the account signed in to it, then its organizations.
 * One list rather than nested menus, so any organization is one click away.
 */
export function AccountSwitcher() {
	const orgs = useOrgs() ?? [];
	const open = useOpen();
	const current = useCurrentOrg();
	const signIn = (o: (typeof orgs)[number]) => `${o.server} ${o.account}`;
	const signIns = [...new Set(orgs.map(signIn))].map((key) =>
		orgs.filter((o) => signIn(o) === key),
	);
	return (
		<Menu
			variant="org"
			side="right"
			label={
				current
					? `${current.name}, ${current.server}`
					: "Server, account and organization"
			}
			trigger={
				<>
					<span className="mark" aria-hidden="true">
						{current?.initials}
					</span>
					<span className="lb" aria-hidden="true">
						{current?.name}
					</span>
				</>
			}
		>
			{signIns.map((list) => (
				<Fragment key={signIn(list[0])}>
					<MenuGroup label={list[0].server} detail={list[0].account}>
						{list.map((org) => (
							<MenuItem
								key={org.id}
								selected={org.id === current?.id}
								onClick={() => orgStore.setState(() => org.id)}
							>
								<span className="mark sm" aria-hidden="true">
									{org.initials}
								</span>
								{org.name}
							</MenuItem>
						))}
					</MenuGroup>
					<MenuSeparator />
				</Fragment>
			))}
			<MenuItem link={open({ view: "settings", item: "sign-in" })}>
				<Ico n="plus" sm />
				Add server or account
			</MenuItem>
		</Menu>
	);
}

export function UserMenu() {
	const { theme } = useStore(themeStore);
	return (
		<Menu
			align="end"
			side="right"
			variant="avatar"
			label={me.name}
			trigger={
				<span data-testid="avatar-initials" aria-hidden="true">
					{me.initials}
				</span>
			}
		>
			<div className="px-2 py-1.5">
				<div className="font-medium">{me.name}</div>
				<div className="text-xs text-faint">{me.email}</div>
			</div>
			<MenuSeparator />
			<MenuItem onClick={toggleTheme}>
				<Ico n={theme === "dark" ? "sun" : "moon"} sm />
				{theme === "dark" ? "Light mode" : "Dark mode"}
			</MenuItem>
		</Menu>
	);
}
