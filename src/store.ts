import { decrypt, encrypt, randomToken, sha256 } from "./crypto";
import type { Env } from "./env";
import { GoogleAuthError, refreshAccessToken } from "./google";

export type AccountStatus = "active" | "needs_relink";

export interface AccountRow {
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

export async function listAccounts(env: Env): Promise<AccountSummary[]> {
  const { results } = await env.DB.prepare(
    "SELECT email, status, linked_at FROM accounts ORDER BY linked_at",
  ).all<Pick<AccountRow, "email" | "status" | "linked_at">>();
  return results.map((r) => ({ email: r.email, status: r.status, linked_at: new Date(r.linked_at * 1000).toISOString() }));
}

export async function getAccount(env: Env, email: string): Promise<AccountRow | null> {
  return env.DB.prepare("SELECT * FROM accounts WHERE email = ?").bind(email.toLowerCase()).first<AccountRow>();
}

export async function saveAccount(
  env: Env,
  email: string,
  refreshToken: string,
  accessToken: string,
  expiresIn: number,
): Promise<void> {
  const e = email.toLowerCase();
  const t = now();
  await env.DB.prepare(
    `INSERT INTO accounts (email, refresh_token_enc, access_token_enc, access_token_expires_at, status, linked_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, 'active', ?5, ?5)
     ON CONFLICT(email) DO UPDATE SET refresh_token_enc = ?2, access_token_enc = ?3,
       access_token_expires_at = ?4, status = 'active', updated_at = ?5`,
  )
    .bind(
      e,
      await encrypt(env.APP_SECRET, refreshToken, `refresh:${e}`),
      await encrypt(env.APP_SECRET, accessToken, `access:${e}`),
      t + expiresIn,
      t,
    )
    .run();
}

export async function deleteAccount(env: Env, email: string): Promise<AccountRow | null> {
  const row = await getAccount(env, email);
  if (row) await env.DB.prepare("DELETE FROM accounts WHERE email = ?").bind(row.email).run();
  return row;
}

export async function decryptRefreshToken(env: Env, row: AccountRow): Promise<string> {
  return decrypt(env.APP_SECRET, row.refresh_token_enc, `refresh:${row.email}`);
}

export class AccountUnavailableError extends Error {}

/** A valid Google access token for the account, refreshing (and caching) it when needed. */
export async function accessTokenFor(env: Env, row: AccountRow): Promise<string> {
  if (row.status === "needs_relink") {
    throw new AccountUnavailableError(`${row.email} needs to be linked again (Google access was revoked or expired). Use link_account.`);
  }
  if (row.access_token_enc && row.access_token_expires_at && row.access_token_expires_at - 120 > now()) {
    return decrypt(env.APP_SECRET, row.access_token_enc, `access:${row.email}`);
  }
  let token;
  try {
    token = await refreshAccessToken(env, await decryptRefreshToken(env, row));
  } catch (err) {
    if (err instanceof GoogleAuthError && err.isRevoked) {
      await env.DB.prepare("UPDATE accounts SET status = 'needs_relink', access_token_enc = NULL, updated_at = ? WHERE email = ?")
        .bind(now(), row.email)
        .run();
      throw new AccountUnavailableError(`${row.email} needs to be linked again (Google said: ${err.message}). Use link_account.`);
    }
    throw err;
  }
  const t = now();
  const sets = ["access_token_enc = ?1", "access_token_expires_at = ?2", "updated_at = ?3"];
  const binds: unknown[] = [await encrypt(env.APP_SECRET, token.access_token, `access:${row.email}`), t + token.expires_in, t];
  if (token.refresh_token) {
    sets.push("refresh_token_enc = ?4");
    binds.push(await encrypt(env.APP_SECRET, token.refresh_token, `refresh:${row.email}`));
  }
  binds.push(row.email);
  await env.DB.prepare(`UPDATE accounts SET ${sets.join(", ")} WHERE email = ?${binds.length}`)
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
