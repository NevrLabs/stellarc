import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

const ROOT = process.cwd();

interface TauriConf {
	identifier: string;
	build?: { frontendDist?: string };
	bundle?: { targets?: string[] };
	app?: { security?: { csp: string | null } };
}

const BUNDLE_TARGETS = ["msi", "nsis", "deb", "appimage", "dmg"] as const;

// Parse a CSP string into directive name -> source-expression list so tests
// can assert policy per directive (rework defects 1-2).
function parseCspDirectives(policy: string): Map<string, string[]> {
	return new Map(
		policy
			.split(";")
			.map((directive) => directive.trim())
			.filter((directive) => directive.length > 0)
			.map((directive) => {
				const [name, ...values] = directive.split(/\s+/);
				return [name, values] as const;
			}),
	);
}

function readTauriConf(): TauriConf {
	return JSON.parse(
		readFileSync(join(ROOT, "desktop/tauri.conf.json"), "utf8"),
	) as TauriConf;
}

/**
 * Rows a manifest moved between the base commit and the working tree,
 * across every dependency section — shared by the T02 fold check and the
 * rider-registry check so both read the same shape (NEVR-1225).
 */
function movedManifestRows(
	baseCommit: string,
	manifest: string,
): Array<{ section: string; name: string; from: unknown; to: unknown }> {
	const baseShow = spawnSync("git", ["show", `${baseCommit}:${manifest}`], {
		cwd: ROOT,
		encoding: "utf8",
	});
	expect(baseShow.status, baseShow.stderr).toBe(0);
	const basePkg: Record<string, unknown> = JSON.parse(baseShow.stdout);
	const headPkg: Record<string, unknown> = JSON.parse(
		readFileSync(join(ROOT, manifest), "utf8"),
	);
	const moved: Array<{
		section: string;
		name: string;
		from: unknown;
		to: unknown;
	}> = [];
	for (const section of [
		"dependencies",
		"devDependencies",
		"optionalDependencies",
		"peerDependencies",
		"overrides",
		"resolutions",
	]) {
		const baseRows = (basePkg[section] ?? {}) as Record<string, unknown>;
		const headRows = (headPkg[section] ?? {}) as Record<string, unknown>;
		for (const name of new Set([
			...Object.keys(baseRows),
			...Object.keys(headRows),
		])) {
			if (baseRows[name] !== headRows[name]) {
				moved.push({ section, name, from: baseRows[name], to: headRows[name] });
			}
		}
	}
	return moved;
}

test("T01 desktop shell config is exact: identifier, bundle targets, icons, frontendDist, pinned Tauri CLI", () => {
	const conf = readTauriConf();
	expect(conf.identifier).toBe("dev.stellarc.desktop");
	for (const target of BUNDLE_TARGETS) {
		expect(conf.bundle?.targets, `missing bundle target ${target}`).toContain(
			target,
		);
	}
	expect(conf.build?.frontendDist).toBe("../apps/stellarc-ui/dist");
	for (const icon of [
		"icons/32x32.png",
		"icons/128x128.png",
		"icons/icon.ico",
		"icons/icon.icns",
	]) {
		expect(
			existsSync(join(ROOT, "desktop", icon)),
			`missing icon ${icon}`,
		).toBe(true);
	}
	const pkg = JSON.parse(
		readFileSync(join(ROOT, "desktop/package.json"), "utf8"),
	) as { devDependencies?: Record<string, string> };
	expect(pkg.devDependencies?.["@tauri-apps/cli"]).toBe("^2");
	// v1 shipped `csp: null`; the schema check must reject that (see T10).
	expect(conf.app?.security?.csp).not.toBeNull();
});

