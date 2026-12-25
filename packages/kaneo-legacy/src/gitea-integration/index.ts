import type { Context } from "hono";
import { handleGiteaWebhookRequest } from "../plugins/gitea/webhook-handler";

/** First-class Repo Gitea webhook: identify the repo from its signed payload. */
export async function handleGiteaWebhookRoute(c: Context) {
  const arrayBuffer = await c.req.arrayBuffer();
  const body = Buffer.from(arrayBuffer).toString("utf8");
  const signature =
    c.req.header("x-gitea-signature") || c.req.header("X-Gitea-Signature");
  const result = await handleGiteaWebhookRequest(body, signature);

  if (!result.success) return c.json({ error: result.error }, 400);
  return c.json({ status: "success" });
}
