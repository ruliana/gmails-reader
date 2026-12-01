import { AuthorizationError, CimdFetchError, authorizationErrorRedirect } from "@cloudflare/workers-oauth-provider";
import type { AuthRequest } from "@cloudflare/workers-oauth-provider";
import { derivedSecret, pkceChallenge, randomToken } from "./crypto";
import { isAllowed, type Env, type UserProps } from "./env";
import { GMAIL_READONLY, GoogleAuthError, exchangeCode, googleAuthUrl, isPersonalGmail, userInfo } from "./google";
import { consentPage, messagePage } from "./html";
import { saveAccount } from "./store";

/**
 * User sign-in for MCP clients: consent page, then Google, then back to the client.
 * Only addresses in ALLOWED_EMAILS get a grant. The same Google sign-in also links the
 * user's own Gmail (read-only) as one of their searchable accounts.
 */

export const OWNER_CALLBACK_PATH = "/callback";

async function rememberOptions(env: Env) {
  return { secret: await derivedSecret(env.APP_SECRET, "consent-cookie") };
}

async function redirectToGoogle(env: Env, origin: string, request: AuthRequest, headers?: Headers): Promise<Response> {
  const verifier = randomToken(48);
  const up = await env.OAUTH_PROVIDER.beginUpstream(request, { data: { verifier }, headers });
  up.headers.set(
    "Location",
    googleAuthUrl(env, {
      redirectUri: origin + OWNER_CALLBACK_PATH,
      state: up.state,
      codeChallenge: await pkceChallenge(verifier),
      scopes: ["openid", "email", GMAIL_READONLY],
      // Google issues a refresh token only on the consent screen, and the user isn't known yet.
      offline: true,
    }),
  );
  return new Response(null, { status: 302, headers: up.headers });
}

export async function handleAuthorize(req: Request, env: Env): Promise<Response> {
  const origin = new URL(req.url).origin;
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (req.method === "GET") {
      const request = await oauth.parseAuthRequest(req);
      if (await oauth.isConsentRemembered(req, request, await rememberOptions(env))) {
        return redirectToGoogle(env, origin, request);
      }
      const details = await oauth.describeConsent(request);
      const consent = await oauth.beginConsent(request);
      return consentPage(details, consent.handle, consent.headers);
    }
    if (req.method === "POST") {
      const form = await req.formData();
      const handle = String(form.get("handle") ?? "");
      if (form.get("decision") !== "approve") {
        const denied = await oauth.denyConsent(req, handle);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      const approved = await oauth.approveConsent(req, handle, { remember: await rememberOptions(env) });
      return redirectToGoogle(env, origin, approved.request, approved.headers);
    }
    return new Response("Method not allowed", { status: 405 });
  } catch (err) {
    return authErrorResponse(err);
  }
}

export async function handleOwnerCallback(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  try {
    const { request, data, headers } = await env.OAUTH_PROVIDER.finishUpstream<{ verifier: string }>(req);
    const code = url.searchParams.get("code");
    if (url.searchParams.get("error") || !code) {
      headers.set("Location", authorizationErrorRedirect(request, "access_denied", "Google sign-in was cancelled"));
      return new Response(null, { status: 302, headers });
    }
    const token = await exchangeCode(env, code, url.origin + OWNER_CALLBACK_PATH, data.verifier);
    const user = await userInfo(token.access_token);
    if (!user.email_verified || !isAllowed(env, user.email)) {
      return messagePage("Not allowed", `${user.email} is not allowed to use this server. Ask its owner to add you.`, 403);
    }
    // Link the user's own Gmail when Google granted read access and a refresh token.
    const granted = (token.scope ?? "").split(" ");
    if (token.refresh_token && granted.includes(GMAIL_READONLY) && isPersonalGmail(user.email)) {
      await saveAccount(env, user.email, user.email, token.refresh_token, token.access_token, token.expires_in);
    }
    const props: UserProps = { email: user.email };
    const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
      request,
      userId: user.email,
      metadata: {},
      scope: request.scope,
      props,
    });
    headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers });
  } catch (err) {
    return authErrorResponse(err);
  }
}

function authErrorResponse(err: unknown): Response {
  if (err instanceof AuthorizationError) {
    if (err.redirectTo) return Response.redirect(err.redirectTo, 302);
    return messagePage("Authorization failed", `${err.description} Start connecting again from your MCP client.`, 400);
  }
  if (err instanceof CimdFetchError) return messagePage("Authorization failed", "This app could not be verified.", 400);
  if (err instanceof GoogleAuthError) return messagePage("Google sign-in failed", `${err.message.replace(/\.+$/, "")}. Start connecting again from your MCP client.`, 502);
  throw err;
}
