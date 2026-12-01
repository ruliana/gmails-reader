import { z } from "zod";

/** Structured equivalents of Gmail's advanced search. Every field is optional and they combine with AND. */
export const searchFields = {
  query: z
    .string()
    .optional()
    .describe('Raw Gmail search syntax, combined with the fields below. Example: \'from:amazon (invoice OR receipt) -in:spam\''),
  from: z.string().optional().describe("Sender name or address (from:)"),
  to: z.string().optional().describe("Recipient name or address (to:)"),
  cc: z.string().optional().describe("cc: recipient"),
  bcc: z.string().optional().describe("bcc: recipient"),
  subject: z.string().optional().describe("Words in the subject (subject:)"),
  has_words: z.string().optional().describe("Words anywhere in the message (Gmail 'Has the words'). Supports OR, quotes, parentheses."),
  exact_phrase: z.string().optional().describe("Exact phrase anywhere in the message"),
  doesnt_have: z.string().optional().describe("Exclude messages containing these words (Gmail 'Doesn't have')"),
  after: z.string().optional().describe("On or after this date, YYYY-MM-DD (after:)"),
  before: z.string().optional().describe("Before this date, YYYY-MM-DD (before:)"),
  newer_than: z.string().regex(/^\d+[dmy]$/).optional().describe("Relative age, e.g. 7d, 3m, 1y (newer_than:)"),
  older_than: z.string().regex(/^\d+[dmy]$/).optional().describe("Relative age, e.g. 7d, 3m, 1y (older_than:)"),
  has_attachment: z.boolean().optional().describe("Only messages with attachments (has:attachment)"),
  filename: z.string().optional().describe("Attachment name or type, e.g. pdf or report.xlsx (filename:)"),
  has: z
    .array(z.enum(["drive", "document", "spreadsheet", "presentation", "youtube", "userlabels", "nouserlabels", "yellow-star", "red-bang"]))
    .optional()
    .describe("has: operators"),
  label: z.string().optional().describe("Gmail label name (label:). Use list_labels to see names."),
  in: z.enum(["inbox", "sent", "drafts", "spam", "trash", "anywhere", "snoozed", "chats", "scheduled"]).optional().describe("Folder (in:)"),
  is: z
    .array(z.enum(["unread", "read", "starred", "important", "muted"]))
    .optional()
    .describe("is: operators (unread, starred, ...)"),
  category: z
    .enum(["primary", "social", "promotions", "updates", "forums", "reservations", "purchases"])
    .optional()
    .describe("Inbox category (category:)"),
  larger: z.string().regex(/^\d+[kKmM]?$/).optional().describe("Larger than size, e.g. 5M or 500K (larger:)"),
  smaller: z.string().regex(/^\d+[kKmM]?$/).optional().describe("Smaller than size (smaller:)"),
  list: z.string().optional().describe("Mailing list address (list:)"),
  deliveredto: z.string().optional().describe("deliveredto: address"),
  rfc822msgid: z.string().optional().describe("Message-ID header (rfc822msgid:)"),
};

export const searchSchema = z.object(searchFields);
export type SearchFields = z.infer<typeof searchSchema>;

/** Quote a value unless it is already quoted, grouped, or a single bare token. */
function term(v: string): string {
  const s = v.trim();
  if (/^".*"$/.test(s) || /^\(.*\)$/.test(s) || /^\{.*\}$/.test(s)) return s;
  if (/^[^\s"():{}]+$/.test(s)) return s;
  return `"${s.replace(/"/g, "")}"`;
}

/** Words fields keep Gmail syntax (OR, -, quotes) but are grouped so they AND with the rest. */
function group(v: string): string {
  const s = v.trim();
  return /\s/.test(s) ? `(${s})` : s;
}

function gmailDate(v: string, field: string): string {
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(v.trim());
  if (!m) throw new Error(`${field} must be a date like 2024-03-31`);
  return `${m[1]}/${m[2]!.padStart(2, "0")}/${m[3]!.padStart(2, "0")}`;
}

export function buildGmailQuery(f: SearchFields): string {
  const parts: string[] = [];
  const op = (name: string, v?: string) => {
    if (v && v.trim()) parts.push(`${name}:${term(v)}`);
  };
  if (f.query?.trim()) parts.push(f.query.trim());
  op("from", f.from);
  op("to", f.to);
  op("cc", f.cc);
  op("bcc", f.bcc);
  if (f.subject?.trim()) parts.push(`subject:${/\s/.test(f.subject.trim()) ? `(${f.subject.trim()})` : f.subject.trim()}`);
  if (f.has_words?.trim()) parts.push(group(f.has_words));
  if (f.exact_phrase?.trim()) parts.push(`"${f.exact_phrase.trim().replace(/"/g, "")}"`);
  if (f.doesnt_have?.trim()) {
    const words = f.doesnt_have.trim();
    parts.push(/\s/.test(words) ? `-{${words}}` : `-${words}`);
  }
  if (f.after) parts.push(`after:${gmailDate(f.after, "after")}`);
  if (f.before) parts.push(`before:${gmailDate(f.before, "before")}`);
  if (f.newer_than) parts.push(`newer_than:${f.newer_than}`);
  if (f.older_than) parts.push(`older_than:${f.older_than}`);
  if (f.has_attachment) parts.push("has:attachment");
  op("filename", f.filename);
  for (const h of f.has ?? []) parts.push(`has:${h}`);
  op("label", f.label?.trim().replace(/\s+/g, "-"));
  if (f.in) parts.push(`in:${f.in}`);
  for (const i of f.is ?? []) parts.push(`is:${i}`);
  if (f.category) parts.push(`category:${f.category}`);
  if (f.larger) parts.push(`larger:${f.larger}`);
  if (f.smaller) parts.push(`smaller:${f.smaller}`);
  op("list", f.list);
  op("deliveredto", f.deliveredto);
  op("rfc822msgid", f.rfc822msgid);
  return parts.join(" ");
}
