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
	const [real, setReal] = useState<{ width: number; height: number }>();
	if (!to) return text;
	const { own, size } = to;
	const link = {
		href: own ?? to.href,
		target: "_blank",
		rel: "noreferrer",
	};
	if (own && kind === "picture" && !failed) {
		// It may be there, and of a kind that only a download shows, like HEIC.
		const ask = async () => {
			const answer = await fetch(own).catch(() => undefined);
			void answer?.body?.cancel();
			setFailed(answer?.ok ? "no picture" : "gone");
		};
		const { width, height } = real ?? size ?? {};
		return (
			<a
				className="pic"
				style={{ "--w": width, "--h": height } as React.CSSProperties}
				{...link}
			>
				<img
					src={own}
					alt={name}
					loading="lazy"
					onError={ask}
					// What the link said of its size may be wrong.
					onLoad={({ currentTarget: { naturalWidth, naturalHeight } }) =>
						size && setReal({ width: naturalWidth, height: naturalHeight })
					}
				/>
			</a>
		);
	}
	const [before] = /^\n*/.exec(text) ?? [];
	const [after] = /\n*$/.exec(text) ?? [];
	return (
		<>
			{before}
			{to.lost || failed === "gone" ? (
				<span className="faint">{name} is not available</span>
			) : (
				<a className="ref" {...link}>
					<Ico n={own ? "file-text" : "globe"} sm />
					<span>{to.host ? `${name} (${to.host})` : name}</span>
				</a>
			)}
			{after}
		</>
	);
}
