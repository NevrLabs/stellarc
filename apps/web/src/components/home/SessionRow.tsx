import type { ReactNode } from "react";
import { Ico } from "@/components/ui/icon";
import { useEntities } from "@/data/entities";
import type { Session } from "@/fixtures/sessions";
import { sectionOf, wakeLabel } from "@/lib/session-lifecycle";
import {
	itemOf,
	ROW_ITEMS,
	type RowItem,
	type RowLine,
	type SessionView,
} from "@/state/prefs";

/** Status in words. Anything finished just shows how long ago it was. */
function State({ s, now }: { s: Session; now: number }) {
	const section = sectionOf(s, now);
	const [tone, icon, word] = s.approval
		? ["warn", "shield", "Approval"]
		: section === "Snoozed" && s.snoozedUntil
			? ["", "clock", wakeLabel(s.snoozedUntil, now)]
			: section === "Settled"
				? ["", "check", s.when]
				: s.status === "run"
					? ["live", "loader", "Working"]
					: s.status === "err"
						? ["err", "alert-octagon", "Failed"]
						: ["", "", s.when];
	return (
		<span className={`srow-i srow-state ${tone}`}>
			{icon && <Ico n={icon} sm />}
			{word}
		</span>
	);
}

/** A session as its view lays it out. A line with nothing to show folds away. */
export function SessionRow({
	s,
	view,
	now,
}: {
	s: Session;
	view: SessionView;
	now: number;
}) {
	const entities = useEntities();
	const name = (id?: string) => entities.get(id ?? "")?.label;
	const text: Record<
		Exclude<RowItem, "time" | "changes">,
		string | undefined
	> = {
		title: s.title,
		agent: entities.get(s.id)?.by,
		repo: name(s.repoId),
		branch: s.branch,
		machine: name(s.machineId),
		ticket: s.ticket,
	};
	const files = s.messages.flatMap((m) =>
		m.from === "changes" ? m.files : [],
	);
	const lines = (of: "add" | "del") => files.reduce((n, f) => n + f[of], 0);

	const show = (token: string): ReactNode => {
		const id = itemOf(token);
		const alt = token.endsWith(":alt");
		if (id === "time") return <State key={id} s={s} now={now} />;
		if (id === "changes") {
			return (
				files.length > 0 && (
					<span className="srow-i num" key={id}>
						<span className="ok">+{lines("add")}</span>
						<span className="err">-{lines("del")}</span>
					</span>
				)
			);
		}
		const value = text[id];
		if (!value) return null;
		if (id === "title") {
			return (
				<span className={`srow-t ${alt ? "two" : ""}`} key={id}>
					{value}
				</span>
			);
		}
		return (
			<span
				className={`srow-i ${alt || id === "ticket" ? "" : "t"}`}
				key={id}
				title={`${ROW_ITEMS[id].label}: ${value}`}
			>
				{(alt || id !== "agent") && <Ico n={ROW_ITEMS[id].icon} sm />}
				<span className={alt ? "sr-only" : "t"}>{value}</span>
			</span>
		);
	};

	const line = (at: Exclude<RowLine, "hidden">) => {
		const tokens = view.rows[at];
		const shown = tokens.map((token, i) =>
			token === "space" ? (
				// biome-ignore lint/suspicious/noArrayIndexKey: spaces are alike
				<span className="sp" key={`space-${i}`} />
			) : (
				show(token)
			),
		);
		// An agent's icon alone doesn't keep a line whose other items are empty.
		const main = tokens.some((t) => t !== "space" && t !== "agent:alt");
		const empty = !tokens.some(
			(t, i) => t !== "space" && !(main && t === "agent:alt") && shown[i],
		);
		if (empty && !(view.even && tokens.length)) return null;
		return <span className="srow-l">{shown}</span>;
	};

	return (
		<>
			{line("top")}
			{line("middle")}
			{line("bottom")}
		</>
	);
}
