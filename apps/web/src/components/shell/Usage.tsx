import { Tip } from "@/components/shell/Tip";
import { Ico } from "@/components/ui/icon";
import {
	Popover,
	PopoverContent,
	PopoverTitle,
	PopoverTrigger,
} from "@/components/ui/popover";
import { usage } from "@/fixtures/sessions";

/** What is left of each provider's limits, from the bottom of Home's sidebar. */
export function Usage() {
	return (
		<Popover>
			<Tip label="Usage" side="top">
				<PopoverTrigger render={<button type="button" className="ib" />}>
					<Ico n="bar-chart-3" sm />
					<span className="sr-only">Usage</span>
				</PopoverTrigger>
			</Tip>
			<PopoverContent side="top" align="start" data-testid="usage">
				<PopoverTitle>Usage</PopoverTitle>
				{usage.map((p) => (
					<div className="usage" key={p.name}>
						<b>{p.name}</b>
						{p.limits.map((l) => (
							<label key={l.label}>
								<span>{l.label}</span>
								<span className="num">
									{l.used}% used, resets in {l.resets}
								</span>
								<progress value={l.used} max={100} />
							</label>
						))}
					</div>
				))}
			</PopoverContent>
		</Popover>
	);
}
