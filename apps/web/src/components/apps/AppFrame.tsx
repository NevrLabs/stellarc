import geist from "@fontsource-variable/geist/files/geist-latin-wght-normal.woff2?inline";
import { useStore } from "@tanstack/react-store";
import { useEffect, useRef, useState } from "react";
import { callTool, SCREENS } from "@/data/apps";
import type { App } from "@/fixtures/apps";
import { themeStore } from "@/state/theme";

/** What an app may do on its own: draw, in our font. No network, no nested frames. */
const CSP =
	"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:";

/** The app's side of the bridge: `await stellarc.call(tool, args)`. */
const SDK = `
let last = 0, open;
const waiting = new Map();
const port = new Promise((resolve) => { open = resolve; });
addEventListener("message", (e) => {
	if (e.source !== parent || !e.ports[0]) return;
	e.ports[0].onmessage = ({ data }) => {
		const { resolve, reject } = waiting.get(data.id);
		waiting.delete(data.id);
		if (data.error) reject(new Error(data.error));
		else resolve(data.result);
	};
	open(e.ports[0]);
});
window.stellarc = {
	call: async (tool, args = {}) => {
		const to = await port;
		return new Promise((resolve, reject) => {
			waiting.set(++last, { resolve, reject });
			to.postMessage({ id: last, tool, args });
		});
	},
};`;

const TOKENS = [
	"view",
	"card",
	"raised",
	"line",
	"line-strong",
	"fg",
	"dim",
	"faint",
];

function documentOf(source: string, theme: string) {
	const live = getComputedStyle(document.documentElement);
	const vars = TOKENS.map((t) => `--${t}:${live.getPropertyValue(`--${t}`)}`);
	return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}"><meta name="color-scheme" content="${theme}"><style>@font-face{font-family:Geist;font-weight:100 900;src:url(${geist})}:root{${vars.join(";")}}body{font-family:Geist,system-ui,sans-serif;background:var(--view);color:var(--fg)}</style><script>{${SDK}}</script>${source}`;
}

/**
 * Runs an app's artifact. The frame has no origin of its own, so it can't reach
 * the page around it, your session or the network. All it gets is one message
 * port, and every message on it is a tool call that callTool checks.
 *
 * ponytail: switching theme restarts the app. Send the new colours over the
 * port once an app has state worth keeping.
 */
export function AppFrame({
	app,
	artifactId,
	version,
}: {
	app: App;
	artifactId: string;
	version: number;
}) {
	const theme = useStore(themeStore, (s) => s.theme);
	return (
		<Frame
			key={`${app.id}/${version}/${theme}`}
			app={app}
			artifactId={artifactId}
		/>
	);
}

function Frame({ app, artifactId }: { app: App; artifactId: string }) {
	const [doc, setDoc] = useState<string>();
	const port = useRef<MessagePort>(undefined);
	// Built in the browser: it reads the live theme colours.
	useEffect(() => {
		const screen = Object.hasOwn(SCREENS, artifactId)
			? SCREENS[artifactId]
			: "";
		setDoc(documentOf(screen, themeStore.state.theme));
		return () => port.current?.close();
	}, [artifactId]);

	const connect = (frame: HTMLIFrameElement) => {
		// Only the document we wrote gets a port. If it navigates itself
		// somewhere else, the new page gets nothing.
		if (port.current) return;
		const { port1, port2 } = new MessageChannel();
		port.current = port1;
		port1.onmessage = async ({ data }) => {
			const { id, tool, args } = Object(data);
			try {
				const result = await callTool(app.id, String(tool), Object(args));
				port1.postMessage({ id, result });
			} catch (e) {
				port1.postMessage({ id, error: (e as Error).message });
			}
		};
		// "*" because a sandboxed frame has no origin to name.
		frame.contentWindow?.postMessage("stellarc:connect", "*", [port2]);
	};

	if (!doc) return null;
	return (
		<iframe
			className="appframe"
			title={app.name}
			sandbox="allow-scripts"
			srcDoc={doc}
			onLoad={(e) => connect(e.currentTarget)}
		/>
	);
}
