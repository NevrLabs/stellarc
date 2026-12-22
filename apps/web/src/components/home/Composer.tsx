import { type Target, urlOf, useGo } from "@/components/shell/nav";
import { Ico } from "@/components/ui/icon";
import { Menu, MenuItem } from "@/components/ui/menu";
import { useOwners } from "@/data/queries";
import type { Assignment } from "@/data/sessions";
import { agents } from "@/fixtures/sessions";
import { isDesktop } from "@/lib/desktop";
import { keptStore, tabFor, useKept } from "@/state/tabs";

const EMPTY = { text: "", agentId: "a-builder", actsAs: "raisal" };

/** Opens New session with the start of a message for you to finish. */
export function useStartDraft() {
	const go = useGo();
	return (text: string) => {
		const target: Target = { view: "home", item: "new" };
		const tab = isDesktop ? tabFor(urlOf(target)).id : 0;
		const key = `${tab}/new`;
		// Something you already wrote there is never replaced.
		const now = (keptStore.state[key] as typeof EMPTY) ?? EMPTY;
		if (!now.text.trim()) {
			keptStore.setState((s) => ({ ...s, [key]: { ...now, text } }));
		}
		go(target);
	};
}

/**
 * Where you write to an agent. New sessions also pick the agent and who it
 * acts as; a session that already runs keeps both and names them.
 */
export function Composer({
	onSend,
	placeholder,
	by,
	keep,
	autoFocus,
}: {
	onSend: (text: string, by: Assignment) => void;
	placeholder: string;
	/** Who a running session is: "Builder as Engineering". */
	by?: string;
	/** Where the draft is kept (useKept), so leaving the page doesn't lose it. */
	keep: string;
	autoFocus?: boolean;
}) {
	const owners = useOwners() ?? [];
	const [draft, setDraft] = useKept(keep, EMPTY);
	const { text, ...pick } = draft;
	const send = () => {
		if (!text.trim()) return;
		onSend(text.trim(), pick);
		setDraft({ ...draft, text: "" });
	};
	return (
		<form
			className="composer"
			onSubmit={(e) => {
				e.preventDefault();
				send();
			}}
		>
			<textarea
				aria-label="Message"
				placeholder={placeholder}
				// biome-ignore lint/a11y/noAutofocus: opened in order to type
				autoFocus={autoFocus}
				onFocus={(e) => {
					// Continue a draft at its end, not in front of it.
					const end = e.target.value.length;
					e.target.setSelectionRange(end, end);
				}}
				rows={1}
				value={text}
				onChange={(e) => setDraft({ ...draft, text: e.target.value })}
				onKeyDown={(e) => {
					// isComposing: Enter also confirms a word in an input method.
					if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
						e.preventDefault();
						send();
					}
				}}
			/>
			<div className="composer-f">
				{by ? (
					<span className="faint">{by}</span>
				) : (
					<>
						<Menu
							variant="pick"
							trigger={
								<>
									<Ico n="bot" sm />
									{agents.find((a) => a.id === pick.agentId)?.name}
									<Ico n="chevron-down" sm />
								</>
							}
						>
							{agents.map((a) => (
								<MenuItem
									key={a.id}
									selected={a.id === pick.agentId}
									onClick={() => setDraft({ ...draft, agentId: a.id })}
								>
									{a.name}
								</MenuItem>
							))}
						</Menu>
						<Menu
							variant="pick"
							trigger={
								<>
									as {owners.find((o) => o.id === pick.actsAs)?.name}
									<Ico n="chevron-down" sm />
								</>
							}
						>
							{owners.map((o) => (
								<MenuItem
									key={o.id}
									selected={o.id === pick.actsAs}
									onClick={() => setDraft({ ...draft, actsAs: o.id })}
								>
									{o.name}
								</MenuItem>
							))}
						</Menu>
					</>
				)}
				<span className="sp" />
				<button
					type="submit"
					className="send"
					aria-label="Send"
					disabled={!text.trim()}
				>
					<Ico n="arrow-up" sm />
				</button>
			</div>
		</form>
	);
}
