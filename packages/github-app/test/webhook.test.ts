import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyGitHubSignature } from "../src/index.js";

// GitHub's published test values: docs.github.com, "Validating webhook deliveries".
const SECRET: string = "It's a Secret to Everybody";
const BODY: string = "Hello, World!";
const HEADER: string = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";

describe("a webhook delivery", (): void => {
  it("matches GitHub's published example, as text or as bytes", async (): Promise<void> => {
    expect(await verifyGitHubSignature(BODY, HEADER, SECRET)).toBe(true);
    expect(await verifyGitHubSignature(new TextEncoder().encode(BODY), HEADER, SECRET)).toBe(true);
    expect(await verifyGitHubSignature(BODY, HEADER.replace("757107ea", "757107EA"), SECRET)).toBe(true);
  });

  it("matches a body that is not ASCII", async (): Promise<void> => {
    const body: string = '{"title":"Café ☕"}';
    const header: string = `sha256=${createHmac("sha256", SECRET).update(body, "utf8").digest("hex")}`;
    expect(await verifyGitHubSignature(body, header, SECRET)).toBe(true);
  });

  it("accepts either secret while one is being replaced", async (): Promise<void> => {
    expect(await verifyGitHubSignature(BODY, HEADER, ["new secret", SECRET])).toBe(true);
    expect(await verifyGitHubSignature(BODY, HEADER, [SECRET, "new secret"])).toBe(true);
  });

  it("is refused when anything is off", async (): Promise<void> => {
    expect(await verifyGitHubSignature(`${BODY} `, HEADER, SECRET)).toBe(false);
    expect(await verifyGitHubSignature(BODY, HEADER, "another secret")).toBe(false);
    const headers: readonly (string | null)[] = [null, "", HEADER.slice(7), HEADER.slice(0, -1), `${HEADER}00`, HEADER.replace("sha256", "sha1"), "sha256=", `sha256=${"z".repeat(64)}`];
    for (const header of headers) expect(await verifyGitHubSignature(BODY, header, SECRET)).toBe(false);
  });

  it("throws when no secret is set, so a missing setting never passes", async (): Promise<void> => {
    await expect(verifyGitHubSignature(BODY, HEADER, "")).rejects.toThrow("missing or empty");
    await expect(verifyGitHubSignature(BODY, HEADER, [])).rejects.toThrow("missing or empty");
  });
});
