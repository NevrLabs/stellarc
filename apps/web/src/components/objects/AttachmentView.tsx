import { useStore } from "@tanstack/react-store";
import { useState } from "react";
import { Ico } from "@/components/ui/icon";
import { type Attachment, leadsTo } from "@/lib/attachments";
import { orgStore } from "@/state/org";

/** A picture of this organization, or a link. A picture from anywhere else is not
 * loaded: its server would learn who reads this, and when. */
export function AttachmentView({
	of: { kind, name, url },
	text,
}: {
	of: Attachment;
	/** As it is written, with the line ends around it. Only what has a place of its
	 * own does without them. */
	text: string;
}) {
	const to = leadsTo(url, useStore(orgStore));
	const [failed, setFailed] = useState<"gone" | "no picture">();
	if (!to) return text;
	const [before] = /^\n*/.exec(text) ?? [];
	const [after] = /\n*$/.exec(text) ?? [];
	const lost = `${name} is not available`;
	if (to.lost)
		return (
			<>
				{before}
				<span className="faint">{lost}</span>
				{after}
			</>
		);
	// In the place it had, so that nothing moves.
	if (failed === "gone") return <span className="pic none">{lost}</span>;
	const { own } = to;
	const link = {
		href: own ?? to.href,
		target: "_blank",
		rel: "noreferrer",
	};
	const named = (
		<>
			<Ico n={own ? "file-text" : "globe"} sm />
			<span>{to.host ? `${name} (${to.host})` : name}</span>
		</>
	);
	if (failed)
		return (
			<a className="pic none" {...link}>
				{named}
			</a>
		);
	if (own && kind === "picture") {
		// It may be there, and of a kind that only a download shows, like HEIC.
		const ask = async () => {
			const answer = await fetch(own).catch(() => undefined);
			void answer?.body?.cancel();
			setFailed(answer?.ok ? "no picture" : "gone");
		};
		return (
			<a className="pic" {...link}>
				<img src={own} alt={name} loading="lazy" onError={ask} />
			</a>
		);
	}
	return (
		<>
			{before}
			<a className="ref" {...link}>
				{named}
			</a>
			{after}
		</>
	);
}