test("T01b desktop:build pre-bakes the tauri config before the CLI parses -c (rework D1)", () => {
	const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
		scripts?: Record<string, string>;
	};
	const script = pkg.scripts?.["desktop:build"] ?? "";
	// `tauri build -c target/tauri.conf.build.json` parses -c BEFORE running
	// beforeBuildCommand, so the resolved config must already exist when the
	// CLI starts: build-ui.sh runs first as a plain shell step.
	expect(script, "desktop:build missing build-ui.sh pre-bake").toContain(
		"build-ui.sh",
	);
	expect(script, "desktop:build missing tauri build").toContain("tauri build");
	const bake = script.indexOf("build-ui.sh");
	const tauri = script.indexOf("tauri build");
	expect(bake, "build-ui.sh must run before tauri build").toBeLessThan(tauri);
	// The -c path build-ui.sh emits is the one the CLI consumes.
	expect(script).toContain("-c target/tauri.conf.build.json");
});

/**
 * The harness under apps/stellarc-ui/e2e/ that is not the frozen mirror: the
 * stand-in server, the specs and their tooling. The screenshot baselines and
 * fork-manifest.json are not harness and stay in the list.
 */
function frozenUiChanges(files: string[]): string[] {
	return files.filter(
		(file) =>
			!/^apps\/stellarc-ui\/e2e\/(?:fixtures\.ts|[^/]*\.spec\.ts|tools\/.*)$/.test(
				file,
			),
	);
}

