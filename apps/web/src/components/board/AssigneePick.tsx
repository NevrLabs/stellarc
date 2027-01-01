import { useStore } from "@tanstack/react-store";
import { type ReactNode, useEffect, useState } from "react";
import { Avatar, PersonName } from "@/components/objects/Person";
import { Tip } from "@/components/shell/Tip";
import {
	Command,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList,
	CommandSeparator,
} from "@/components/ui/command";
import { Ico } from "@/components/ui/icon";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { useTracker } from "@/data/boards";
import type { Person } from "@/data/people";
import { useMe, usePerson } from "@/data/queries";

interface PickProps {
	value: string | null;
	onPick: (person: string | null) => void;
}

/** Who a ticket is for: you, nobody, or anyone in the organization. */
export function AssigneePick({ value, onPick }: PickProps) {
	const [open, setOpen] = useState(false);
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<Tip label="Assignee" side="bottom">
				<PopoverTrigger render={<button type="button" className="pick" />}>
					{value ? <Avatar id={value} beside /> : <Ico n="user" sm />}
					<span className="t">
						<PersonName id={value} />
					</span>
					<Ico n="chevron-down" sm />
					<span className="sr-only">Assignee</span>
				</PopoverTrigger>
			</Tip>
			<PopoverContent align="start" className="w-64" aria-label="Assignee">
				{/* The list has its own space around it. */}
				<div className="-m-2">
					<Members
						value={value}
						onPick={(person) => {
							setOpen(false);
							if (person !== value) onPick(person);
						}}
					/>
				</div>
			</PopoverContent>
		</Popover>
	);
}

/** How many are listed at first, and how many more at the end of the list. */
const ROWS = 50;
/** As people type it: "Zoe" finds "Zoë". */
const plain = (text: string) =>
	text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
/** A ticket is for a person, and an agent's id says what it is: `agent:<id>`. */
const assignable = ({ id, active }: Person) => active && !id.includes(":");

/** For who can't see the check mark. */
const ASSIGNED = <span className="sr-only">Assigned now</span>;

/** Reads people a page at a time, and only until there are `enough`. Only their
 * order is kept here: who they are, and whether they can be chosen, may change.
 * ponytail: a name that nobody has is looked for in every page. Let Stellarc Auth
 * search by name once an organization has tens of thousands. */
function useMembers(enough: (members: Person[]) => boolean) {
	const { people } = useTracker();
	const known = useStore(people.known, (all) => all);
	const [{ ids, next }, setRead] = useState<{
		ids: string[];
		next?: string | null;
	}>({ ids: [] });
	const [failing, setFailing] = useState<"for now" | "for good">();
	const members = ids
		.map((id) => known.get(id))
		.filter((one) => one != null)
		.filter(assignable);
	const reading = next !== null && failing !== "for good" && !enough(members);
	useEffect(() => {
		if (!reading) return;
		let here = true;
		people
			.page(
				next,
				() => here,
				() => setFailing("for now"),
			)
			.then((page) => {
				if (!here) return;
				if (!page) return setFailing("for good");
				setFailing(undefined);
				// In order within a page, and the next one below: nothing moves.
				const more = page.principals
					.toSorted((a, b) => a.name.localeCompare(b.name))
					.map(({ id }) => id);
				setRead((read) => ({
					ids: [...read.ids, ...more],
					next: page.next,
				}));
			});
		return () => {
			here = false;
		};
	}, [people, reading, next]);
	return { members, reading, failing };
}

function Members({ value, onPick }: PickProps) {
	const me = useMe();
	const { known } = useTracker().people;
	const now = usePerson(value);
	const [query, setQuery] = useState("");
	const [rows, setRows] = useState(ROWS);
	const fits = (...names: (string | undefined)[]) =>
		names.some((name) => plain(name ?? "").includes(plain(query)));
	const others = (members: Person[]) =>
		members.filter(
			({ id, name }) => id !== me.id && id !== value && fits(name),
		);
	const { members, reading, failing } = useMembers(
		(members) => others(members).length >= rows,
	);
	const found = others(members);
	const first: ReactNode[] = [];
	if (fits("Me", me.name))
		first.push(
			<CommandItem
				key="me"
				value="me"
				label="Me"
				data-checked={value === me.id}
				onSelect={() => onPick(me.id)}
			>
				<Avatar id={me.id} beside />
				Me
				<span className="min-w-0 truncate text-faint">{me.name}</span>
				{value === me.id && ASSIGNED}
			</CommandItem>,
		);
	if (fits("Nobody"))
		first.push(
			<CommandItem
				key="nobody"
				value="nobody"
				label="Nobody"
				data-checked={value === null}
				onSelect={() => onPick(null)}
			>
				<span className="av empty" />
				Nobody
				{value === null && ASSIGNED}
			</CommandItem>,
		);
	// Who has it now, also if they couldn't be picked any more.
	if (value && value !== me.id && fits(now.name))
		first.push(
			<CommandItem
				key="now"
				value={`id:${value}`}
				label={now.name}
				data-checked
				onSelect={() => onPick(value)}
			>
				<Avatar id={value} beside />
				<span className="min-w-0 truncate">
					<PersonName id={value} />
				</span>
				{ASSIGNED}
			</CommandItem>,
		);
	const note = failing
		? `People can't be loaded right now.${failing === "for now" ? " Trying again." : ""}`
		: reading
			? query
				? "Looking for more people"
				: "Loading people"
			: first.length + found.length
				? ""
				: "No matches";
	return (
		<Command
			filter={false}
			query={query}
			onQueryChange={(query) => {
				setQuery(query);
				setRows(ROWS);
			}}
			status={reading ? "loading" : "idle"}
			onLoadMore={() => setRows((rows) => rows + ROWS)}
		>
			<CommandInput placeholder="Search people" autoFocus />
			<CommandList>
				{first.length > 0 && <CommandGroup>{first}</CommandGroup>}
				{first.length > 0 && found.length > 0 && <CommandSeparator />}
				{found.length > 0 && (
					<CommandGroup>
						{found.slice(0, rows).map(({ id, name }) => (
							<CommandItem
								key={id}
								value={`id:${id}`}
								label={name}
								onSelect={() => {
									const one = known.state.get(id);
									if (one && assignable(one)) onPick(id);
								}}
							>
								<Avatar id={id} beside />
								<span className="min-w-0 truncate">{name}</span>
							</CommandItem>
						))}
					</CommandGroup>
				)}
			</CommandList>
			<p className="pick-note" role="status">
				{note}
			</p>
		</Command>
	);
}
