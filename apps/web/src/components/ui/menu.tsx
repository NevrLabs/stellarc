import { Button } from "@base-ui/react/button";
import { Menu as BaseMenu } from "@base-ui/react/menu";
import { cn } from "cn";
import type { ComponentProps, ReactNode } from "react";
import { buttonVariants } from "@/components/ui/button";
import { Ico } from "@/components/ui/icon";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";

/**
 * shadcn-style dropdown menu on Base UI. Tokens only — the popup is
 * `--raised` over `--line-strong` with the mockup's shadow.
 *
 * The trigger's chrome is owned here: call sites pick a variant, never a
 * class (no-restyle). The others are the header's shell classes in
 * src/styles/app.css.
 */
const TRIGGER_CLASS = {
	plain: undefined,
	org: "org",
	avatar: "avatar",
	tabs: "tabs-more",
	pick: "pick",
	icon: "ib",
	button: buttonVariants(),
	quiet: buttonVariants({ variant: "ghost", size: "sm" }),
} as const;

export function Menu({
	trigger,
	variant = "plain",
	children,
	align = "start",
	side = "bottom",
	label,
	tip = true,
	disabled,
}: {
	trigger: ReactNode;
	variant?: keyof typeof TRIGGER_CLASS;
	children: ReactNode;
	align?: "start" | "end";
	side?: "bottom" | "right";
	/** Names a trigger that only shows an icon or initials. */
	label?: string;
	/** Whether to show that name in a tooltip, which covers what is below. */
	tip?: boolean;
	/** It keeps the focus. */
	disabled?: boolean;
}) {
	const button = (
		<BaseMenu.Trigger
			className={TRIGGER_CLASS[variant]}
			disabled={disabled}
			render={<Button focusableWhenDisabled />}
		>
			{trigger}
			{label && <span className="sr-only">{label}</span>}
		</BaseMenu.Trigger>
	);
	return (
		<BaseMenu.Root>
			{label ? (
				<Tooltip disabled={!tip}>
					<TooltipTrigger render={button} />
					<TooltipContent side={side}>{label}</TooltipContent>
				</Tooltip>
			) : (
				button
			)}
			<BaseMenu.Portal>
				<BaseMenu.Positioner
					align={align}
					side={side}
					sideOffset={6}
					className="z-50"
				>
					<BaseMenu.Popup
						className={cn(
							"max-h-(--available-height) min-w-44 overflow-y-auto rounded-md border border-line-strong bg-raised p-1",
							"shadow-[var(--shadow)]",
						)}
					>
						{children}
					</BaseMenu.Popup>
				</BaseMenu.Positioner>
			</BaseMenu.Portal>
		</BaseMenu.Root>
	);
}

export function MenuItem({
	children,
	onClick,
	link,
	selected,
	disabled,
}: {
	children: ReactNode;
	onClick?: () => void;
	/** Link props, for an item that goes to a page. */
	link?: ComponentProps<"a">;
	selected?: boolean;
	/** Why it can't be used now, shown beside it. */
	disabled?: string;
}) {
	return (
		<BaseMenu.Item
			onClick={onClick}
			disabled={Boolean(disabled)}
			render={link && <a {...link} />}
			aria-current={selected || undefined}
			className={cn(
				"flex h-row cursor-default items-center gap-2 rounded-sm px-2 text-dim",
				"data-[highlighted]:bg-hover data-[highlighted]:text-fg",
				selected && "text-fg",
			)}
		>
			{children}
			{disabled && (
				<span className="ml-auto pl-3 text-xs text-faint">{disabled}</span>
			)}
			{selected && (
				<span className="ml-auto pl-3">
					<Ico n="check" sm />
				</span>
			)}
		</BaseMenu.Item>
	);
}

export function MenuGroup({
	label,
	detail,
	children,
}: {
	label: string;
	detail?: string;
	children: ReactNode;
}) {
	return (
		<BaseMenu.Group>
			<BaseMenu.GroupLabel className="px-2 py-1.5">
				<div className="font-medium text-dim">{label}</div>
				{detail && <div className="text-xs text-faint">{detail}</div>}
			</BaseMenu.GroupLabel>
			{children}
		</BaseMenu.Group>
	);
}

export function MenuSeparator() {
	return <BaseMenu.Separator className="my-1 h-px bg-line" />;
}
