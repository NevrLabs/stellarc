import type { Context, Next } from "hono";
import { HTTPException } from "hono/http-exception";
import { isAgentApiKey } from "./require-organization-permission";

/**
 * For a route that asks what the caller may do with the resource, and no
 * permission of their role: a key with limits still needs the scope. An agent's
 * key has its role instead of limits, as in `requireOrganizationPermission`.
 */
export const requireKeyScope =
  (resource: string, action: string) => async (c: Context, next: Next) => {
    const apiKey = c.get("apiKey");
    if (
      apiKey?.permissions &&
      !isAgentApiKey(apiKey) &&
      !apiKey.permissions[resource]?.includes(action)
    ) {
      throw new HTTPException(403, { message: "Insufficient API key scope" });
    }
    return next();
  };
