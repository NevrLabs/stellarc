import { useHotkeys } from "@tanstack/react-hotkeys";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useState } from "react";
import { useTabActions } from "@/components/shell/nav";
import { Tabs } from "@/components/shell/Tabs";
import { Tip } from "@/components/shell/Tip";
import { Ico } from "@/components/ui/icon";

const KEY = "stellarc.tabs.slim";

/**
 * Desktop only: the window bar, above every app. Slim mode makes it shorter and
 * shrinks the tabs to thin lines on its bottom edge, which grow up into tabs on
 * hover. The window buttons live in the bar in both modes, and nothing on the
 * page moves or is covered (styles/app.css).
 */
export function WindowBar() {
	const [slim, setSlim] = useState(() => localStorage.getItem(KEY) === "1");
	const tabs = useTabActions();
	useHotkeys([
		{ hotkey: "Mod+T", callback: tabs.open },
		{ hotkey: "Mod+W", callback: () => tabs.close() },
		{ hotkey: "Mod+Tab", callback: () => tabs.cycle(1) },
		{ hotkey: "Mod+Shift+Tab", callback: () => tabs.cycle(-1) },
	]);
	const toggle = () => {
		localStorage.setItem(KEY, slim ? "0" : "1");
		setSlim(!slim);
	};
	const label = slim ? "Keep tabs open" : "Hide tabs";

	return (
		<header className="winbar" data-slim={slim || undefined}>
			<div
				className="winbar-in"
				data-testid="window-bar"
				data-tauri-drag-region
			>
				<Tabs />
				<Tip label={label} side="bottom">
					<button
						type="button"
						className="hb"
						aria-label={label}
						onClick={toggle}
					>
						<Ico n={slim ? "panel-top-open" : "panel-top-close"} />
					</button>
				</Tip>
			</div>
			<div className="win" data-testid="window-buttons">
				<button
					type="button"
					aria-label="Minimize"
					onClick={() => getCurrentWindow().minimize()}
				>
					<Ico n="minus" sm />
				</button>
				<button
					type="button"
					aria-label="Maximize"
					onClick={() => getCurrentWindow().toggleMaximize()}
				>
					<Ico n="square" sm />
				</button>
				<button
					type="button"
					className="close"
					aria-label="Close window"
					onClick={() => getCurrentWindow().close()}
				>
					<Ico n="x" sm />
				</button>
			</div>
		</header>
	);
}
