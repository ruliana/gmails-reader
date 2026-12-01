import { describe, expect, it } from "vitest";
import { decrypt, encrypt } from "../src/crypto";

const SECRET = "x".repeat(40);

describe("token encryption", () => {
  it("round-trips and binds to context", async () => {
    const sealed = await encrypt(SECRET, "refresh-token", "refresh:a@gmail.com");
    expect(sealed).not.toContain("refresh-token");
    expect(await decrypt(SECRET, sealed, "refresh:a@gmail.com")).toBe("refresh-token");
    await expect(decrypt(SECRET, sealed, "refresh:b@gmail.com")).rejects.toThrow();
    await expect(decrypt("y".repeat(40), sealed, "refresh:a@gmail.com")).rejects.toThrow();
  });
});
