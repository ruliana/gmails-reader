import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Env } from "./env";
import { revokeToken } from "./google";
import {
  GmailApiError,
  batchGetMetadata,
  decodeBase64Url,
  extractBody,
  getAttachment,
  getMessage,
  getThread,
  header,
  listLabels,
  listMessages,
  type GmailMessage,
} from "./gmail";
import { createLinkUrl } from "./link";
import { buildGmailQuery, searchFields } from "./query";
import {
  AccountUnavailableError,
  otherLinksCount,
  accessTokenFor,
  decryptRefreshToken,
  deleteAccount,
  getAccount,
  listAccounts,
  type AccountRow,
} from "./store";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

const ok = (value: unknown): ToolResult => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] });
const fail = (message: string): ToolResult => ({ content: [{ type: "text", text: message }], isError: true });

/** Turns expected failures into tool errors the model can act on. */
async function guard(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof AccountUnavailableError || err instanceof GmailApiError || err instanceof UserError) return fail(err.message);
    throw err;
  }
}

class UserError extends Error {}

export function gmailUrl(account: string, threadId: string): string {
  return `https://mail.google.com/mail/u/${encodeURIComponent(account)}/#all/${threadId}`;
}

async function accountRow(env: Env, user: string, email: string): Promise<AccountRow> {
  const row = await getAccount(env, user, email);
  if (!row) {
    const linked = (await listAccounts(env, user)).map((a) => a.email);
    throw new UserError(`${email} is not linked. Linked accounts: ${linked.join(", ") || "none (use link_account)"}`);
  }
  return row;
}

async function tokenFor(env: Env, user: string, email: string): Promise<{ row: AccountRow; token: string }> {
  const row = await accountRow(env, user, email);
  return { row, token: await accessTokenFor(env, row) };
}

export interface MessageSummary {
  account: string;
  id: string;
  thread_id: string;
  date?: string;
  from?: string;
  to?: string;
  cc?: string;
  subject?: string;
  snippet?: string;
  labels?: string[];
  url: string;
  error?: string;
}

function summarize(account: string, m: GmailMessage): MessageSummary {
  return {
    account,
    id: m.id,
    thread_id: m.threadId,
    date: m.internalDate ? new Date(Number(m.internalDate)).toISOString() : header(m, "Date"),
    from: header(m, "From"),
    to: header(m, "To"),
    cc: header(m, "Cc"),
    subject: header(m, "Subject"),
    snippet: m.snippet,
    labels: (m.labelIds ?? []).filter((l) => !l.startsWith("Label_")),
    url: gmailUrl(account, m.threadId),
  };
}

function renderMessage(account: string, m: GmailMessage, maxChars: number) {
  const body = extractBody(m.payload);
  const truncated = body.text.length > maxChars;
  return {
    ...summarize(account, m),
    reply_to: header(m, "Reply-To"),
    body_format: body.format,
    body: truncated ? body.text.slice(0, maxChars) : body.text,
    body_truncated: truncated ? { total_chars: body.text.length, shown_chars: maxChars } : undefined,
    attachments: body.attachments,
  };
}

interface SearchArgs extends Record<string, unknown> {
  accounts?: string[];
  max_results?: number;
  page_tokens?: Record<string, string>;
  include_spam_trash?: boolean;
}

export async function searchAll(env: Env, user: string, args: SearchArgs & Parameters<typeof buildGmailQuery>[0]) {
  const q = buildGmailQuery(args);
  const linked = await listAccounts(env, user);
  if (!linked.length) throw new UserError("No Gmail accounts are linked yet. Use link_account to add one.");
  const wanted = args.accounts?.length ? args.accounts.map((a) => a.toLowerCase()) : linked.map((a) => a.email);
  const unknown = wanted.filter((w) => !linked.some((l) => l.email === w));
  if (unknown.length) throw new UserError(`Not linked: ${unknown.join(", ")}. Linked accounts: ${linked.map((l) => l.email).join(", ")}`);
  const max = args.max_results ?? 20;

  const perAccount = await Promise.all(
    wanted.map(async (email) => {
      try {
        const { token } = await tokenFor(env, user, email);
        const list = await listMessages(token, q, max, args.page_tokens?.[email], args.include_spam_trash);
        const meta = await batchGetMetadata(
          token,
          list.ids.map((m) => m.id),
        );
        const messages = list.ids.map((m): MessageSummary => {
          const r = meta.get(m.id);
          return r && !(r instanceof Error)
            ? summarize(email, r)
            : { account: email, id: m.id, thread_id: m.threadId, error: "metadata unavailable", url: gmailUrl(email, m.threadId) };
        });
        return { account: email, messages, next_page_token: list.nextPageToken, result_size_estimate: list.resultSizeEstimate };
      } catch (err) {
        if (err instanceof AccountUnavailableError || err instanceof GmailApiError) {
          return { account: email, messages: [] as MessageSummary[], error: err.message };
        }
        throw err;
      }
    }),
  );

  const messages = perAccount.flatMap((a) => a.messages).sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
  return {
    gmail_query: q,
    messages,
    accounts: perAccount.map(({ messages: m, ...rest }) => ({ ...rest, returned: m.length })),
  };
}

