import { describe, expect, it } from "vitest";
import { buildGmailQuery } from "../src/query";

describe("buildGmailQuery", () => {
  it("combines advanced-search fields", () => {
    expect(
      buildGmailQuery({
        from: "John Smith",
        to: "me@gmail.com",
        subject: "quarterly report",
        has_words: "budget OR forecast",
        exact_phrase: "final version",
        doesnt_have: "draft spam",
        after: "2024-1-5",
        before: "2024/12/31",
        has_attachment: true,
        filename: "pdf",
        label: "Work Stuff",
        in: "anywhere",
        is: ["unread", "starred"],
        category: "updates",
        larger: "5M",
      }),
    ).toBe(
      'from:"John Smith" to:me@gmail.com subject:(quarterly report) (budget OR forecast) "final version" -{draft spam} after:2024/01/05 before:2024/12/31 has:attachment filename:pdf label:Work-Stuff in:anywhere is:unread is:starred category:updates larger:5M',
    );
  });

  it("keeps raw query and single words unquoted", () => {
    expect(buildGmailQuery({ query: "from:amazon (invoice OR receipt)", doesnt_have: "promo", newer_than: "7d" })).toBe(
      "from:amazon (invoice OR receipt) -promo newer_than:7d",
    );
  });

  it("returns empty string for no filters", () => {
    expect(buildGmailQuery({})).toBe("");
  });

  it("rejects bad dates", () => {
    expect(() => buildGmailQuery({ after: "last week" })).toThrow(/after must be a date/);
  });
});

import { googleAuthUrl } from "../src/google";

describe("googleAuthUrl", () => {
  const env = { GOOGLE_CLIENT_ID: "cid" } as never;
  const base = { redirectUri: "https://x/callback", state: "s", codeChallenge: "c", scopes: ["openid"] };
  it("forces consent for offline access by default", () => {
    const u = new URL(googleAuthUrl(env, { ...base, offline: true }));
    expect(u.searchParams.get("access_type")).toBe("offline");
    expect(u.searchParams.get("prompt")).toBe("consent select_account");
  });
  it("skips forced consent when a refresh token is already stored", () => {
    const u = new URL(googleAuthUrl(env, { ...base, offline: true, forceConsent: false }));
    expect(u.searchParams.get("prompt")).toBe("select_account");
  });
});
