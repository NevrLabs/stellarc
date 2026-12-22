import { useStore } from "@tanstack/react-store";
import { AppFrame } from "@/components/apps/AppFrame";
import { NewApp } from "@/components/apps/RegisterApp";
import { OwnerChip } from "@/components/objects/ObjectList";
import { RefLink } from "@/components/objects/Preview";
import {
	SettingsGroup,
	SettingsPage,
	SettingsRow,
} from "@/components/settings/Settings";
import { CopyButton } from "@/components/shell/CopyButton";
import { useOpen } from "@/components/shell/nav";
import { buttonVariants } from "@/components/ui/button";
import { Ico } from "@/components/ui/icon";
import { Switch } from "@/components/ui/switch";
import { callsStore, canManage, setGranted } from "@/data/apps";
import {
	useApps,
	useCurrentOrg,
	useOwners,
	useSetupAddress,
} from "@/data/queries";
import { type App, type Site, siteOf } from "@/fixtures/apps";

/** Where an app runs, in a few words. */
const placeOf = (app: App) => {
	const site = siteOf(app);
	return site ? new URL(site.url).host : "Runs in Stellarc";
};

export function AppGallery() {
	const apps = useApps() ?? [];
	const owners = useOwners() ?? [];
	const open = useOpen();
	return (
		<main className="work" data-testid="app-gallery">
			<div className="toolbar">
				<div className="crumbs">
					<b>Apps</b>
					<span className="k">{apps.length}</span>
				</div>
				<span className="sp" />
				<NewApp />
			</div>
			<div className="vp">
				{!apps.length && <p className="none">No apps yet</p>}
				<div className="appgrid">
					{apps.map((app) => (
						<a
							className="appcard"
							key={app.id}
							data-key={app.id}
							{...open({ view: "apps", item: app.id })}
						>
							<span className="tile">
								<Ico n={app.icon} />
							</span>
							<span className="t">
								<b>{app.name}</b>
								<span className="dim">{app.about}</span>
							</span>
							<span className="foot">
								<Ico n={siteOf(app) ? "globe" : "layers"} sm />
								<span className="t">{placeOf(app)}</span>
								<span>{owners.find((o) => o.id === app.ownerId)?.name}</span>
							</span>
						</a>
					))}
				</div>
			</div>
		</main>
	);
}

/** What the app's own setup screen asks for. */
function SignInDetails({ app, site }: { app: App; site: Site }) {
	const { clientId } = site;
	const setup = useSetupAddress();
	return (
		<SettingsGroup
			title="Sign-in"
			note={`What ${app.name} needs so people can sign in with Stellarc.`}
		>
			<SettingsRow title="Setup address" note={setup}>
				<CopyButton label="Copy setup address" text={() => setup} />
			</SettingsRow>
			<SettingsRow
				title="Client ID"
				note={
					clientId ? (
						<span className="mono">{clientId}</span>
					) : (
						"The server makes this. This app is only in the sample data."
					)
				}
			>
				{clientId && (
					<CopyButton label="Copy client ID" text={() => clientId} />
				)}
			</SettingsRow>
			<SettingsRow
				title="Client secret"
				note="Shown once, when the server registers the app"
			/>
			{site.redirects.map((address) => (
				<SettingsRow key={address} title="Redirect address" note={address}>
					<CopyButton label="Copy redirect address" text={() => address} />
				</SettingsRow>
			))}
		</SettingsGroup>
	);
}

/** An outside app's own rules, which Stellarc Auth keeps for it. */
function SiteAccess({ app, site }: { app: App; site: Site }) {
	const owners = useOwners() ?? [];
	return (
		<>
			<SettingsGroup
				title="Who can open it"
				note="Stellarc Auth doesn't check this or the roles below yet."
			>
				{site.openTo.map((id) => {
					const owner = owners.find((o) => o.id === id);
					return (
						<SettingsRow
							key={id}
							icon={owner?.kind === "org" ? "building" : "users"}
							title={owner?.name}
						>
							<span className="dim">Everyone in it</span>
						</SettingsRow>
					);
				})}
				{!site.openTo.length && (
					<SettingsRow title="Nobody yet" note="A new app starts closed" />
				)}
			</SettingsGroup>
			{site.permissions.length > 0 && (
				<SettingsGroup
					title="What each role can do"
					note={`${app.name} defines these. Members get them through their role.`}
				>
					{site.permissions.map((p) => (
						<SettingsRow
							key={p.id}
							title={p.label}
							note={<span className="mono">{p.id}</span>}
						>
							{p.roles.map((role) => (
								<span className="chip" key={role}>
									{role}
								</span>
							))}
						</SettingsRow>
					))}
				</SettingsGroup>
			)}
		</>
	);
}

