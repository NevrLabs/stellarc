import { useState } from "react";
import { Tip } from "@/components/shell/Tip";
import { Ico } from "@/components/ui/icon";

/** Copies what `text` returns when clicked. */
export function CopyButton({
	label,
	text,
}: {
	label: string;
	text: () => string;
}) {
	const [copied, setCopied] = useState(false);
	const name = copied ? "Copied" : label;
	return (
		<Tip label={name} side="bottom">
			<button
				type="button"
				className="ib"
				aria-label={name}
				onClick={async () => {
					await navigator.clipboard.writeText(text());
					setCopied(true);
				}}
			>
				<Ico n={copied ? "check" : "copy"} sm />
			</button>
		</Tip>
	);
}
