import { useState } from "react";
import { useStartDraft } from "@/components/home/Composer";
import { useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Ico } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Menu, MenuItem } from "@/components/ui/menu";
import { registerApp } from "@/data/apps";
import { useCurrentOrg } from "@/data/queries";

/** Adds an app that has its own site, so people can sign in to it from here. */
function RegisterApp({
	open,
	onOpenChange,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const go = useGo();
	const [error, setError] = useState("");
	const submit = (form: FormData) => {
		const text = (name: string) => String(form.get(name) ?? "").trim();
		const result = registerApp({
			name: text("name"),
			url: text("url"),
			redirect: text("redirect"),
		});
		if ("error" in result) setError(result.error);
		else go({ view: "apps", item: result.id });
	};
	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				setError("");
				onOpenChange(next);
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Add an outside app</DialogTitle>
					<DialogDescription>
						For an app with its own site. People sign in to it with their
						Stellarc account.
					</DialogDescription>
				</DialogHeader>
				<form
					className="form"
					onSubmit={(e) => {
						e.preventDefault();
						submit(new FormData(e.currentTarget));
					}}
				>
					<label htmlFor="app-name">
						Name
						<Input
							id="app-name"
							name="name"
							required
							maxLength={60}
							autoComplete="off"
						/>
					</label>
					<label htmlFor="app-url">
						Site address
						<Input
							id="app-url"
							name="url"
							type="url"
							required
							placeholder="https://wiki.example.com"
						/>
					</label>
					<label htmlFor="app-redirect">
						Redirect address
						<Input
							id="app-redirect"
							name="redirect"
							type="url"
							required
							placeholder="https://wiki.example.com/auth/callback"
							aria-describedby="redirect-note"
						/>
					</label>
					<small id="redirect-note">
						Where people land after signing in. The app's own setup guide names
						it.
					</small>
					{error && (
						<p className="err" role="alert">
							{error}
						</p>
					)}
					<DialogFooter>
						<Button type="submit">Add app</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

/** Anyone can have an app made; only an admin can bring one in from outside. */
export function NewApp() {
	const [adding, setAdding] = useState(false);
	const admin = useCurrentOrg()?.role === "admin";
	const draft = useStartDraft();
	return (
		<>
			<Menu
				variant="button"
				align="end"
				trigger={
					<>
						<Ico n="plus" sm />
						New app
					</>
				}
			>
				<MenuItem onClick={() => draft("Make an app that ")}>
					<Ico n="sparkles" sm />
					Make one with an agent
				</MenuItem>
				<MenuItem
					onClick={() => setAdding(true)}
					disabled={admin ? undefined : "Admins only"}
				>
					<Ico n="globe" sm />
					Add an outside app
				</MenuItem>
			</Menu>
			<RegisterApp open={adding} onOpenChange={setAdding} />
		</>
	);
}
