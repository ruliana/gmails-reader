import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export interface Env {
  OAUTH_KV: KVNamespace;
  DB: D1Database;
  /** Google OAuth "Web application" client. */
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  /** Google accounts allowed to use this MCP server: comma, space or newline separated. */
  ALLOWED_EMAILS: string;
  /** 32+ random characters. Encrypts stored Google tokens and signs consent cookies. */
  APP_SECRET: string;
  /** Injected by OAuthProvider. */
  OAUTH_PROVIDER: OAuthHelpers;
}

/** What a signed-in MCP session carries (encrypted by the OAuth provider). */
export interface UserProps extends Record<string, unknown> {
  /** The signed-in user's Google address, lowercase. Every linked account belongs to one user. */
  email: string;
}

export function assertConfigured(env: Env): void {
  const missing = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "ALLOWED_EMAILS", "APP_SECRET"].filter(
    (k) => !(env as unknown as Record<string, unknown>)[k],
  );
  if (missing.length) throw new ConfigError(`Missing secrets: ${missing.join(", ")}`);
  if (env.APP_SECRET.length < 32) throw new ConfigError("APP_SECRET must be at least 32 characters");
}

export class ConfigError extends Error {}

export function allowedEmails(env: Env): Set<string> {
  return new Set(
    (env.ALLOWED_EMAILS ?? "")
      .split(/[\s,;]+/)
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function isAllowed(env: Env, email: string | undefined): boolean {
  return !!email && allowedEmails(env).has(email.trim().toLowerCase());
}
