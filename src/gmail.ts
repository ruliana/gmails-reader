/** Minimal read-only Gmail API client: list, batched metadata, full message/thread, labels. */

const API = "https://gmail.googleapis.com/gmail/v1/users/me";
const BATCH_URL = "https://gmail.googleapis.com/batch/gmail/v1";
const BATCH_SIZE = 40; // Gmail allows 100, but large batches hit per-user rate limits.
const METADATA_HEADERS = ["From", "To", "Cc", "Subject", "Date"];

export class GmailApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export interface GmailHeader {
  name: string;
  value: string;
}
export interface GmailPart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: GmailHeader[];
  body?: { size?: number; data?: string; attachmentId?: string };
  parts?: GmailPart[];
}
export interface GmailMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  sizeEstimate?: number;
  internalDate?: string;
  payload?: GmailPart;
}

async function api<T>(token: string, path: string, params?: Record<string, string | string[] | undefined>): Promise<T> {
  const u = new URL(API + path);
  for (const [k, v] of Object.entries(params ?? {})) {
    if (v === undefined) continue;
    for (const item of Array.isArray(v) ? v : [v]) u.searchParams.append(k, item);
  }
  const res = await fetch(u, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new GmailApiError(`Gmail API ${res.status}: ${body?.error?.message ?? res.statusText}`, res.status);
  }
  return (await res.json()) as T;
}

export async function listMessages(
  token: string,
  q: string,
  maxResults: number,
  pageToken?: string,
  includeSpamTrash?: boolean,
): Promise<{ ids: { id: string; threadId: string }[]; nextPageToken?: string; resultSizeEstimate?: number }> {
  const r = await api<{ messages?: { id: string; threadId: string }[]; nextPageToken?: string; resultSizeEstimate?: number }>(
    token,
    "/messages",
    {
      q: q || undefined,
      maxResults: String(maxResults),
      pageToken,
      includeSpamTrash: includeSpamTrash ? "true" : undefined,
    },
  );
  return { ids: r.messages ?? [], nextPageToken: r.nextPageToken, resultSizeEstimate: r.resultSizeEstimate };
}

export function getMessage(token: string, id: string): Promise<GmailMessage> {
  return api(token, `/messages/${encodeURIComponent(id)}`, { format: "full" });
}

export function getThread(token: string, id: string): Promise<{ id: string; messages?: GmailMessage[] }> {
  return api(token, `/threads/${encodeURIComponent(id)}`, { format: "full" });
}

export async function listLabels(token: string): Promise<{ id: string; name: string; type: string }[]> {
  const r = await api<{ labels?: { id: string; name: string; type: string }[] }>(token, "/labels");
  return r.labels ?? [];
}

export function getAttachment(token: string, messageId: string, attachmentId: string): Promise<{ size: number; data: string }> {
  return api(token, `/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`);
}

/** Fetches metadata for many messages using Gmail's batch endpoint (one HTTP call per 40 messages). */
export async function batchGetMetadata(token: string, ids: string[]): Promise<Map<string, GmailMessage | GmailApiError>> {
  const out = new Map<string, GmailMessage | GmailApiError>();
  const headerQs = METADATA_HEADERS.map((h) => `metadataHeaders=${h}`).join("&");
  for (let i = 0; i < ids.length; i += BATCH_SIZE) {
    const chunk = ids.slice(i, i + BATCH_SIZE);
    const boundary = `batch_${crypto.randomUUID()}`;
    const body =
      chunk
        .map(
          (id, n) =>
            `--${boundary}\r\nContent-Type: application/http\r\nContent-ID: <m${n}>\r\n\r\n` +
            `GET /gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=metadata&${headerQs}\r\n\r\n`,
        )
        .join("") + `--${boundary}--\r\n`;
    const res = await fetch(BATCH_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": `multipart/mixed; boundary=${boundary}` },
      body,
    });
    if (!res.ok) throw new GmailApiError(`Gmail batch ${res.status}: ${res.statusText}`, res.status);
    const parts = parseBatchResponse(res.headers.get("Content-Type") ?? "", await res.text());
    for (const p of parts) {
      const idx = Number(/m(\d+)/.exec(p.contentId)?.[1]);
      const id = chunk[idx];
      if (id === undefined) continue;
      out.set(id, p.status >= 200 && p.status < 300 ? (JSON.parse(p.body) as GmailMessage) : new GmailApiError(`Gmail API ${p.status}`, p.status));
    }
  }
  return out;
}

