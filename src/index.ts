import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { OWNER_CALLBACK_PATH, handleAuthorize, handleOwnerCallback } from "./auth";
import { ConfigError, assertConfigured, sameEmail, type Env, type OwnerProps } from "./env";
import { messagePage } from "./html";
import { LINK_CALLBACK_PATH, LINK_PATH, handleLink, handleLinkCallback } from "./link";
import { createServer } from "./mcp";
import { purgeExpiredTokens } from "./store";

const MCP_PATH = "/mcp";
const DAY = 24 * 60 * 60;

const mcpApi = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext & { props?: OwnerProps }): Promise<Response> {
    // Defense in depth: the grant was issued to the owner, but OWNER_EMAIL may have changed since.
    if (!ctx.props?.email || !sameEmail(ctx.props.email, env.OWNER_EMAIL)) {
      return new Response("Forbidden: this grant does not belong to the configured owner. Reconnect.", { status: 403 });
    }
    const origin = new URL(request.url).origin;
    const handler = createMcpHandler(() => createServer(env, origin), { route: MCP_PATH });
    return handler(request, env, ctx);
  },
};

const pages = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    switch (pathname) {
      case "/authorize":
        return handleAuthorize(request, env);
      case OWNER_CALLBACK_PATH:
        return handleOwnerCallback(request, env);
      case LINK_PATH:
        return handleLink(request, env);
      case LINK_CALLBACK_PATH:
        return handleLinkCallback(request, env);
      case "/":
        return messagePage("gmails-reader", "Read-only MCP server for Gmail. Add " + new URL(MCP_PATH, request.url).href + " as a connector in your MCP client.");
      default:
        return new Response("Not found", { status: 404 });
    }
  },
};

function makeProvider(origin: string) {
  return new OAuthProvider<Env>({
    apiRoute: MCP_PATH,
    apiHandler: mcpApi as never,
    defaultHandler: pages as never,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    clientIdMetadataDocumentEnabled: true,
    resourceMetadata: { resource: origin + MCP_PATH, authorization_servers: [origin] },
    accessTokenTTL: 60 * 60,
    refreshTokenTTL: 30 * DAY,
    // Sliding: stays connected as long as the client is used at least once a month.
    refreshTokenIdleTTL: 30 * DAY,
  });
}

// The public URL isn't known until deploy, so the provider is built per origin (workers.dev or a custom domain).
const providers = new Map<string, OAuthProvider<Env>>();
function providerFor(origin: string) {
  let p = providers.get(origin);
  if (!p) providers.set(origin, (p = makeProvider(origin)));
  return p;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      assertConfigured(env);
    } catch (err) {
      if (err instanceof ConfigError) return new Response(`Server not configured: ${err.message}`, { status: 500 });
      throw err;
    }
    return providerFor(new URL(request.url).origin).fetch(request, env, ctx);
  },

  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    await purgeExpiredTokens(env);
    const anyProvider = providers.values().next().value ?? makeProvider("https://cleanup.invalid");
    await anyProvider.purgeExpiredData(env);
  },
} satisfies ExportedHandler<Env>;
