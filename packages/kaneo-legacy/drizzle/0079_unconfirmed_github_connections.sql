-- 0037 made connections from the installation ids that repositories held. Nobody
-- confirmed with GitHub that the organization administers those accounts, and a
-- connection opens the account. The organization connects it again.
DELETE FROM "organization_github_installation"
WHERE "account_id" = 0 AND "account_login" = 'Unknown';
