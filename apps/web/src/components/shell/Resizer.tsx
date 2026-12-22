import { useStore } from "@tanstack/react-store";
import { useEffect, useSyncExternalStore } from "react";
import { fitPane, PANES, type Pane, prefsStore, setPrefs } from "@/state/prefs";

const onResize = (tell: () => void) => {
	window.addEventListener("resize", tell);
	return () => window.removeEventListener("resize", tell);
};
/** What a small window allows the sidebar. The same rule is in app.css, .side. */
const sideLimit = () => Math.max(240, Math.floor(window.innerWidth * 0.22));

/**
 * The edge of the pane rendered just before it. Drag it, use the arrow keys, or
 * double-click to go back to the usual width.
 */
export function Resizer({ pane }: { pane: Pane }) {
	const width = useStore(prefsStore, (s) => s[pane]);
	const { label, min, start, max: widest } = PANES[pane];
	const limit = useSyncExternalStore(onResize, sideLimit, () => widest);
	const max = pane === "side" ? Math.min(widest, limit) : widest;
	/** On screen. `width` is what you chose, kept for when there is room. */
	const shown = Math.min(width, max);
	const set = (to: number) =>
		setPrefs({ [pane]: fitPane(pane, Math.min(to, max)) });

	useEffect(() => {
		document.documentElement.style.setProperty(`--${pane}`, `${width}px`);
	}, [pane, width]);

	/** One step, or on to the rail's next size. */
	const step = (by: number) => {
		let to = shown + by;
		while (fitPane(pane, to) === shown && to > min && to < max) to += by;
		// Already as wide as it goes here: keep the wider choice, if there is one.
		if (by < 0 || shown < max) set(to);
	};
	return (
		<hr
			className="resizer"
			data-pane={pane}
			aria-orientation="vertical"
			aria-label={`Resize ${label}`}
			aria-valuenow={shown}
			aria-valuemin={min}
			aria-valuemax={max}
			tabIndex={0}
			onDoubleClick={() => set(start)}
			onKeyDown={(e) => {
				if (e.key === "ArrowLeft") step(-8);
				else if (e.key === "ArrowRight") step(8);
				else return;
				e.preventDefault();
			}}
			onPointerDown={(e) => {
				if (e.button === 0) e.currentTarget.setPointerCapture(e.pointerId);
			}}
			onPointerMove={(e) => {
				const edge = e.currentTarget;
				if (!edge.hasPointerCapture(e.pointerId)) return;
				const left = edge.previousElementSibling?.getBoundingClientRect().left;
				set(e.clientX - (left ?? 0));
			}}
		/>
	);
}
