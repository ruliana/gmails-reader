import { decrypt, encrypt, pkceChallenge, randomToken } from "./crypto";
import { isAllowed, type Env } from "./env";
import { GMAIL_READONLY, GoogleAuthError, exchangeCode, googleAuthUrl, isPersonalGmail, userInfo } from "./google";
import { escapeHtml, htmlResponse, linkStartPage, messagePage } from "./html";
import { consumeOneTimeToken, createOneTimeToken, saveAccount } from "./store";

/**
 * Linking extra Gmail accounts. The link_account MCP tool mints a one-time URL
 * (/link?t=...). The GET only shows a button, so link previews can't burn the token;
 * the POST consumes it and starts Google's consent with a browser-bound state.
 */

export const LINK_PATH = "/link";
export const LINK_CALLBACK_PATH = "/link/callback";
const LINK_TTL = 15 * 60;
const STATE_TTL = 10 * 60;
const STATE_COOKIE = "__Host-gmails-link";

interface LinkData {
  /** The signed-in user who asked for the link; the account is linked to them only. */
  user: string;
  loginHint?: string;
}
interface StateData {
  user: string;
  verifier: string;
  binding: string;
  loginHint?: string;
}

export async function createLinkUrl(
  env: Env,
  origin: string,
  user: string,
  loginHint?: string,
): Promise<{ url: string; expiresInMinutes: number }> {
  const data: LinkData = { user: user.toLowerCase(), ...(loginHint ? { loginHint } : {}) };
  const token = await createOneTimeToken(env, "link", LINK_TTL, JSON.stringify(data));
  return { url: `${origin}${LINK_PATH}?t=${encodeURIComponent(token)}`, expiresInMinutes: LINK_TTL / 60 };
}

export async function handleLink(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  if (req.method === "GET") {
    const t = url.searchParams.get("t");
    if (!t) return messagePage("Link a Gmail account", "Missing link token. Ask your assistant for a new link (link_account).", 400);
    return linkStartPage(t);
  }
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const form = await req.formData();
  const consumed = await consumeOneTimeToken(env, "link", String(form.get("t") ?? ""));
  if (!consumed) {
    return messagePage("Link expired", "This link was already used or has expired. Ask your assistant for a new one (link_account).", 400);
  }
  const link = JSON.parse(consumed.data ?? "{}") as LinkData;
  if (!isAllowed(env, link.user)) return messagePage("Not allowed", "This link belongs to a user who no longer has access.", 403);
  const state: StateData = { user: link.user, verifier: randomToken(48), binding: randomToken(), loginHint: link.loginHint };
  const stateToken = await createOneTimeToken(env, "state", STATE_TTL, await encrypt(env.APP_SECRET, JSON.stringify(state), "link-state"));

  const location = googleAuthUrl(env, {
    redirectUri: url.origin + LINK_CALLBACK_PATH,
    state: stateToken,
    codeChallenge: await pkceChallenge(state.verifier),
    scopes: ["openid", "email", GMAIL_READONLY],
    offline: true,
    loginHint: link.loginHint,
  });
  const headers = new Headers({ Location: location, "Cache-Control": "no-store" });
  headers.append("Set-Cookie", `${STATE_COOKIE}=${state.binding}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${STATE_TTL}`);
  return new Response(null, { status: 302, headers });
}

export async function handleLinkCallback(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const stateToken = url.searchParams.get("state") ?? "";
  const consumed = stateToken ? await consumeOneTimeToken(env, "state", stateToken) : null;
  if (!consumed?.data) return messagePage("Link failed", "This sign-in expired or was already used. Ask for a new link.", 400);

  const state = JSON.parse(await decrypt(env.APP_SECRET, consumed.data, "link-state")) as StateData;
  const cookie = readCookie(req, STATE_COOKIE);
  const clear = new Headers();
  clear.append("Set-Cookie", `${STATE_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`);
  if (!cookie || cookie !== state.binding) {
    return htmlResponse("Link failed", "<p>Finish linking in the same browser where you started. Ask for a new link.</p>", 400, clear);
  }

  const error = url.searchParams.get("error");
  const code = url.searchParams.get("code");
  if (error || !code) return htmlResponse("Link cancelled", `<p>Google returned: ${escapeHtml(error ?? "no code")}.</p>`, 400, clear);

  let token;
  try {
    token = await exchangeCode(env, code, url.origin + LINK_CALLBACK_PATH, state.verifier);
  } catch (err) {
    if (!(err instanceof GoogleAuthError)) throw err;
    return htmlResponse("Link failed", `<p>${escapeHtml(err.message.replace(/\.+$/, ""))}. Ask for a new link and try again.</p>`, 502, clear);
  }
  const granted = (token.scope ?? "").split(" ");
  if (!granted.includes(GMAIL_READONLY)) {
    return htmlResponse(
      "Gmail permission missing",
      "<p>The Gmail read permission was not granted. Ask for a new link and keep the Gmail box ticked on Google's consent screen.</p>",
      400,
      clear,
    );
  }
  if (!token.refresh_token) {
    return htmlResponse("Link failed", "<p>Google did not return a refresh token. Ask for a new link and try again.</p>", 400, clear);
  }
  const user = await userInfo(token.access_token);
  if (!user.email_verified || !isPersonalGmail(user.email)) {
    return htmlResponse(
      "Account not supported",
      `<p>${escapeHtml(user.email)} is not a personal Gmail address. Only @gmail.com accounts can be linked.</p>`,
      400,
      clear,
    );
  }
  if (!isAllowed(env, state.user)) {
    return htmlResponse("Not allowed", "<p>The user who asked for this link no longer has access.</p>", 403, clear);
  }
  await saveAccount(env, state.user, user.email, token.refresh_token, token.access_token, token.expires_in);
  return htmlResponse(
    "Gmail account linked",
    `<p><strong>${escapeHtml(user.email)}</strong> is linked (read-only). You can close this tab and go back to your assistant.</p>`,
    200,
    clear,
  );
}

function readCookie(req: Request, name: string): string | null {
  const header = req.headers.get("Cookie") ?? "";
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}