/** One server per request, bound to the signed-in user: every tool only sees that user's accounts. */
export function createServer(env: Env, origin: string, user: string): McpServer {
  const server = new McpServer(
    { name: "gmails-reader", version: "0.1.0" },
    {
      instructions:
        "Read-only access to several personal Gmail accounts. Use search_emails (Gmail advanced-search fields, across all linked accounts by default), then get_message or get_thread for full content. Dates are YYYY-MM-DD. Use list_accounts to see linked accounts and link_account to add one.",
    },
  );

  server.registerTool(
    "list_accounts",
    { title: "List linked Gmail accounts", description: "Lists the Gmail accounts this server can read, with their status.", annotations: READ_ONLY },
    async () => guard(async () => ok({ signed_in_as: user, accounts: await listAccounts(env, user) })),
  );

  server.registerTool(
    "link_account",
    {
      title: "Get a link to add a Gmail account",
      description:
        "Returns a one-time URL (valid 15 minutes) that the user opens in a browser to grant read-only access to another personal Gmail account, which then becomes readable by this user only. Also use it to re-link an account whose status is needs_relink. Show the URL to the user; do not open it yourself.",
      inputSchema: z.object({ email: z.string().describe("The Gmail address to link (pre-selected on Google's sign-in page)") }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ email }) =>
      guard(async () => {
        const link = await createLinkUrl(env, origin, user, email);
        return ok({
          url: link.url,
          expires_in_minutes: link.expiresInMinutes,
          instructions:
            "Open the URL, click Continue with Google, and sign in with the Gmail account to add (any account you sign in with there is the one that gets linked). Google warns that the app is unverified (it is your own app): choose Advanced, continue, and keep the Gmail permission ticked.",
        });
      }),
  );

  server.registerTool(
    "unlink_account",
    {
      title: "Remove a linked Gmail account",
      description: "Removes one of the user's linked Gmail accounts. Ask the user to confirm first.",
      inputSchema: z.object({ email: z.string().describe("The linked Gmail address to remove") }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ email }) =>
      guard(async () => {
        const row = await deleteAccount(env, user, email);
        if (!row) throw new UserError(`${email} is not linked.`);
        // Google revokes the whole grant for that Gmail account, so only revoke when no other user still links it.
        let revoked = false;
        if ((await otherLinksCount(env, row)) === 0) {
          try {
            revoked = await revokeToken(await decryptRefreshToken(env, row));
          } catch {
            revoked = false;
          }
        }
        return ok({ removed: row.email, google_access_revoked: revoked });
      }),
  );

  server.registerTool(
    "search_emails",
    {
      title: "Search emails",
      description:
        "Searches Gmail with the same power as Gmail's advanced search, across all linked accounts (or the ones in `accounts`). Fields combine with AND; `query` accepts raw Gmail syntax (OR, -, parentheses, quotes, around:). Returns message summaries sorted newest first; use get_message or get_thread for bodies. To page, pass back `page_tokens` built from each account's next_page_token.",
      inputSchema: z.object({
        ...searchFields,
        accounts: z.array(z.string()).optional().describe("Limit to these linked Gmail addresses. Default: all linked accounts."),
        max_results: z.number().int().min(1).max(100).optional().describe("Max messages per account (default 20)"),
        page_tokens: z.record(z.string(), z.string()).optional().describe("Map of account email to next_page_token from a previous call"),
        include_spam_trash: z.boolean().optional().describe("Include Spam and Trash (default false)"),
      }),
      annotations: READ_ONLY,
    },
    async (args) => guard(async () => ok(await searchAll(env, user, args))),
  );

  server.registerTool(
    "get_message",
    {
      title: "Read an email",
      description: "Returns one message: headers, plain-text body (HTML converted to text) and attachment list.",
      inputSchema: z.object({
        account: z.string().describe("The linked Gmail address the message belongs to"),
        message_id: z.string(),
        max_chars: z.number().int().min(500).max(200000).optional().describe("Body length limit (default 20000)"),
      }),
      annotations: READ_ONLY,
    },
    async ({ account, message_id, max_chars }) =>
      guard(async () => {
        const { row, token } = await tokenFor(env, user, account);
        return ok(renderMessage(row.email, await getMessage(token, message_id), max_chars ?? 20000));
      }),
  );

  server.registerTool(
    "get_thread",
    {
      title: "Read an email thread",
      description: "Returns every message in a conversation, oldest first, with plain-text bodies.",
      inputSchema: z.object({
        account: z.string().describe("The linked Gmail address the thread belongs to"),
        thread_id: z.string(),
        max_chars_per_message: z.number().int().min(200).max(100000).optional().describe("Body length limit per message (default 8000)"),
      }),
      annotations: READ_ONLY,
    },
    async ({ account, thread_id, max_chars_per_message }) =>
      guard(async () => {
        const { row, token } = await tokenFor(env, user, account);
        const thread = await getThread(token, thread_id);
        return ok({
          account: row.email,
          thread_id: thread.id,
          url: gmailUrl(row.email, thread.id),
          messages: (thread.messages ?? []).map((m) => renderMessage(row.email, m, max_chars_per_message ?? 8000)),
        });
      }),
  );

  server.registerTool(
    "get_attachment_text",
    {
      title: "Read a text attachment",
      description: "Returns the content of a text-like attachment (txt, csv, json, html, xml, calendar, markdown). Binary files such as PDF or images are not supported.",
      inputSchema: z.object({
        account: z.string(),
        message_id: z.string(),
        attachment_id: z.string().describe("attachmentId from get_message"),
        max_chars: z.number().int().min(500).max(200000).optional().describe("Default 50000"),
      }),
      annotations: READ_ONLY,
    },
    async ({ account, message_id, attachment_id, max_chars }) =>
      guard(async () => {
        const { token } = await tokenFor(env, user, account);
        const msg = await getMessage(token, message_id);
        const info = extractBody(msg.payload).attachments.find((a) => a.attachmentId === attachment_id);
        if (!info) throw new UserError("Attachment not found in that message.");
        const textLike = /^(text\/|application\/(json|xml|csv|ics|x-ndjson|javascript|x-yaml|yaml))|\+xml$|\+json$/i.test(info.mimeType) ||
          /\.(txt|csv|tsv|json|md|xml|html?|ics|log|yaml|yml)$/i.test(info.filename);
        if (!textLike) throw new UserError(`${info.filename} (${info.mimeType}) is not a text file; only text attachments can be read.`);
        const att = await getAttachment(token, message_id, attachment_id);
        const text = decodeBase64Url(att.data);
        const limit = max_chars ?? 50000;
        return ok({ filename: info.filename, mime_type: info.mimeType, size: info.size, truncated: text.length > limit, text: text.slice(0, limit) });
      }),
  );

  server.registerTool(
    "list_labels",
    {
      title: "List Gmail labels",
      description: "Lists the labels of a linked account, for use with search_emails `label`.",
      inputSchema: z.object({ account: z.string() }),
      annotations: READ_ONLY,
    },
    async ({ account }) =>
      guard(async () => {
        const { row, token } = await tokenFor(env, user, account);
        const labels = await listLabels(token);
        return ok({ account: row.email, labels: labels.map((l) => ({ name: l.name, type: l.type })) });
      }),
  );

  // ChatGPT connectors and deep research look for these two exact tools.
  server.registerTool(
    "search",
    {
      title: "Search emails (simple)",
      description:
        "Searches all linked Gmail accounts with a Gmail search query (same syntax as the Gmail search box, e.g. 'from:bank after:2024/01/01 invoice'). Returns ids for the fetch tool. Prefer search_emails for structured filters.",
      inputSchema: z.object({ query: z.string().describe("Gmail search query") }),
      annotations: READ_ONLY,
    },
    async ({ query }) =>
      guard(async () => {
        const r = await searchAll(env, user, { query, max_results: 10 });
        return ok({
          results: r.messages.map((m) => ({
            id: `${m.account}/${m.id}`,
            title: m.error ? `${m.id} (${m.account})` : `${m.subject ?? "(no subject)"} | ${m.from ?? ""} | ${m.date ?? ""} | ${m.account}`,
            url: m.url,
          })),
        });
      }),
  );

  server.registerTool(
    "fetch",
    {
      title: "Fetch an email",
      description: "Fetches the full text of an email by the id returned from the search tool (format: account/message_id).",
      inputSchema: z.object({ id: z.string() }),
      annotations: READ_ONLY,
    },
    async ({ id }) =>
      guard(async () => {
        const slash = id.lastIndexOf("/");
        if (slash < 1) throw new UserError("id must look like account@gmail.com/messageId");
        const account = id.slice(0, slash);
        const { row, token } = await tokenFor(env, user, account);
        const m = renderMessage(row.email, await getMessage(token, id.slice(slash + 1)), 50000);
        const head = [`From: ${m.from ?? ""}`, `To: ${m.to ?? ""}`, m.cc ? `Cc: ${m.cc}` : "", `Date: ${m.date ?? ""}`, `Subject: ${m.subject ?? ""}`]
          .filter(Boolean)
          .join("\n");
        return ok({
          id,
          title: m.subject ?? "(no subject)",
          text: `${head}\n\n${m.body}`,
          url: m.url,
          metadata: { account: row.email, thread_id: m.thread_id, attachments: m.attachments.map((a) => a.filename).join(", ") },
        });
      }),
  );

  return server;
}