test("T02 desktop slice leaves the frozen UI tree untouched, admitting only a pins-only security fold", () => {
	// Judge the frozen tree against the PR's BASE branch head, not the
	// dev fork point (NEVR-247): GitHub sets GITHUB_BASE_REF on
	// pull_request runs (the foundation CI job), push runs target dev,
	// and local runs default to dev. On PRs stacked on effect/v4 the old
	// merge-base(origin/dev, HEAD) baseline was the v4 fork point, so the
	// guard charged every child PR with v4's own frozen-tree changes and
	// the future v4→dev merge PR would fail by construction. Baseline
	// = merge-base(origin/<base>, HEAD); for dev-based PRs that is
	// today's semantics unchanged, for v4-based PRs it is v4's head.
	// On a push GITHUB_BASE_REF is empty, and the pushed branch is the base:
	// main has no reason to match dev.
	const baseRef =
		process.env.GITHUB_BASE_REF?.trim() ||
		process.env.GITHUB_REF_NAME?.trim() ||
		"dev";
	const baseRemote = `origin/${baseRef}`;
	// Diff merge-base(origin/<base>, HEAD) vs the WORKING TREE: a clean CI
	// checkout makes this exactly the PR-range diff (review-3 D4 — `git diff
	// HEAD` is empty there), while an uncommitted local UI edit still turns
	// the guard red (spec T02 sabotage).
	// Rework defect 3: actions/checkout@v4's default depth-1 checkout (the
	// foundation CI job) has no origin/<base> ref - fetch it on demand
	// before merge-base, keeping the hard fail when the fetch also fails.
	let mb = spawnSync("git", ["merge-base", baseRemote, "HEAD"], {
		cwd: ROOT,
		encoding: "utf8",
	});
	if (mb.status !== 0) {
		const fetch = spawnSync(
			"git",
			[
				"fetch",
				"--deepen=100",
				"origin",
				`${baseRef}:refs/remotes/${baseRemote}`,
			],
			{
				cwd: ROOT,
				encoding: "utf8",
			},
		);
		expect(
			fetch.status,
			`${baseRemote} absent (depth-1 checkout) and git fetch origin ${baseRef} failed: ${fetch.stderr}`,
		).toBe(0);
		mb = spawnSync("git", ["merge-base", baseRemote, "HEAD"], {
			cwd: ROOT,
			encoding: "utf8",
		});
	}
	expect(mb.status, mb.stderr).toBe(0);
	const result = spawnSync(
		"git",
		[
			"diff",
			"--name-only",
			"--no-renames",
			mb.stdout.trim(),
			"--",
			// The frozen surface is the UI tree. Backend packages evolve under
			// their own suites; guarding them here failed every backend PR.
			"apps/stellarc-ui",
		],
		{ cwd: ROOT, encoding: "utf8" },
	);
	// The browser harness under e2e/ — its stand-in server, its specs and its
	// tooling — is the tests' own plumbing. The screenshot baselines
	// (e2e/__screenshots__/) and e2e/fork-manifest.json stay frozen with the
	// app's source.
	const changed = frozenUiChanges(
		result.stdout.split("\n").filter((line) => line.trim().length > 0),
	);
	if (changed.length === 0) return; // freeze fully intact — the standing rule.

	// NEVR-832 standing exception (first trigger: NEVR-955). The freeze
	// admits EXACTLY one shape: a pins-only targeted security fold — a
	// single exact-pinned dependency row in apps/stellarc-ui/package.json
	// moved to a GHSA-verified advisory fix, plus the matching bun.lock
	// refresh. The freeze holds for everything else: any other file under
	// the tree, a second row, a widened range instead of an exact pin, or
	// any code change stays red.
	const baseCommit = mb.stdout.trim();
	expect(
		changed,
		"frozen UI tree modified beyond a pins-only security fold",
	).toEqual(["apps/stellarc-ui/package.json"]);

	const basePkgShow = spawnSync(
		"git",
		["show", `${baseCommit}:apps/stellarc-ui/package.json`],
		{ cwd: ROOT, encoding: "utf8" },
	);
	expect(basePkgShow.status, basePkgShow.stderr).toBe(0);
	const basePkg: Record<string, unknown> = JSON.parse(basePkgShow.stdout);
	const headPkg: Record<string, unknown> = JSON.parse(
		readFileSync(join(ROOT, "apps/stellarc-ui/package.json"), "utf8"),
	);
	const moved: Array<{
		section: string;
		name: string;
		from: unknown;
		to: unknown;
	}> = [];
	for (const section of [
		"dependencies",
		"devDependencies",
		"optionalDependencies",
		"peerDependencies",
		"overrides",
		"resolutions",
	]) {
		const baseRows = (basePkg[section] ?? {}) as Record<string, unknown>;
		const headRows = (headPkg[section] ?? {}) as Record<string, unknown>;
		for (const name of new Set([
			...Object.keys(baseRows),
			...Object.keys(headRows),
		])) {
			if (baseRows[name] !== headRows[name]) {
				moved.push({ section, name, from: baseRows[name], to: headRows[name] });
			}
		}
	}
	expect(
		moved,
		"security fold must move exactly one dependency row",
	).toHaveLength(1);
	const row = moved[0];
	// Exact pin on both sides: a fold may not widen a pin into a range.
	const isExactPin = (spec: unknown): spec is string =>
		typeof spec === "string" && /^\d+\.\d+\.\d+(-[0-9A-Za-z.+-]+)?$/.test(spec);
	expect(
		isExactPin(row.from),
		`${row.name} was not exact-pinned before the fold: ${String(row.from)}`,
	).toBe(true);
	expect(
		isExactPin(row.to),
		`${row.name} must stay an exact pin after the fold: ${String(row.to)}`,
	).toBe(true);
	expect(row.from, "security fold must move the pin").not.toBe(row.to);

	// The rider registry (NEVR-1225): the vehicle's rider set lives in
	// .forge/rider-registry.tsv — the manifest rows each rider may move
	// plus the bun.lock substrings its refresh carries. A rider's gate
	// amendment admits the registry as of its landing — the vehicle's
	// rider SET, re-derived at every landing, never the rider's own
	// enumeration alone — so the next rider landing on this vehicle
	// extends the registry instead of colliding with a single-occupant
	// allow-list. The one-pass refresh law belongs to PR #391, not this
	// vehicle: every unregistered rider stays red.
	const registryRows = readFileSync(
		join(ROOT, ".forge/rider-registry.tsv"),
		"utf8",
	)
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !line.startsWith("#"))
		.map((line) => line.split("	"));
	const riderManifests = registryRows
		.filter((cols) => cols[0] === "manifest")
		.map((cols) => ({
			rider: cols[1],
			manifest: cols[2],
			name: cols[3],
			from: cols[4],
			to: cols[5],
		}));
	const riderLocks = registryRows
		.filter((cols) => cols[0] === "lock")
		.map((cols) => ({ rider: cols[1], pattern: cols[2] }));
	const riders = [...new Set(registryRows.map((cols) => cols[1]))].join(", ");
	expect(
		riderManifests.length,
		"rider registry carries the vehicle's manifest rows",
	).toBeGreaterThan(0);
	expect(
		riderLocks.length,
		"rider registry carries the vehicle's lock admissions",
	).toBeGreaterThan(0);
	// The registry itself stays pins-only: every admission is an exact-pin
	// move, never a range.
	for (const r of riderManifests) {
		expect(
			isExactPin(r.from),
			`registry row ${r.rider}/${r.name} must pin the FROM side exactly`,
		).toBe(true);
		expect(
			isExactPin(r.to),
			`registry row ${r.rider}/${r.name} must pin the TO side exactly`,
		).toBe(true);
		expect(
			r.from,
			`registry row ${r.rider}/${r.name} must move the pin`,
		).not.toBe(r.to);
	}
	// A rider manifest may move ONLY its registered rows. A manifest with no
	// moved rows is fine — once the vehicle merges, later folds diff
	// against a base that already carries the riders and the admission
	// goes quiet.
	for (const mf of new Set(riderManifests.map((r) => r.manifest))) {
		const mfMoved = movedManifestRows(baseCommit, mf);
		for (const m of mfMoved) {
			const registered = riderManifests.some(
				(r) =>
					r.manifest === mf &&
					r.name === m.name &&
					r.from === String(m.from) &&
					r.to === String(m.to),
			);
			expect(
				registered,
				`${mf} moved a row beyond the registered riders (${riders}): ${JSON.stringify(m)}`,
			).toBe(true);
		}
	}
	const lockDiff = spawnSync("git", ["diff", baseCommit, "--", "bun.lock"], {
		cwd: ROOT,
		encoding: "utf8",
	});
	expect(lockDiff.status, lockDiff.stderr).toBe(0);
	const lockLines = lockDiff.stdout
		.split("\n")
		.filter((line) => /^[-+][^-+]/.test(line));
	expect(
		lockLines.length,
		"security fold must refresh bun.lock",
	).toBeGreaterThan(0);
	// A lock row is admitted iff it carries the folded row's name, or one of
	// the registered riders' lock patterns — the rider's own rows plus the
	// transitives its refresh carries (NEVR-1208's @stellarc/web
	// @base-ui/react scope with its @base-ui/utils child; NEVR-1218's
	// @better-auth family and @aws-sdk pair).
	// apps/stellarc-ui's own @base-ui row is frozen at 1.8.0: any manifest
	// move there reddens the single-row fold checks above before this
	// admission is reached.
	const riderLockRow = (line: string): boolean =>
		riderLocks.some((r) => line.includes(r.pattern));
	for (const line of lockLines) {
		expect(
			line.includes(`"${row.name}"`) || riderLockRow(line),
			`bun.lock moved a row outside the ${row.name} fold and the registered riders (${riders}): ${line.trim()}`,
		).toBe(true);
	}
});

