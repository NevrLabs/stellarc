import { useEffect, useState } from "react";
import { Tip } from "@/components/shell/Tip";
import { Ico } from "@/components/ui/icon";
import { Menu, MenuItem } from "@/components/ui/menu";
import { reopenSession, settleSession, snoozeSession } from "@/data/sessions";
import type { Session } from "@/fixtures/sessions";
import {
	INDEFINITELY,
	sectionOf,
	snoozeOptions,
} from "@/lib/session-lifecycle";

/** The time, once a minute, so a snoozed session comes back on its own. */
export function useNow() {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 60_000);
		return () => clearInterval(timer);
	}, []);
	return now;
}

function Act({
	label,
	icon,
	onClick,
}: {
	label: string;
	icon: string;
	onClick: () => void;
}) {
	return (
		<Tip label={label} side="bottom">
			<button type="button" className="ib" aria-label={label} onClick={onClick}>
				<Ico n={icon} sm />
			</button>
		</Tip>
	);
}

const time = (ms: number) =>
	new Date(ms).toLocaleString(undefined, {
		weekday: "short",
		hour: "numeric",
		minute: "2-digit",
	});

/** Put a session away, or bring it back. */
export function SessionActions({ s, now }: { s: Session; now: number }) {
	const section = sectionOf(s, now);
	if (section === "Snoozed" || section === "Settled") {
		return (
			<Act
				label={section === "Snoozed" ? "Wake now" : "Reopen"}
				icon="arrow-up"
				onClick={() => reopenSession(s.id)}
			/>
		);
	}
	// It is waiting for your answer: putting it away would hide the question.
	if (s.approval) return null;
	return (
		<>
			<Menu
				variant="icon"
				align="end"
				label="Snooze"
				trigger={<Ico n="clock" sm />}
			>
				{snoozeOptions(new Date(now)).map((o) => (
					<MenuItem key={o.label} onClick={() => snoozeSession(s.id, o.until)}>
						{o.label}
						{o.until < INDEFINITELY && (
							<span className="ml-auto pl-3 text-xs text-faint">
								{time(o.until)}
							</span>
						)}
					</MenuItem>
				))}
			</Menu>
			{section === "Active" && (
				<Act label="Settle" icon="check" onClick={() => settleSession(s.id)} />
			)}
		</>
	);
}
