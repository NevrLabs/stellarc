import type { ReactNode } from "react";
import { Ico } from "@/components/ui/icon";

/*
 * The one settings layout: a centred column of titled groups, each a card of
 * rows with the name on the left and its value or control on the right.
 */

export function SettingsPage({
	icon,
	title,
	about,
	children,
}: {
	icon?: string;
	title: string;
	about?: ReactNode;
	children: ReactNode;
}) {
	return (
		<div className="vp">
			<div className="set" data-testid="settings-page">
				<header className="set-h">
					{icon && (
						<span className="tile">
							<Ico n={icon} />
						</span>
					)}
					<div>
						<h1>{title}</h1>
						{about && <p>{about}</p>}
					</div>
				</header>
				{children}
			</div>
		</div>
	);
}

export function SettingsGroup({
	title,
	note,
	children,
}: {
	title: string;
	note?: ReactNode;
	children: ReactNode;
}) {
	return (
		<section>
			<h2>{title}</h2>
			{note && <p>{note}</p>}
			<div className="set-card">{children}</div>
		</section>
	);
}

export function SettingsRow({
	icon,
	title,
	note,
	children,
}: {
	icon?: string;
	title: ReactNode;
	note?: ReactNode;
	children?: ReactNode;
}) {
	return (
		<div className="set-row" data-testid="settings-row">
			{icon && <Ico n={icon} />}
			<span className="t">
				<span>{title}</span>
				{note && <small>{note}</small>}
			</span>
			{children}
		</div>
	);
}

/** A setting with a few choices, all in view. */
export function Choice<T extends string | number>({
	label,
	options,
	value,
	onChange,
}: {
	label: string;
	options: [value: T, label: string][];
	value: T;
	onChange: (value: T) => void;
}) {
	return (
		<fieldset className="seg" aria-label={label}>
			{options.map(([id, name]) => (
				<button
					key={id}
					type="button"
					className={value === id ? "on" : ""}
					aria-pressed={value === id}
					onClick={() => onChange(id)}
				>
					{name}
				</button>
			))}
		</fieldset>
	);
}
