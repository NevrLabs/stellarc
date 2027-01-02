import { useState } from "react";
import { Ico } from "@/components/ui/icon";
import { usePerson } from "@/data/queries";

/** Somebody's name. Until it is known, a bar in its place. */
export function PersonName({ id }: { id: string | null }) {
	const { name, deactivated } = usePerson(id);
	if (name === undefined)
		return (
			<span className="name-wait">
				<span className="sr-only">Name not loaded yet</span>
			</span>
		);
	return (
		<>
			{name}
			{deactivated && <span className="faint"> (deactivated)</span>}
		</>
	);
}

/** Somebody's picture over their initials, which stay if there is none or it
 * doesn't load. It comes from any server, which isn't told where it is shown. */
export function Avatar({
	id,
	beside,
	className,
}: {
	id: string;
	beside?: boolean;
	/** Another look, for somebody who was not deactivated. */
	className?: string;
}) {
	const { name, initials, picture, deactivated } = usePerson(id);
	const [loaded, setLoaded] = useState<string>();
	return (
		<span
			className={`av ${deactivated ? "off" : (className ?? "")}`}
			// Beside the name it has nothing to add.
			title={
				beside
					? undefined
					: name && `${name}${deactivated ? " (deactivated)" : ""}`
			}
			aria-hidden={beside}
		>
			{initials ?? <Ico n="user" sm />}
			{picture && (
				<img
					key={picture}
					src={picture}
					alt=""
					referrerPolicy="no-referrer"
					loading="lazy"
					// Or it would be dragged instead of its card.
					draggable={false}
					data-loaded={loaded === picture || undefined}
					onLoad={() => setLoaded(picture)}
				/>
			)}
		</span>
	);
}
