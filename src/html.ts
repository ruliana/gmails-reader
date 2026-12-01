import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";

export const escapeHtml = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;color:#222;background:#fff}
  @media (prefers-color-scheme:dark){body{color:#eee;background:#111}}
  button{font:inherit;padding:.5rem 1rem;margin-right:.5rem;cursor:pointer}
  .warn{border-left:4px solid #c80;padding-left:.75rem}
</style></head><body><h1>${escapeHtml(title)}</h1>${body}</body></html>`;
}

export function htmlResponse(title: string, body: string, status = 200, headers?: Headers): Response {
  const h = new Headers(headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) h.set(k, v);
  return new Response(layout(title, body), { status, headers: h });
}

export function messagePage(title: string, message: string, status = 200): Response {
  return htmlResponse(title, `<p>${escapeHtml(message)}</p>`, status);
}

export function consentPage(d: ConsentDescription, handle: string, headers: Headers): Response {
  const name = escapeHtml(d.clientName);
  const origin = d.clientDomain
    ? `Published by <strong>${escapeHtml(d.clientDomain)}</strong>.`
    : "This app registered itself; its name is not verified.";
  const body = `
<p><strong>${name}</strong> wants read-only access to every Gmail account linked to this server.</p>
<p>${origin} Access will be sent to <strong>${escapeHtml(d.redirectHost)}</strong>.</p>
${d.redirectIsLoopback ? '<p class="warn"><strong>This sends access to an app on your computer.</strong> Continue only if you just started connecting from it.</p>' : ""}
<p>Next you will sign in with Google to prove you are the owner.</p>
<form method="post">
  <input type="hidden" name="handle" value="${escapeHtml(handle)}">
  <button name="decision" value="approve">Allow</button>
  <button name="decision" value="deny">Deny</button>
</form>`;
  return htmlResponse(`Connect ${d.clientName}?`, body, 200, headers);
}

export function linkStartPage(token: string): Response {
  return htmlResponse(
    "Link a Gmail account",
    `<p>Sign in with the Gmail account you want to add. It will be readable (read-only) through this MCP server.</p>
<p>Google will show an "unverified app" warning because this is a personal app. Choose <em>Advanced</em>, then continue, and keep the Gmail permission ticked.</p>
<form method="post">
  <input type="hidden" name="t" value="${escapeHtml(token)}">
  <button>Continue with Google</button>
</form>`,
  );
}
