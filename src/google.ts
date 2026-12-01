import type { Env } from "./env";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";

export const GMAIL_READONLY = "https://www.googleapis.com/auth/gmail.readonly";

export interface AuthUrlOptions {
  redirectUri: string;
  state: string;
  codeChallenge: string;
  scopes: string[];
  /** Ask for a refresh token (linking a Gmail account). */
  offline?: boolean;
  /** Force the consent screen so Google issues a new refresh token. Defaults to `offline`. */
  forceConsent?: boolean;
  loginHint?: string;
}

export function googleAuthUrl(env: Env, o: AuthUrlOptions): string {
  const u = new URL(AUTH_URL);
  u.searchParams.set("client_id", env.GOOGLE_CLIENT_ID);
  u.searchParams.set("redirect_uri", o.redirectUri);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("scope", o.scopes.join(" "));
  u.searchParams.set("state", o.state);
  u.searchParams.set("code_challenge", o.codeChallenge);
  u.searchParams.set("code_challenge_method", "S256");
  if (o.offline) u.searchParams.set("access_type", "offline");
  // consent forces Google to issue a refresh token even if the app was approved before.
  u.searchParams.set("prompt", (o.forceConsent ?? o.offline) ? "consent select_account" : "select_account");
  if (o.offline) u.searchParams.set("include_granted_scopes", "true");
  if (o.loginHint) u.searchParams.set("login_hint", o.loginHint);
  return u.toString();
}

export interface TokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  scope?: string;
  id_token?: string;
}

export class GoogleAuthError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
  ) {
    super(message);
  }
  /** The refresh token is gone for good (revoked, expired, password change). */
  get isRevoked(): boolean {
    return this.code === "invalid_grant";
  }
}

async function tokenRequest(body: Record<string, string>): Promise<TokenResponse> {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const code = typeof json.error === "string" ? json.error : `http_${res.status}`;
    const desc = typeof json.error_description === "string" ? json.error_description : "";
    throw new GoogleAuthError(`Google token endpoint: ${code} ${desc}`.trim(), code, res.status);
  }
  return json as unknown as TokenResponse;
}

export function exchangeCode(env: Env, code: string, redirectUri: string, verifier: string) {
  return tokenRequest({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
    client_id: env.GOOGLE_CLIENT_ID,
    client_secret: env.GOOGLE_CLIENT_SECRET,
  });
}

export function refreshAccessToken(env: Env, refreshToken: string) {
  return tokenRequest({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: env.GOOGLE_CLIENT_ID,
    client_secret: env.GOOGLE_CLIENT_SECRET,
  });
}

export interface UserInfo {
  email: string;
  email_verified: boolean;
}

export async function userInfo(accessToken: string): Promise<UserInfo> {
  const res = await fetch(USERINFO_URL, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!res.ok) throw new Error(`Google userinfo failed: HTTP ${res.status}`);
  const json = (await res.json()) as { email?: string; email_verified?: boolean | string };
  if (!json.email) throw new Error("Google did not return an email address");
  return { email: json.email.toLowerCase(), email_verified: json.email_verified === true || json.email_verified === "true" };
}

/** Best effort: tells Google to drop the grant. */
export async function revokeToken(token: string): Promise<boolean> {
  const res = await fetch(REVOKE_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token }),
  });
  return res.ok;
}

export function isPersonalGmail(email: string): boolean {
  return /@(gmail|googlemail)\.com$/i.test(email.trim());
}
