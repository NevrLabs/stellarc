import { useStore } from "@tanstack/react-store";
import { useEffect } from "react";
import { fitPane, PANES, type Pane, prefsStore, setPrefs } from "@/state/prefs";

/**
 * The edge of the pane rendered just before it. Drag it, use the arrow keys, or
 * double-click to go back to the usual width.
 */
export function Resizer({ pane }: { pane: Pane }) {
	const width = useStore(prefsStore, (s) => s[pane]);
	const { label, min, max, start } = PANES[pane];
	const set = (to: number) => setPrefs({ [pane]: fitPane(pane, to) });

	useEffect(() => {
		document.documentElement.style.setProperty(`--${pane}`, `${width}px`);
	}, [pane, width]);

	/** One step, or on to the rail's next size. */
	const step = (by: number) => {
		let to = width + by;
		while (fitPane(pane, to) === width && to > min && to < max) to += by;
		set(to);
	};
	return (
		<hr
			className="resizer"
			data-pane={pane}
			aria-orientation="vertical"
			aria-label={`Resize ${label}`}
			aria-valuenow={width}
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
