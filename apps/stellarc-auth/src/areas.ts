import { area as agents } from "./agents";
import { area as appSessions } from "./app-sessions";
import { area as apps } from "./apps";
import type { Area } from "./area";
import { area as audit } from "./audit";
import { area as catalog } from "./catalog";
import { area as decisions } from "./decisions";
import { area as imports } from "./imports";
import { area as instance } from "./instance";
import { area as invitations } from "./invitations";
import { area as betterAuth } from "./issuer";
import { area as keys } from "./keys";
import { area as mail } from "./mail";
import { area as members } from "./members";
import { area as orgs } from "./orgs";
import { area as passwordAdmin } from "./password-admin";
import { area as passwordStore } from "./password-store";
import { area as passwords } from "./passwords";
import { area as platform } from "./platform";
import { area as roles } from "./roles";
import { area as secrets } from "./secrets";
import { area as sessions } from "./sessions";
import { area as settings } from "./settings";
import { area as signIn } from "./sign-in";
import { area as signInThrottle } from "./signin-throttle";
import { area as users } from "./users";

/** Every area, in the order of the grants and the startup assertions. Nothing
 * depends on it. */
export const areas: readonly Area[] = [
	betterAuth,
	platform,
	instance,
	audit,
	secrets,
	keys,
	apps,
	catalog,
	orgs,
	roles,
	members,
	invitations,
	imports,
	agents,
	settings,
	users,
	sessions,
	appSessions,
	decisions,
	signIn,
	signInThrottle,
	passwordStore,
	passwords,
	passwordAdmin,
	mail,
];
