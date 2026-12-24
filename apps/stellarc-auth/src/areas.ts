import { area as agents } from "./agents";
import { area as sessions } from "./app-sessions";
import { area as apps } from "./apps";
import type { Area } from "./area";
import { area as decisions } from "./decisions";
import { area as betterAuth } from "./issuer";
import { area as orgs } from "./orgs";
import { area as platform } from "./platform";
import { area as settings } from "./settings";
import { area as signIn } from "./sign-in";

/** Every area. The order is the order of the owner migration, the startup
 * assertions and the route lookup: an area comes after those its tables refer
 * to. */
export const areas: readonly Area[] = [
	betterAuth,
	platform,
	apps,
	orgs,
	agents,
	settings,
	sessions,
	decisions,
	signIn,
];