test("T02 the harness under e2e/ is open; screenshots and fork-manifest.json stay frozen", () => {
	expect(
		frozenUiChanges([
			"apps/stellarc-ui/e2e/fixtures.ts",
			"apps/stellarc-ui/e2e/frozen.spec.ts",
			"apps/stellarc-ui/e2e/responsive.spec.ts",
			"apps/stellarc-ui/e2e/tools/capture-fork-baselines.mts",
		]),
	).toEqual([]);
	expect(
		frozenUiChanges([
			"apps/stellarc-ui/e2e/__screenshots__/mobile/org-shell.png",
		]),
	).toEqual(["apps/stellarc-ui/e2e/__screenshots__/mobile/org-shell.png"]);
	expect(frozenUiChanges(["apps/stellarc-ui/e2e/fork-manifest.json"])).toEqual([
		"apps/stellarc-ui/e2e/fork-manifest.json",
	]);
	// Only the specs directly under e2e/ are harness, not nested ones.
	expect(
		frozenUiChanges(["apps/stellarc-ui/e2e/__screenshots__/nested.spec.ts"]),
	).toEqual(["apps/stellarc-ui/e2e/__screenshots__/nested.spec.ts"]);
});

test("T02 the workflow's file list catches a frozen file renamed into the harness", () => {
	const root = makeDesktopSandbox();
	const e2e = join(root, "apps/stellarc-ui/e2e");
	mkdirSync(join(e2e, "__screenshots__"), { recursive: true });
	mkdirSync(join(e2e, "tools"), { recursive: true });
	writeFileSync(join(e2e, "fork-manifest.json"), "{}\n");
	writeFileSync(join(e2e, "__screenshots__/org-shell.png"), "png");
	writeFileSync(join(e2e, "fixtures.ts"), "export {};\n");
	writeFileSync(join(e2e, "tools/build-fork-manifest.mts"), "export {};\n");
	const git = (...args: string[]) => {
		const r = spawnSync("git", args, { cwd: root, encoding: "utf8" });
		expect(r.status, `git ${args.join(" ")}: ${r.stderr}`).toBe(0);
		return r.stdout.trim();
	};
	git("init", "-q");
	git("config", "user.email", "t@example.com");
	git("config", "user.name", "t");
	git("add", "-A");
	git("commit", "-q", "-m", "base");
	const base = git("rev-parse", "HEAD");
	// A frozen baseline renamed into the harness, plus a harness edit.
	git(
		"mv",
		"apps/stellarc-ui/e2e/fork-manifest.json",
		"apps/stellarc-ui/e2e/tools/fork-manifest.json",
	);
	writeFileSync(join(e2e, "fixtures.ts"), "export const x = 1;\n");
	git("add", "-A");
	git("commit", "-q", "-m", "head");
	// The workflow's own copy of the guard, line for line.
	const line = readFileSync(join(ROOT, ".github/workflows/desktop.yml"), "utf8")
		.split("\n")
		.find((l) => l.includes("mapfile -t changed"));
	if (!line)
		throw new Error("T02: the mapfile line is missing from desktop.yml");
	// The command inside the workflow's process substitution, run as is. No
	// mapfile: Bash 3.2 (stock macOS) has none.
	const command = line.slice(line.indexOf("< <(") + 4, line.lastIndexOf(")"));
	expect(command).toContain("git diff");
	// grep exits 1 when it filters everything out; the workflow ignores that
	// inside the process substitution, so the status is not the assertion.
	const out = spawnSync("bash", ["-c", command], {
		cwd: root,
		encoding: "utf8",
		env: { ...process.env, base },
	});
	const changed = out.stdout.split("\n").filter((l) => l.length > 0);
	expect(changed, out.stderr).toContain(
		"apps/stellarc-ui/e2e/fork-manifest.json",
	);
	expect(changed, out.stderr).not.toContain("apps/stellarc-ui/e2e/fixtures.ts");
});

