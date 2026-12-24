import { area as agents } from "./agents";
import { area as sessions } from "./app-sessions";
import { area as apps } from "./apps";
import type { Area } from "./area";
import { area as decisions } from "./decisions";
import { area as betterAuth } from "./issuer";
import { area as keys } from "./keys";
import { area as mail } from "./mail";
import { area as orgs } from "./orgs";
import { area as platform } from "./platform";
import { area as settings } from "./settings";
import { area as signIn } from "./sign-in";

/** Every area. The order is the order of the owner migration and the startup
 * assertions: an area comes after those its tables refer to. */
export const areas: readonly Area[] = [
	betterAuth,
	platform,
	keys,
	apps,
	orgs,
	agents,
	settings,
	sessions,
	decisions,
	signIn,
	mail,
];
