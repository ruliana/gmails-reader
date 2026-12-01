import { decrypt, encrypt, randomToken, sha256 } from "./crypto";
import type { Env } from "./env";
import { GoogleAuthError, refreshAccessToken } from "./google";

export type AccountStatus = "active" | "needs_relink";

export interface AccountRow {
  user_email: string;
  email: string;
  refresh_token_enc: string;
  access_token_enc: string | null;
  access_token_expires_at: number | null;
  status: AccountStatus;
  linked_at: number;
  updated_at: number;
}

export interface AccountSummary {
  email: string;
  status: AccountStatus;
  linked_at: string;
}

const now = () => Math.floor(Date.now() / 1000);

// Every query is scoped to the signed-in user: a user never sees another user's accounts.

const lc = (e: string) => e.trim().toLowerCase();
const ctx = (kind: "refresh" | "access", row: { user_email: string; email: string }) => `${kind}:${row.user_email}:${row.email}`;

export async function listAccounts(env: Env, user: string): Promise<AccountSummary[]> {
  const { results } = await env.DB.prepare(
    "SELECT email, status, linked_at FROM accounts WHERE user_email = ? ORDER BY linked_at",
  )
    .bind(lc(user))
    .all<Pick<AccountRow, "email" | "status" | "linked_at">>();
  return results.map((r) => ({ email: r.email, status: r.status, linked_at: new Date(r.linked_at * 1000).toISOString() }));
}

export async function getAccount(env: Env, user: string, email: string): Promise<AccountRow | null> {
  return env.DB.prepare("SELECT * FROM accounts WHERE user_email = ? AND email = ?").bind(lc(user), lc(email)).first<AccountRow>();
}

export async function saveAccount(
  env: Env,
  user: string,
  email: string,
  refreshToken: string,
  accessToken: string,
  expiresIn: number,
): Promise<void> {
  const key = { user_email: lc(user), email: lc(email) };
  const t = now();
  await env.DB.prepare(
    `INSERT INTO accounts (user_email, email, refresh_token_enc, access_token_enc, access_token_expires_at, status, linked_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, 'active', ?6, ?6)
     ON CONFLICT(user_email, email) DO UPDATE SET refresh_token_enc = ?3, access_token_enc = ?4,
       access_token_expires_at = ?5, status = 'active', updated_at = ?6`,
  )
    .bind(
      key.user_email,
      key.email,
      await encrypt(env.APP_SECRET, refreshToken, ctx("refresh", key)),
      await encrypt(env.APP_SECRET, accessToken, ctx("access", key)),
      t + expiresIn,
      t,
    )
    .run();
}

export async function deleteAccount(env: Env, user: string, email: string): Promise<AccountRow | null> {
  const row = await getAccount(env, user, email);
  if (row) await env.DB.prepare("DELETE FROM accounts WHERE user_email = ? AND email = ?").bind(row.user_email, row.email).run();
  return row;
}

/** How many users (other than this row's) still link the same Gmail account. */
export async function otherLinksCount(env: Env, row: AccountRow): Promise<number> {
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM accounts WHERE email = ? AND user_email != ?")
    .bind(row.email, row.user_email)
    .first<{ n: number }>();
  return r?.n ?? 0;
}

export async function decryptRefreshToken(env: Env, row: AccountRow): Promise<string> {
  return decrypt(env.APP_SECRET, row.refresh_token_enc, ctx("refresh", row));
}

export class AccountUnavailableError extends Error {}

/** A valid Google access token for the account, refreshing (and caching) it when needed. */
export async function accessTokenFor(env: Env, row: AccountRow): Promise<string> {
  if (row.status === "needs_relink") {
    throw new AccountUnavailableError(`${row.email} needs to be linked again (Google access was revoked or expired). Use link_account.`);
  }
  if (row.access_token_enc && row.access_token_expires_at && row.access_token_expires_at - 120 > now()) {
    return decrypt(env.APP_SECRET, row.access_token_enc, ctx("access", row));
  }
  let token;
  try {
    token = await refreshAccessToken(env, await decryptRefreshToken(env, row));
  } catch (err) {
    if (err instanceof GoogleAuthError && err.isRevoked) {
      await env.DB.prepare(
        "UPDATE accounts SET status = 'needs_relink', access_token_enc = NULL, updated_at = ? WHERE user_email = ? AND email = ?",
      )
        .bind(now(), row.user_email, row.email)
        .run();
      throw new AccountUnavailableError(`${row.email} needs to be linked again (Google said: ${err.message}). Use link_account.`);
    }
    throw err;
  }
  const t = now();
  const sets = ["access_token_enc = ?1", "access_token_expires_at = ?2", "updated_at = ?3"];
  const binds: unknown[] = [await encrypt(env.APP_SECRET, token.access_token, ctx("access", row)), t + token.expires_in, t];
  if (token.refresh_token) {
    sets.push("refresh_token_enc = ?4");
    binds.push(await encrypt(env.APP_SECRET, token.refresh_token, ctx("refresh", row)));
  }
  binds.push(row.user_email, row.email);
  await env.DB.prepare(`UPDATE accounts SET ${sets.join(", ")} WHERE user_email = ?${binds.length - 1} AND email = ?${binds.length}`)
    .bind(...binds)
    .run();
  return token.access_token;
}

// ---- one-time tokens (link URLs and link-flow state) ----

export type TokenKind = "link" | "state";

export async function createOneTimeToken(env: Env, kind: TokenKind, ttlSeconds: number, data?: string): Promise<string> {
  const token = randomToken();
  await env.DB.prepare("INSERT INTO link_tokens (token_hash, kind, data, expires_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256(token), kind, data ?? null, now() + ttlSeconds)
    .run();
  return token;
}

/** Consumes a token atomically: returns its data once, then it is gone. */
export async function consumeOneTimeToken(env: Env, kind: TokenKind, token: string): Promise<{ data: string | null } | null> {
  const row = await env.DB.prepare(
    "DELETE FROM link_tokens WHERE token_hash = ? AND kind = ? AND expires_at > ? RETURNING data",
  )
    .bind(await sha256(token), kind, now())
    .first<{ data: string | null }>();
  return row ?? null;
}

export async function purgeExpiredTokens(env: Env): Promise<void> {
  await env.DB.prepare("DELETE FROM link_tokens WHERE expires_at <= ?").bind(now()).run();
}
