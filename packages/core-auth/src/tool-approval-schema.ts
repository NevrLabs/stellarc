// DDL for the durable tool-approval queue. Owned by core-auth so `migrate.ts`
// can apply it without importing from `apps/toolgw` (which already imports the
// store). `run_id` is the enqueue run (provenance); `dispatch_run_id` is the
// run created by the single winning claim and stays NULL until then.
export const toolApprovalSchema = `
CREATE TABLE IF NOT EXISTS gw_tool_approval(
	id uuid PRIMARY KEY,
	org text NOT NULL,
	actor text NOT NULL,
	subject text NOT NULL,
	delegation text,
	run_id text NOT NULL,
	dispatch_run_id text,
	operation text NOT NULL,
	binding text NOT NULL,
	request_digest text NOT NULL,
	context_digest text NOT NULL,
	projection jsonb NOT NULL,
	envelope text NOT NULL,
	state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','approved','declined','cancelled','dispatching','succeeded','failed','outcome_unknown','expired')),
	expires_at timestamptz NOT NULL,
	decided_by text,
	decided_at timestamptz,
	claimed_by text,
	claimed_at timestamptz,
	created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
	updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE gw_tool_approval ADD COLUMN IF NOT EXISTS dispatch_run_id text;
CREATE INDEX IF NOT EXISTS gw_tool_approval_queue ON gw_tool_approval(org,created_at) WHERE state IN ('pending','approved');
CREATE INDEX IF NOT EXISTS gw_tool_approval_run_id ON gw_tool_approval(run_id);
`;