/** What an app is made of or signs in with, what it may use and what it did. */
function AppSettings({ app }: { app: App }) {
	const org = useCurrentOrg();
	const calls = useStore(callsStore, (all) =>
		all.filter((c) => c.appId === app.id),
	);
	const site = siteOf(app);
	const made = "url" in app.screen ? undefined : app.screen;
	const locked = !canManage(app, org);
	return (
		<SettingsPage
			icon={app.icon}
			title={app.name}
			about={
				<>
					{app.about} {made && `Version ${made.version}.`}
				</>
			}
		>
			{locked && (
				<p role="status">Only an organization admin can change this app.</p>
			)}
			{site && <SignInDetails app={app} site={site} />}
			{site && <SiteAccess app={app} site={site} />}
			{made && (
				<SettingsGroup
					title="Made from"
					note="It has no access of its own. Whoever can open the artifact can open the app, and a board or tool works in it only for people who can already use that."
				>
					<SettingsRow title="Screen">
						<RefLink id={made.artifactId} />
					</SettingsRow>
					{app.resourceIds.map((id) => (
						<SettingsRow key={id} title="Works on">
							<RefLink id={id} />
						</SettingsRow>
					))}
				</SettingsGroup>
			)}
			{app.uses.length > 0 && (
				<SettingsGroup
					title="What it can use in Stellarc"
					note="Turning one off stops the app's next call."
				>
					{app.uses.map(({ tool, why, granted }) => (
						<SettingsRow
							key={tool}
							title={why}
							note={<span className="mono">{tool}</span>}
						>
							<Switch
								aria-label={why}
								checked={granted}
								disabled={locked}
								onCheckedChange={(on) => setGranted(app.id, tool, on)}
							/>
						</SettingsRow>
					))}
				</SettingsGroup>
			)}
			{calls.length > 0 && (
				<SettingsGroup title="Calls since you opened Stellarc">
					{calls.map((c) => (
						<div className="set-row slim" key={c.id} data-testid="app-call">
							<span className="t mono">{c.tool}</span>
							<span className={c.outcome === "Allowed" ? "ok" : "err"}>
								{c.outcome}
							</span>
							<span className="faint num">{c.at}</span>
						</div>
					))}
				</SettingsGroup>
			)}
		</SettingsPage>
	);
}

export function AppPage({ app, settings }: { app: App; settings: boolean }) {
	const owner = useOwners()?.find((o) => o.id === app.ownerId);
	const open = useOpen();
	const tab = (label: string, on: boolean, bview?: "settings") => (
		<a
			className={on ? "on" : ""}
			aria-current={on ? "page" : undefined}
			{...open({ view: "apps", item: app.id, bview })}
		>
			{label}
		</a>
	);
	return (
		<main className="work" data-testid="app-page">
			<div className="toolbar">
				<div className="crumbs">
					<a {...open({ view: "apps", item: "all" })}>Apps</a>
					<Ico n="chevron-right" sm />
					<b>{app.name}</b>
				</div>
				{owner && <OwnerChip owner={owner} />}
				<span className="sp" />
				{"url" in app.screen ? (
					<a
						className={buttonVariants({ variant: "outline" })}
						href={app.screen.url}
						target="_blank"
						rel="noopener"
					>
						Open {app.name}
						<Ico n="arrow-up-right" sm />
					</a>
				) : (
					<nav className="seg" aria-label="App views">
						{tab("App", !settings)}
						{tab("Settings", settings, "settings")}
					</nav>
				)}
			</div>
			{settings || "url" in app.screen ? (
				<AppSettings app={app} />
			) : (
				<AppFrame app={app} {...app.screen} />
			)}
		</main>
	);
}
