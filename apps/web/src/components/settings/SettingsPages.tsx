import { useStore } from "@tanstack/react-store";
import {
	Choice,
	SettingsGroup,
	SettingsPage,
	SettingsRow,
} from "@/components/settings/Settings";
import { CopyButton } from "@/components/shell/CopyButton";
import { useSetupAddress } from "@/data/queries";
import { me } from "@/fixtures/data";
import { useSession } from "@/lib/auth";
import { prefsStore, RAIL, setPrefs } from "@/state/prefs";
import { setTheme, themeStore } from "@/state/theme";

function Profile() {
	const user = useSession().data?.user ?? me;
	const theme = useStore(themeStore, (s) => s.theme);
	const rail = useStore(prefsStore, (s) => s.rail);
	return (
		<SettingsPage title="Profile">
			<SettingsGroup title="Account">
				<SettingsRow title="Name">
					<span className="dim">{user.name}</span>
				</SettingsRow>
				<SettingsRow title="Email">
					<span className="dim">{user.email}</span>
				</SettingsRow>
			</SettingsGroup>
			<SettingsGroup title="Appearance" note="Saved on this device.">
				<SettingsRow title="Theme">
					<Choice
						label="Theme"
						options={[
							["dark", "Dark"],
							["light", "Light"],
						]}
						value={theme}
						onChange={setTheme}
					/>
				</SettingsRow>
				<SettingsRow title="Apps rail" note="You can also drag its edge">
					<Choice
						label="Apps rail"
						options={[
							[RAIL.icons, "Icons"],
							[RAIL.labels, "Labels"],
							[RAIL.sidebar, "Sidebar"],
						]}
						value={rail}
						onChange={(size) => setPrefs({ rail: size })}
					/>
				</SettingsRow>
			</SettingsGroup>
		</SettingsPage>
	);
}

/** What apps/stellarc-auth does today; its README is the source. */
function SignIn() {
	const setup = useSetupAddress();
	return (
		<SettingsPage
			title="Sign-in"
			about="People sign in to this server once and use it for every app you add."
		>
			<SettingsGroup
				title="For apps that sign people in here"
				note="Any app that supports OpenID Connect can use this."
			>
				<SettingsRow title="Setup address" note={setup}>
					<CopyButton label="Copy setup address" text={() => setup} />
				</SettingsRow>
			</SettingsGroup>
			<SettingsGroup title="Ways to sign in">
				<SettingsRow icon="key-round" title="Email and password">
					<span className="ok">On</span>
				</SettingsRow>
				<SettingsRow icon="shield" title="Passkeys">
					<span className="faint">Not built yet</span>
				</SettingsRow>
				<SettingsRow
					icon="users"
					title="Another provider"
					note="Google, Microsoft, GitHub or your own"
				>
					<span className="faint">Not built yet</span>
				</SettingsRow>
			</SettingsGroup>
			<SettingsGroup title="How long it lasts">
				<SettingsRow title="Signed in">
					<span className="dim">8 hours</span>
				</SettingsRow>
				<SettingsRow
					title="An app's access"
					note="Then the app asks this server again"
				>
					<span className="dim">5 minutes</span>
				</SettingsRow>
			</SettingsGroup>
		</SettingsPage>
	);
}

export const SETTINGS_PAGES = new Map([
	["profile", Profile],
	["sign-in", SignIn],
]);
