-- When the provider last said whether anybody may read the repository. Empty
-- until it was asked: a public board shows nothing of it before that.
ALTER TABLE "repo" ADD COLUMN IF NOT EXISTS "visibility_checked_at" timestamp;