function makeDesktopSandbox(): string {
	const root = mkdtempSync(join(tmpdir(), "stellarc-desktop-build-"));
	// Reproduce the script's expected layout in a sandbox so the full bake
	// path runs without a real Vite build: `repo/apps/stellarc-ui` plus a
	// `desktop/tauri.conf.json` carrying the CSP placeholder.
	const desktop = join(root, "desktop");
	const scripts = join(desktop, "scripts");
	mkdirSync(join(root, "apps/stellarc-ui"), { recursive: true });
	mkdirSync(scripts, { recursive: true });
	writeFileSync(
		join(scripts, "build-ui.sh"),
		readFileSync(join(ROOT, "desktop/scripts/build-ui.sh"), "utf8"),
	);
	chmodSync(join(scripts, "build-ui.sh"), 0o755);
	writeFileSync(
		join(desktop, "tauri.conf.json"),
		JSON.stringify({
			identifier: "dev.stellarc.desktop",
			app: {
				security: {
					csp: "default-src 'self'; connect-src 'self' __STELLARC_API_ORIGIN__; img-src 'self' __STELLARC_IMG_ORIGIN__ data:; style-src 'self' 'unsafe-inline'",
				},
			},
		}),
	);

	// Stub `bun` so `bun run build` simulates a Vite build that bakes
	// VITE_API_URL into the emitted bundle, like the real frozen build does.
	const bin = join(root, "bin");
	mkdirSync(bin, { recursive: true });
	writeFileSync(
		join(bin, "bun"),
		`#!/usr/bin/env bash
mkdir -p dist
echo "$VITE_API_URL" > dist/index.js
`,
	);
	chmodSync(join(bin, "bun"), 0o755);
	return root;
}

