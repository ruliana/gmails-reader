import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export interface Env {
  OAUTH_KV: KVNamespace;
  DB: D1Database;
  /** Google OAuth "Web application" client. */
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  /** The only Google account allowed to sign in to this MCP server. */
  OWNER_EMAIL: string;
  /** 32+ random characters. Encrypts stored Google tokens and signs consent cookies. */
  APP_SECRET: string;
  /** Injected by OAuthProvider. */
  OAUTH_PROVIDER: OAuthHelpers;
}

/** What a signed-in MCP session carries (encrypted by the OAuth provider). */
export interface OwnerProps extends Record<string, unknown> {
  email: string;
}

export function assertConfigured(env: Env): void {
  const missing = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "OWNER_EMAIL", "APP_SECRET"].filter(
    (k) => !(env as unknown as Record<string, unknown>)[k],
  );
  if (missing.length) throw new ConfigError(`Missing secrets: ${missing.join(", ")}`);
  if (env.APP_SECRET.length < 32) throw new ConfigError("APP_SECRET must be at least 32 characters");
}

export class ConfigError extends Error {}

export function sameEmail(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}
