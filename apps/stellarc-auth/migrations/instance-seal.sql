-- Where this database is: its own table, database, server and timeline. A backup carries
-- the values of the place it was made in, so on a restored one they are not true, and
-- nothing starts until its owner has said what happened. How often that was a restore is
-- counted. The owner's migration that runs this step writes the values, by the same
-- function that its commands use later (`src/instance.ts`): only code can know which of
-- them the runtime role may read. Without the first two nothing starts.
ALTER TABLE auth_instance
	ADD sealed_table oid,
	ADD sealed_database oid,
	ADD sealed_cluster text,
	ADD sealed_timeline text,
	ADD restores integer NOT NULL DEFAULT 0;
