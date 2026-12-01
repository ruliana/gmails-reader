import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { createServer } from "../src/mcp";
import { saveAccount } from "../src/store";

/** Just enough of D1 on top of node:sqlite. */
function fakeD1(): D1Database {
  const db = new DatabaseSync(":memory:");
  const dir = new URL("../migrations/", import.meta.url);
  for (const f of readdirSync(dir).sort()) db.exec(readFileSync(new URL(f, dir), "utf8"));
  const stmt = (sql: string, params: unknown[] = []) => ({
    bind: (...p: unknown[]) => stmt(sql, p),
    first: async () => (db.prepare(sql).get(...(params as never[])) as unknown) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...(params as never[])) }),
    run: async () => (db.prepare(sql).run(...(params as never[])), { success: true }),
  });
  return { prepare: (sql: string) => stmt(sql) } as unknown as D1Database;
}

const b64 = (s: string) => Buffer.from(s).toString("base64url");

function gmailMock() {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input.toString() : input.url);
    const auth = new Headers(init?.headers).get("Authorization") ?? "";
    const acct = auth.includes("tok-a") ? "a" : "b";
    if (url.hostname === "oauth2.googleapis.com") throw new Error("token refresh not expected");
    if (url.pathname === "/gmail/v1/users/me/messages") {
      expect(url.searchParams.get("q")).toBe('from:"Ana Lima" after:2024/01/01');
      return Response.json({ messages: [{ id: `${acct}1`, threadId: `t${acct}` }], resultSizeEstimate: 1 });
    }
    if (url.pathname === "/batch/gmail/v1") {
      const boundary = "resp_x";
      const msg = {
        id: `${acct}1`,
        threadId: `t${acct}`,
        internalDate: acct === "a" ? "1700000000000" : "1710000000000",
        snippet: "hello",
        labelIds: ["INBOX", "Label_9"],
        payload: { headers: [{ name: "From", value: "Ana Lima <ana@x.com>" }, { name: "Subject", value: `Hi ${acct}` }] },
      };
      const text = `--${boundary}\r\nContent-Type: application/http\r\nContent-ID: <response-m0>\r\n\r\nHTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(msg)}\r\n--${boundary}--\r\n`;
      return new Response(text, { headers: { "Content-Type": `multipart/mixed; boundary=${boundary}` } });
    }
    if (url.pathname.startsWith("/gmail/v1/users/me/messages/")) {
      return Response.json({
        id: "a1",
        threadId: "ta",
        internalDate: "1700000000000",
        payload: {
          mimeType: "multipart/alternative",
          headers: [{ name: "Subject", value: "Hi a" }, { name: "From", value: "Ana <ana@x.com>" }],
          parts: [{ mimeType: "text/plain", body: { data: b64("Body text") } }],
        },
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
}

describe("MCP server", () => {
  let env: Env;
  let rpc: (method: string, params?: unknown) => Promise<any>;

  beforeEach(async () => {
    env = { DB: fakeD1(), APP_SECRET: "s".repeat(40), GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "sec", ALLOWED_EMAILS: "me@gmail.com, friend@gmail.com" } as Env;
    await saveAccount(env, "me@gmail.com", "a@gmail.com", "refresh-a", "tok-a", 3600);
    await saveAccount(env, "me@gmail.com", "b@gmail.com", "refresh-b", "tok-b", 3600);
    // A friend's accounts: one private, one also linked by me (shared family inbox).
    await saveAccount(env, "friend@gmail.com", "secret@gmail.com", "refresh-s", "tok-s", 3600);
    await saveAccount(env, "friend@gmail.com", "b@gmail.com", "refresh-b2", "tok-b", 3600);
    vi.stubGlobal("fetch", gmailMock());
    rpc = rpcAs("me@gmail.com");
    await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  });

  function rpcAs(user: string) {
    const handler = createMcpHandler(() => createServer(env, "https://mcp.example.com", user));
    let id = 0;
    return async (method: string, params?: unknown): Promise<any> => {
      const res = await handler.fetch(
        new Request("https://mcp.example.com/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" },
          body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
        }),
      );
      const text = await res.text();
      const data = text.startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:")) ?? "").slice(5);
      return JSON.parse(data);
    };
  }
  afterEach(() => vi.unstubAllGlobals());

  it("lists tools, including ChatGPT's search and fetch", async () => {
    const r = await rpc("tools/list");
    const names = r.result.tools.map((t: { name: string }) => t.name).sort();
    expect(names).toEqual(
      ["fetch", "get_attachment_text", "get_message", "get_thread", "link_account", "list_accounts", "list_labels", "search", "search_emails", "unlink_account"].sort(),
    );
    const search = r.result.tools.find((t: { name: string }) => t.name === "search_emails");
    expect(search.inputSchema.properties.after).toBeDefined();
    expect(search.annotations.readOnlyHint).toBe(true);
  });

  it("searches across accounts, newest first", async () => {
    const r = await rpc("tools/call", { name: "search_emails", arguments: { from: "Ana Lima", after: "2024-01-01" } });
    const out = JSON.parse(r.result.content[0].text);
    expect(out.gmail_query).toBe('from:"Ana Lima" after:2024/01/01');
    expect(out.messages.map((m: any) => m.account)).toEqual(["b@gmail.com", "a@gmail.com"]);
    expect(out.messages[0].labels).toEqual(["INBOX"]);
    expect(out.messages[0].url).toBe("https://mail.google.com/mail/u/b%40gmail.com/#all/tb");
  });

  it("fetch returns ChatGPT's document shape", async () => {
    const r = await rpc("tools/call", { name: "fetch", arguments: { id: "a@gmail.com/a1" } });
    const doc = JSON.parse(r.result.content[0].text);
    expect(doc.title).toBe("Hi a");
    expect(doc.text).toContain("Body text");
    expect(doc.url).toContain("#all/ta");
  });

  it("reports unknown accounts as tool errors", async () => {
    const r = await rpc("tools/call", { name: "get_message", arguments: { account: "z@gmail.com", message_id: "x" } });
    expect(r.result.isError).toBe(true);
    expect(r.result.content[0].text).toContain("not linked");
  });

  it("link_account returns a one-time URL on this server", async () => {
    const r = await rpc("tools/call", { name: "link_account", arguments: { email: "new@gmail.com" } });
    expect(JSON.parse(r.result.content[0].text).url).toMatch(/^https:\/\/mcp\.example\.com\/link\?t=/);
  });

  it("never shows another user's accounts", async () => {
    const mine = JSON.parse((await rpc("tools/call", { name: "list_accounts", arguments: {} })).result.content[0].text);
    expect(mine.accounts.map((a: any) => a.email).sort()).toEqual(["a@gmail.com", "b@gmail.com"]);
    const r = await rpc("tools/call", { name: "get_message", arguments: { account: "secret@gmail.com", message_id: "x" } });
    expect(r.result.isError).toBe(true);
    const s = await rpc("tools/call", { name: "search_emails", arguments: { accounts: ["secret@gmail.com"] } });
    expect(s.result.isError).toBe(true);

    const friend = rpcAs("friend@gmail.com");
    const theirs = JSON.parse((await friend("tools/call", { name: "list_accounts", arguments: {} })).result.content[0].text);
    expect(theirs.accounts.map((a: any) => a.email).sort()).toEqual(["b@gmail.com", "secret@gmail.com"]);
  });

  it("unlinking a shared Gmail keeps the other user's link and Google grant", async () => {
    const r = await rpc("tools/call", { name: "unlink_account", arguments: { email: "b@gmail.com" } });
    expect(JSON.parse(r.result.content[0].text)).toEqual({ removed: "b@gmail.com", google_access_revoked: false });
    const friend = rpcAs("friend@gmail.com");
    const theirs = JSON.parse((await friend("tools/call", { name: "list_accounts", arguments: {} })).result.content[0].text);
    expect(theirs.accounts.map((a: any) => a.email)).toContain("b@gmail.com");
  });
});
