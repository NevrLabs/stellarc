import type { Context, Next } from "hono";
import { HTTPException } from "hono/http-exception";
import { isAgentApiKey, mayWrite } from "./require-organization-permission";

/**
 * For a route that asks what the caller may do with the resource, and no
 * permission of their role. A role that may only read changes nothing, whatever
 * the resource is open for. A key with limits also needs the scope; an agent's
 * key has its role instead, as in `requireOrganizationPermission`.
 */
export const requireWriter =
  (resource: string, action: string) => async (c: Context, next: Next) => {
    const apiKey = c.get("apiKey");
    if (
      apiKey?.permissions &&
      !isAgentApiKey(apiKey) &&
      !apiKey.permissions[resource]?.includes(action)
    ) {
      throw new HTTPException(403, { message: "Insufficient API key scope" });
    }
    if (!(await mayWrite(c)))
      throw new HTTPException(403, { message: "Insufficient permissions" });
    return next();
  };
