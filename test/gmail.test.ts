import { describe, expect, it } from "vitest";
import { extractBody, htmlToText, parseBatchResponse } from "../src/gmail";

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");

describe("parseBatchResponse", () => {
  it("parses multipart/mixed parts with Content-ID and status", () => {
    const body = [
      "--batch_abc",
      "Content-Type: application/http",
      "Content-ID: <response-m1>",
      "",
      "HTTP/1.1 200 OK",
      "Content-Type: application/json; charset=UTF-8",
      "",
      '{"id":"b","threadId":"t2"}',
      "--batch_abc",
      "Content-Type: application/http",
      "Content-ID: <response-m0>",
      "",
      "HTTP/1.1 404 Not Found",
      "Content-Type: application/json; charset=UTF-8",
      "",
      '{"error":{"code":404}}',
      "--batch_abc--",
      "",
    ].join("\r\n");
    const parts = parseBatchResponse("multipart/mixed; boundary=batch_abc", body);
    expect(parts).toEqual([
      { contentId: "response-m1", status: 200, body: '{"id":"b","threadId":"t2"}' },
      { contentId: "response-m0", status: 404, body: '{"error":{"code":404}}' },
    ]);
  });
});

describe("extractBody", () => {
  it("prefers text/plain and lists attachments", () => {
    const r = extractBody({
      mimeType: "multipart/mixed",
      parts: [
        {
          mimeType: "multipart/alternative",
          parts: [
            { mimeType: "text/plain", body: { data: b64("Olá, mundo") } },
            { mimeType: "text/html", body: { data: b64("<p>ignored</p>") } },
          ],
        },
        { mimeType: "application/pdf", filename: "a.pdf", body: { size: 10, attachmentId: "att1" } },
      ],
    });
    expect(r.format).toBe("text/plain");
    expect(r.text).toBe("Olá, mundo");
    expect(r.attachments).toEqual([{ filename: "a.pdf", mimeType: "application/pdf", size: 10, attachmentId: "att1" }]);
  });

  it("falls back to HTML converted to text", () => {
    const r = extractBody({ mimeType: "text/html", body: { data: b64("<style>x{}</style><p>Hi&nbsp;there</p><a href=\"https://x.y\">link</a>") } });
    expect(r.format).toBe("text/html");
    expect(r.text).toBe("Hi there\nlink (https://x.y)");
  });
});

describe("htmlToText", () => {
  it("decodes entities and line breaks", () => {
    expect(htmlToText("a<br>b &amp; c &#233;")).toBe("a\nb & c é");
  });
});
