import { existsSync } from "node:fs";
import { defineConfig } from "@playwright/test";

// real.spec.ts needs PostgreSQL's programs. CI has them, and must not skip it.
const pg = process.env.PG_BIN ?? "/usr/lib/postgresql/15/bin";
const real = Boolean(process.env.CI) || existsSync(`${pg}/initdb`);
/** What runs on the build that people get. The rest is about the sample data. */
const BOARDS = ["boards.spec.ts", "people.spec.ts", "views.spec.ts"];

export default defineConfig({
	testDir: "./e2e",
	testMatch: "*.spec.ts",
	fullyParallel: false,
	workers: 1,
	retries: 0,
	reporter: "line",
	outputDir: "./e2e/.artifacts",
	use: {
		baseURL: "http://localhost:5180",
		browserName: "chromium",
		locale: "en-US",
		timezoneId: "UTC",
		colorScheme: "dark",
		// CI installs Playwright's own Chromium; the build sandbox cannot
		// download it and has the system one.
		launchOptions: {
			executablePath: process.env.CI ? undefined : "/usr/bin/chromium",
		},
	},
	projects: [
		{
			// The design, on sample data.
			name: "desktop",
			testIgnore: [...BOARDS, "real.spec.ts"],
			use: { viewport: { width: 1440, height: 900 } },
		},
		{
			// The build that people get, with a stand-in for the API.
			name: "boards",
			testMatch: BOARDS,
			use: {
				viewport: { width: 1440, height: 900 },
				baseURL: "http://localhost:5182",
			},
		},
		...(real
			? [
					{
						// The same build on the real API and a real database.
						name: "real",
						testMatch: "real.spec.ts",
						use: {
							viewport: { width: 1440, height: 900 },
							baseURL: "https://localhost:5183",
							ignoreHTTPSErrors: true,
						},
					},
				]
			: []),
	],
	// Tests run against the built static shell (vite preview), proving the
	// ADR 0014 §4 requirement: `bun run build` output serves as-is. Two previews
	// of one project need `--bypass-lock`; each has its own output.
	webServer: [
		{
			command:
				"bun run build:sample && VITE_SAMPLE_DATA=1 bunx --bun vite preview --port 5180 --strictPort",
			url: "http://localhost:5180",
			reuseExistingServer: !process.env.CI,
			timeout: 240000,
		},
		{
			command:
				"bun run build && bunx --bun vite preview --port 5182 --strictPort --bypass-lock",
			url: "http://localhost:5182",
			reuseExistingServer: !process.env.CI,
			timeout: 240000,
		},
		...(real
			? [
					{
						command: "bun ../../tests/helpers/real-web.ts 5183",
						url: "https://localhost:5183/health",
						ignoreHTTPSErrors: true,
						reuseExistingServer: !process.env.CI,
						timeout: 120000,
						// It stops and deletes its database.
						gracefulShutdown: { signal: "SIGTERM" as const, timeout: 10000 },
					},
				]
			: []),
	],
});
