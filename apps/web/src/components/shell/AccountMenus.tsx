import { useStore } from "@tanstack/react-store";
import { Fragment } from "react";
import { useOpen } from "@/components/shell/nav";
import { Ico } from "@/components/ui/icon";
import { Menu, MenuGroup, MenuItem, MenuSeparator } from "@/components/ui/menu";
import { useCurrentOrg, useOrgs } from "@/data/queries";
import { me } from "@/fixtures/data";
import { authClient, useSession } from "@/lib/auth";
import { orgStore } from "@/state/org";
import { themeStore, toggleTheme } from "@/state/theme";

function initialsOf(name: string): string {
	return name
		.split(/\s+/)
		.map((p) => p[0])
		.join("")
		.slice(0, 2)
		.toUpperCase();
}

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
	const { data: session } = useSession();
	const { theme } = useStore(themeStore);
	const user = session?.user;
	const name = user?.name ?? me.name;
	const email = user?.email ?? me.email;
	const initials = user ? initialsOf(name) : me.initials;
	return (
		<Menu
			align="end"
			side="right"
			variant="avatar"
			label={name}
			trigger={
				<span data-testid="avatar-initials" aria-hidden="true">
					{initials}
				</span>
			}
		>
			<div className="px-2 py-1.5">
				<div className="font-medium">{name}</div>
				<div className="text-xs text-faint">{email}</div>
			</div>
			<MenuSeparator />
			<MenuItem onClick={toggleTheme}>
				<Ico n={theme === "dark" ? "sun" : "moon"} sm />
				{theme === "dark" ? "Light mode" : "Dark mode"}
			</MenuItem>
			{user ? (
				<MenuItem onClick={() => authClient.signOut()}>
					<Ico n="arrow-up-right" sm />
					Sign out
				</MenuItem>
			) : (
				<MenuItem
					onClick={() =>
						authClient.signIn.magicLink({ email, callbackURL: "/" })
					}
				>
					<Ico n="arrow-up-right" sm />
					Sign in (magic link)
				</MenuItem>
			)}
		</Menu>
	);
}
