-- What `src/jobs.ts` looks for: the rows whose time is over.
CREATE INDEX session_expiry ON session("expiresAt");
CREATE INDEX "oauthAccessToken_expiry" ON "oauthAccessToken"("expiresAt");
CREATE INDEX "oauthRefreshToken_expiry" ON "oauthRefreshToken"("expiresAt");
CREATE INDEX auth_password_token_expiry ON auth_password_token(expires_at);
