import type { ComponentProps, ReactElement } from "react";

import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";

/** Names an icon-only control on hover and focus. */
export function Tip({
	label,
	side,
	children,
}: {
	label: string;
	side: ComponentProps<typeof TooltipContent>["side"];
	children: ReactElement;
}) {
	return (
		<Tooltip>
			<TooltipTrigger render={children} />
			<TooltipContent side={side}>{label}</TooltipContent>
		</Tooltip>
	);
}