function runBuildUi(root: string, apiUrl: string) {
	return spawnSync("bash", [join(root, "desktop/scripts/build-ui.sh")], {
		cwd: root,
		encoding: "utf8",
		env: {
			...process.env,
			DESKTOP_API_URL: apiUrl,
			PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
		},
	});
}

test("T03 build-ui.sh bakes DESKTOP_API_URL into a manifest, never the localhost fallback", () => {
	const script = join(ROOT, "desktop/scripts/build-ui.sh");
	expect(existsSync(script), "build-ui.sh missing").toBe(true);
	expect(statSync(script).mode & 0o111, "build-ui.sh not executable").not.toBe(
		0,
	);

	const root = makeDesktopSandbox();
	try {
		const result = runBuildUi(root, "https://api.example.com");
		expect(result.status, result.stderr).toBe(0);

		const manifest = JSON.parse(
			readFileSync(
				join(root, "apps/stellarc-ui/dist/stellarc-desktop-manifest.json"),
				"utf8",
			),
		) as { vite_api_url: string; ws_url: string };
		expect(manifest.vite_api_url).toBe("https://api.example.com");
		expect(manifest.ws_url).toBe("wss://api.example.com");
		expect(JSON.stringify(manifest)).not.toContain("localhost:1337");

		// The baked bundle records the absolute URL, never the fallback.
		const bundle = readFileSync(
			join(root, "apps/stellarc-ui/dist/index.js"),
			"utf8",
		);
		expect(bundle).toContain("https://api.example.com");
		expect(bundle).not.toContain("localhost:1337");

		// The CSP placeholder resolves into the BUILD-TIME copy, never the
		// source file (review D3): repeat builds with different origins must
		// stay correct, and a local desktop:build must not dirty the tree.
		const resolved = readFileSync(
			join(root, "desktop/target/tauri.conf.build.json"),
			"utf8",
		);
		expect(resolved).toContain("https://api.example.com");
		expect(resolved).toContain("wss://api.example.com");
		expect(resolved).not.toContain("__STELLARC_API_ORIGIN__");
		const source = readFileSync(join(root, "desktop/tauri.conf.json"), "utf8");
		expect(source).toContain("__STELLARC_API_ORIGIN__");
		expect(source).not.toContain("https://api.example.com");

		// Rework defects 1-2: the resolved CSP must carry the runtime
		// directives the frozen UI needs - img-src bakes ONLY the API origin
		// (API-served avatars render as absolute VITE_API_URL <img src>,
		// never the ws derivation) and style-src allows the runtime <style>
		// injection the frozen bundle performs (TipTap editor, input-otp).
		const resolvedPolicy =
			(JSON.parse(resolved) as TauriConf).app?.security?.csp ?? "";
		const resolvedDirectives = parseCspDirectives(resolvedPolicy);
		expect(resolvedDirectives.get("img-src")).toEqual([
			"'self'",
			"https://api.example.com",
			"data:",
		]);
		expect(resolvedDirectives.get("style-src")).toEqual([
			"'self'",
			"'unsafe-inline'",
		]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("T03b build-ui.sh is idempotent: a second run with a new origin re-resolves the CSP", () => {
	const root = makeDesktopSandbox();
	try {
		expect(runBuildUi(root, "https://api-one.example.com").status).toBe(0);
		const second = runBuildUi(root, "https://api-two.example.com");
		expect(second.status, second.stderr).toBe(0);

		const resolved = readFileSync(
			join(root, "desktop/target/tauri.conf.build.json"),
			"utf8",
		);
		expect(resolved).toContain("https://api-two.example.com");
		expect(resolved).toContain("wss://api-two.example.com");
		expect(resolved).not.toContain("api-one.example.com");
		expect(resolved).not.toContain("__STELLARC_API_ORIGIN__");

		// The source conf never moved off the placeholder.
		const source = readFileSync(join(root, "desktop/tauri.conf.json"), "utf8");
		expect(source).toContain("__STELLARC_API_ORIGIN__");
		expect(source).not.toContain("api-one.example.com");
		expect(source).not.toContain("api-two.example.com");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("T06 desktop Maestro smoke flow parses with the required steps", () => {
	const flow = readFileSync(
		join(ROOT, "desktop/e2e/maestro/flows/desktop-smoke.yaml"),
		"utf8",
	);
	const launch = flow.indexOf("launchApp");
	const wait = flow.indexOf("extendedWaitUntil");
	const shot = flow.indexOf("takeScreenshot");
	expect(launch, "missing launchApp").toBeGreaterThanOrEqual(0);
	expect(wait, "missing extendedWaitUntil landmark").toBeGreaterThanOrEqual(0);
	expect(shot, "missing takeScreenshot").toBeGreaterThanOrEqual(0);
	expect(launch, "steps out of order").toBeLessThan(wait);
	expect(wait, "steps out of order").toBeLessThan(shot);
	const config = readFileSync(
		join(ROOT, "desktop/e2e/maestro/config.yaml"),
		"utf8",
	);
	expect(config).toContain("testOutputDir");
	// Rework D5: the CLI does not auto-load config.yaml from the CWD or the
	// flow's directory (verified against maestro 2.10.0 — only --config
	// applies it), so the workflow must pass the config explicitly.
	const workflow = readFileSync(
		join(ROOT, ".github/workflows/desktop.yml"),
		"utf8",
	);
	expect(workflow, "maestro must run from desktop/e2e/maestro").toContain(
		"working-directory: desktop/e2e/maestro",
	);
	expect(
		workflow,
		"maestro test must receive --config config.yaml (D5)",
	).toContain("--config config.yaml");
});

test("T10 CSP: self + exact API origin, img-src avatars, style-src inline; scripts stay strict", () => {
	const conf = readTauriConf();
	const csp = conf.app?.security?.csp;
	expect(csp).not.toBeNull();
	expect(typeof csp).toBe("string");
	const policy = csp as string;
	expect(policy).toContain("'self'");
	// Build-time placeholder: build-ui.sh resolves it to the exact http+ws
	// origin, so the shipped webview allows nothing beyond that origin.
	expect(policy).toContain("__STELLARC_API_ORIGIN__");
	expect(policy).not.toContain("*");
	// Rework defects 1-2: assert policy per directive.
	const directives = parseCspDirectives(policy);
	// connect-src: self + the origin placeholder (http+ws API origin).
	expect(directives.get("connect-src")).toEqual([
		"'self'",
		"__STELLARC_API_ORIGIN__",
	]);
	// img-src: self + the baked API origin + data: - the frozen UI rewrites
	// /api/... avatar paths to absolute VITE_API_URL URLs and renders them
	// as <img src>; without this directive they fall back to default-src
	// and every API-served avatar is blocked inside the shell (defect 1).
	expect(directives.get("img-src")).toEqual([
		"'self'",
		"__STELLARC_IMG_ORIGIN__",
		"data:",
	]);
	// style-src: 'unsafe-inline' sanctioned HERE ONLY - the frozen bundle
	// injects <style> elements at runtime (TipTap comment editor,
	// input-otp); without it WebKit drops their contents (defect 2).
	// script-src is deliberately absent -> falls back to default-src
	// 'self' (strict); Tauri nonces the index.html inline script at
	// build time regardless.
	expect(directives.get("style-src")).toEqual(["'self'", "'unsafe-inline'"]);
	for (const [name, values] of directives) {
		if (name === "style-src") continue;
		expect(
			values.filter(
				(v) => v.includes("unsafe-inline") || v.includes("unsafe-eval"),
			),
			`${name} must stay strict (no unsafe-inline/unsafe-eval)`,
		).toEqual([]);
	}
});
