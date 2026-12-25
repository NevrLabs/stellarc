import { config } from "dotenv-mono";
import { App } from "octokit";

config();

let current: { app: App; settings: string } | null = null;

// Resolve the GitHub App private key from env in whichever form the host
// can carry. Orchestrators like Portainer's form-based stack editor strip
// real newlines from env values, so users end up with either an empty key
// or a single line containing literal "\n" sequences. Support three shapes:
//
//   1. GITHUB_PRIVATE_KEY = real multi-line PEM (the canonical form)
//   2. GITHUB_PRIVATE_KEY = single line with literal `\n` separators
//   3. GITHUB_PRIVATE_KEY_BASE64 = base64-encoded PEM (no newline issues)
//
// Returns "" when nothing is set; the caller's existence check handles that.
export function resolveGithubPrivateKey(): string {
  const base64 = process.env.GITHUB_PRIVATE_KEY_BASE64;
  if (base64 && base64.trim() !== "") {
    return Buffer.from(base64.trim(), "base64").toString("utf8");
  }
  const raw = process.env.GITHUB_PRIVATE_KEY ?? "";
  if (raw.includes("\\n") && !raw.includes("\n")) {
    return raw.replace(/\\n/g, "\n");
  }
  return raw;
}

/** One App for the process. It follows settings that changed: every test file
 * brings its own. */
export function getGithubApp(): App | null {
  const appId = process.env.GITHUB_APP_ID;
  const secret = process.env.GITHUB_WEBHOOK_SECRET;
  const privateKey = resolveGithubPrivateKey();
  if (!secret || !appId || !privateKey) {
    return null;
  }

  const settings = JSON.stringify([appId, secret, privateKey]);
  if (current?.settings !== settings) {
    current = {
      app: new App({ appId, privateKey, webhooks: { secret } }),
      settings,
    };
  }

  return current.app;
}

export async function getInstallationOctokit(installationId: number) {
  const app = getGithubApp();
  if (!app) {
    throw new Error("GitHub App not configured");
  }
  return app.getInstallationOctokit(installationId);
}