export interface BatchPart {
  contentId: string;
  status: number;
  body: string;
}

export function parseBatchResponse(contentType: string, text: string): BatchPart[] {
  const boundary = /boundary="?([^";]+)"?/i.exec(contentType)?.[1];
  if (!boundary) throw new Error("Gmail batch response has no boundary");
  const parts: BatchPart[] = [];
  for (const raw of text.split(`--${boundary}`)) {
    const chunk = raw.replace(/^\r?\n/, "");
    if (!chunk.trim() || chunk.startsWith("--")) continue;
    const contentId = /Content-ID:\s*<?([^>\r\n]+)>?/i.exec(chunk)?.[1] ?? "";
    const statusMatch = /HTTP\/[\d.]+ (\d{3})/.exec(chunk);
    if (!statusMatch) continue;
    const afterStatus = chunk.slice(statusMatch.index);
    const sep = /\r?\n\r?\n/.exec(afterStatus);
    const body = sep ? afterStatus.slice(sep.index + sep[0].length).trim() : "";
    parts.push({ contentId, status: Number(statusMatch[1]), body });
  }
  return parts;
}

// ---- message parsing ----

export function header(msg: GmailMessage | GmailPart | undefined, name: string): string | undefined {
  const headers = (msg && "payload" in msg ? msg.payload?.headers : (msg as GmailPart | undefined)?.headers) ?? [];
  return headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value;
}

export function decodeBase64Url(data: string, charset = "utf-8"): string {
  const norm = data.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(norm + "=".repeat((4 - (norm.length % 4)) % 4));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

function charsetOf(part: GmailPart): string {
  const ct = header(part, "Content-Type") ?? "";
  return /charset="?([^";\s]+)"?/i.exec(ct)?.[1] ?? "utf-8";
}

export interface AttachmentInfo {
  filename: string;
  mimeType: string;
  size: number;
  attachmentId?: string;
}

export interface ExtractedBody {
  text: string;
  format: "text/plain" | "text/html" | "none";
  attachments: AttachmentInfo[];
}

/** Prefers text/plain; falls back to text/html converted to text. Collects attachments. */
export function extractBody(payload: GmailPart | undefined): ExtractedBody {
  const plain: string[] = [];
  const html: string[] = [];
  const attachments: AttachmentInfo[] = [];
  const walk = (p: GmailPart) => {
    const mime = (p.mimeType ?? "").toLowerCase();
    if (p.filename) {
      attachments.push({ filename: p.filename, mimeType: p.mimeType ?? "", size: p.body?.size ?? 0, attachmentId: p.body?.attachmentId });
    } else if (mime === "text/plain" && p.body?.data) {
      plain.push(decodeBase64Url(p.body.data, charsetOf(p)));
    } else if (mime === "text/html" && p.body?.data) {
      html.push(decodeBase64Url(p.body.data, charsetOf(p)));
    }
    for (const c of p.parts ?? []) walk(c);
  };
  if (payload) walk(payload);
  if (plain.length) return { text: plain.join("\n\n").trim(), format: "text/plain", attachments };
  if (html.length) return { text: htmlToText(html.join("\n")), format: "text/html", attachments };
  return { text: "", format: "none", attachments };
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, "")
    .replace(/<a\s[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, label: string) => {
      const text = label.replace(/<[^>]+>/g, "").trim();
      return text && !href.startsWith("mailto:") && text !== href ? `${text} (${href})` : text || href;
    })
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6]|table|blockquote)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === "#") {
        const code = e[1]?.toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : m;
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/[ \t ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
