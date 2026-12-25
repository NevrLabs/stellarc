/** The repository that a webhook is about, of GitHub or of Gitea. */
export function getWebhookRepoSlug(
  payload: unknown,
): { owner: string; name: string } | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const repository = (payload as { repository?: unknown }).repository;
  if (!repository || typeof repository !== "object") return undefined;
  const r = repository as {
    name?: unknown;
    owner?: { login?: unknown; username?: unknown };
  };
  const owner = r.owner?.login ?? r.owner?.username;
  return typeof owner === "string" && typeof r.name === "string"
    ? { owner, name: r.name }
    : undefined;
}
