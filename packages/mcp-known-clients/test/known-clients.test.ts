import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import {
  checkKnownClients, findByCallback, findByClientId, hasCallback, identifyClient, isLoopbackUri, isSameRedirect, KNOWN_CLIENTS,
} from "../src/index.js";
import type { ClientClaim, ClientIdentity, KnownAddress, KnownClient, LookupOptions } from "../src/index.js";

const CLAUDE: string = "https://claude.ai/api/mcp/auth_callback";
const CHATGPT: string = "https://chatgpt.com/connector_platform_oauth_redirect";
const UNCONFIRMED: LookupOptions = { includesUnconfirmed: true };

function readJson(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8"));
}

/** The answer in one word or two, such as `verified claude`. */
function verdict(claim: ClientClaim, options?: LookupOptions): string {
  const identity: ClientIdentity = identifyClient(claim, options);
  switch (identity.kind) {
    case "verified": return `verified ${identity.client.id}`;
    case "local": return `local ${identity.claims?.id ?? "nobody"}`;
    case "lookalike": return `lookalike ${identity.resembles.id}`;
    case "unknown": return "unknown";
    default: throw new Error(`Unexpected ${String(identity satisfies never)}`);
  }
}

describe("a callback address", (): void => {
  it.each([
    [CLAUDE, "claude"],
    [CHATGPT, "chatgpt"],
    ["https://chatgpt.com/connector/oauth/abc_DEF-123", "chatgpt"],
    ["https://www.cursor.com/agents/mcp/oauth/callback", "cursor"],
    ["https://www.cursor.com/bot/mcp/oauth/callback", "cursor"],
    ["https://grok.com/connectors-oauth-exchange-code/", "cursor"],
    ["https://vscode.dev/redirect", "vscode"],
    ["https://insiders.vscode.dev/redirect", "vscode"],
  ])("%s belongs to %s", (uri: string, id: string): void => {
    expect(findByCallback(uri)?.id).toBe(id);
  });

  it.each([
    "http://claude.ai/api/mcp/auth_callback",
    "https://claude.ai.evil.example/api/mcp/auth_callback",
    "https://evilclaude.ai/api/mcp/auth_callback",
    "https://claude.ai:8443/api/mcp/auth_callback",
    "https://claude.ai/api/mcp/auth_callback/x",
    "https://claude.ai/api/mcp/auth_callback/",
    "https://claude.ai/api/mcp/auth_callback?next=https://evil.example",
    "https://claude.ai/api/mcp/auth_callback#x",
    "https://claude.ai@evil.example/api/mcp/auth_callback",
    "https://www.chatgpt.com/connector_platform_oauth_redirect",
    "https://chatgpt.com/connector/oauth/",
    "https://chatgpt.com/connector/oauth/a/b",
    "https://chatgpt.com/connector/oauth/..",
    "https://chatgpt.com/connector/oauth/a%2Fb",
    "https://chatgpt.com/connector/oauth/abc\n",
    `https://chatgpt.com/connector/oauth/${"a".repeat(129)}`,
    "https://chatgpt.com/connector/oauth/{id}",
    "https://grok.com/connectors-oauth-exchange-code",
    "http://localhost:3118/callback",
    "not an address",
    "",
  ])("%j belongs to nobody", (uri: string): void => {
    expect(findByCallback(uri)).toBeUndefined();
  });

  it("that no vendor page confirms counts only when asked for", (): void => {
    const seenInUse: readonly string[] = [
      "https://claude.com/api/mcp/auth_callback", "claude://claude.ai/mcp-auth-callback/sdk", "cursor://anysphere.cursor-mcp/oauth/callback",
    ];
    for (const uri of seenInUse) {
      expect(findByCallback(uri)).toBeUndefined();
      expect(findByCallback(uri, UNCONFIRMED)).toBeDefined();
    }
    expect(findByCallback("claude://evil/mcp-auth-callback/sdk", UNCONFIRMED)).toBeUndefined();
  });
});

describe("a client id", (): void => {
  it("names the client whose metadata document it is", (): void => {
    const ids: readonly string[] = [
      "https://claude.ai/oauth/mcp-oauth-client-metadata", "https://claude.ai/oauth/mcp-oauth-client-metadata/confidential_client",
      "https://claude.ai/oauth/claude-code-client-metadata", "https://chatgpt.com/oauth/client.json", "https://chatgpt.com/oauth/cb_1/client.json",
      "https://cursor.com/oauth/mcp-client.json", "https://vscode.dev/oauth/client-metadata.json",
    ];
    expect(ids.map((id: string): string | undefined => findByClientId(id)?.id)).toEqual([
      "claude", "claude", "claude-code", "chatgpt", "chatgpt", "cursor", "vscode",
    ]);
  });

  it("has to match exactly", (): void => {
    const ids: readonly string[] = [
      "https://claude.ai/oauth/other-client-metadata", "https://claude.ai/oauth/mcp-oauth-client-metadata/", "https://chatgpt.com/oauth//client.json",
      "https://chatgpt.com/oauth/a/b/client.json", "https://chatgpt.com/oauth/client.json/client.json", "https://CLAUDE.ai/oauth/mcp-oauth-client-metadata", "",
    ];
    for (const id of ids) expect(findByClientId(id)).toBeUndefined();
  });
});

describe("a loopback address", (): void => {
  it("is plain http on this machine and nothing else", (): void => {
    for (const uri of ["http://localhost:3118/callback", "http://127.0.0.1/", "http://[::1]:9/x"]) expect(isLoopbackUri(uri)).toBe(true);
    const others: readonly string[] = [
      "https://localhost/callback", "http://localhost.evil.example/", "http://127.0.0.1.evil.example/", "http://evil@localhost/", "http://localhost/#x", "http://0.0.0.0/", "localhost",
    ];
    for (const uri of others) expect(isLoopbackUri(uri)).toBe(false);
  });

  it("is the same on another port, and only a loopback address is", (): void => {
    expect(isSameRedirect("http://localhost/callback", "http://localhost:51234/callback")).toBe(true);
    expect(isSameRedirect("http://127.0.0.1:1/callback", "http://127.0.0.1:2/callback")).toBe(true);
    expect(isSameRedirect("http://localhost/callback", "http://127.0.0.1/callback")).toBe(false);
    expect(isSameRedirect("http://localhost/callback", "http://localhost/other")).toBe(false);
    expect(isSameRedirect("https://app.example/cb", "https://app.example:444/cb")).toBe(false);
    expect(isSameRedirect("https://app.example/cb", "https://app.example/cb")).toBe(true);
  });
});

describe("who a client is", (): void => {
  it.each<[string, ClientClaim, string]>([
    ["Claude on the web, registering itself", { clientName: "Claude", redirectUris: [CLAUDE] }, "verified claude"],
    ["Claude under any other name", { clientName: "Totally ChatGPT", redirectUris: [CLAUDE] }, "verified claude"],
    ["ChatGPT with its document", { clientId: "https://chatgpt.com/oauth/client.json", redirectUris: [CHATGPT] }, "verified chatgpt"],
    ["VS Code on the web", { clientName: "Visual Studio Code", redirectUris: ["https://vscode.dev/redirect"] }, "verified vscode"],
    ["VS Code with all it registers", { clientName: "Visual Studio Code", redirectUris: ["https://insiders.vscode.dev/redirect", "https://vscode.dev/redirect", "http://127.0.0.1/", "http://127.0.0.1:33418/"] }, "local vscode"],
    ["Claude Code with its document", { clientId: "https://claude.ai/oauth/claude-code-client-metadata", redirectUris: ["http://localhost:3118/callback"] }, "local claude-code"],
    ["Claude Code, registering itself", { clientName: "Claude Code (my-server)", redirectUris: ["http://localhost:45467/callback"] }, "local claude-code"],
    ["the Cursor desktop app", { clientName: "Cursor", redirectUris: ["http://localhost:8787/callback", "https://www.cursor.com/agents/mcp/oauth/callback"] }, "local cursor"],
    ["some other tool on this machine", { clientName: "my-cli", redirectUris: ["http://127.0.0.1:4000/cb"] }, "local nobody"],
    ["some other site", { clientName: "Acme", redirectUris: ["https://acme.example/cb"] }, "unknown"],
    ["a site that calls itself Claude", { clientName: "Claude", redirectUris: ["https://acme.example/cb"] }, "lookalike claude"],
    ["a site that spells it another way", { clientName: "Ｃ l a u d e", redirectUris: ["https://acme.example/cb"] }, "lookalike claude"],
    ["a program that calls itself Claude", { clientName: "Claude", redirectUris: ["http://localhost:3118/callback"] }, "lookalike claude"],
    ["Claude Code's name on another path", { clientName: "Claude Code", redirectUris: ["http://localhost:3118/steal"] }, "lookalike claude-code"],
    ["Claude's address beside another", { clientName: "Acme", redirectUris: [CLAUDE, "https://acme.example/cb"] }, "lookalike claude"],
    ["another address before Claude's", { clientName: "Acme", redirectUris: ["https://acme.example/cb", CLAUDE] }, "lookalike claude"],
    ["Claude's address beside a loopback one", { redirectUris: [CLAUDE, "http://localhost/callback"] }, "lookalike claude"],
    ["two vendors at once", { redirectUris: [CLAUDE, CHATGPT] }, "lookalike claude"],
    ["ChatGPT's document with Claude's address", { clientId: "https://chatgpt.com/oauth/client.json", redirectUris: [CLAUDE] }, "lookalike chatgpt"],
    ["Claude Code's document with a site's address", { clientId: "https://claude.ai/oauth/claude-code-client-metadata", redirectUris: ["https://acme.example/cb"] }, "lookalike claude-code"],
  ])("%s", (_name: string, claim: ClientClaim, wanted: string): void => {
    expect(verdict(claim)).toBe(wanted);
  });

  it("is never settled by an app's own link, which another app can take", (): void => {
    expect(verdict({ redirectUris: ["claude://claude.ai/mcp-auth-callback/sdk"] }, UNCONFIRMED)).toBe("local claude");
  });

  it("cannot be told without an address", (): void => {
    expect((): ClientIdentity => identifyClient({ clientName: "Claude", redirectUris: [] })).toThrow("without a redirect address");
  });
});

describe("the list", (): void => {
  const addresses: readonly KnownAddress[] = KNOWN_CLIENTS.flatMap(({ callbacks, clientIds }: KnownClient): readonly KnownAddress[] => [...callbacks, ...clientIds]);

  it("fits its schema, which refuses a claim without a source and a date", (): void => {
    const schema: unknown = readJson("clients.schema.json");
    if (typeof schema !== "object" || schema === null) throw new Error("The schema is not an object");
    const ajv: Ajv2020 = new Ajv2020({ allErrors: true });
    const isValid = (address: object): boolean => ajv.validate(schema, { clients: [{ ...KNOWN_CLIENTS[0], clientIds: [], callbacks: [address] }] });
    expect(ajv.validate(schema, readJson("clients.json")), ajv.errorsText()).toBe(true);
    const uri: string = "https://a.example/cb";
    expect(isValid({ uri, source: "https://a.example/docs", checkedOn: "2026-12-26" })).toBe(true);
    expect(isValid({ uri, source: null, note: "Seen in use." })).toBe(true);
    expect(isValid({ uri, source: "https://a.example/docs" })).toBe(false);
    expect(isValid({ uri, source: null })).toBe(false);
    expect(isValid({ uri, source: null, note: "Seen in use.", checkedOn: "2026-12-26" })).toBe(false);
    expect(isValid({ uri: `${uri}?x=1`, source: null, note: "Seen in use." })).toBe(false);
  });

  it("gives every address to one client, which finds it again", (): void => {
    const uris: readonly string[] = addresses.map(({ uri }: KnownAddress): string => uri);
    expect(new Set<string>(uris).size).toBe(uris.length);
    for (const client of KNOWN_CLIENTS) {
      for (const { uri } of client.callbacks) expect(hasCallback(client, uri.replace("{id}", "abc"), UNCONFIRMED)).toBe(true);
      for (const { uri } of client.clientIds) expect(findByClientId(uri.replace("{id}", "abc"))).toBe(client);
    }
  });

  it("says which sources were read too long ago", (): void => {
    const confirmed: number = addresses.filter(({ source }: KnownAddress): boolean => source !== null).length;
    expect(checkKnownClients({ maxAgeDays: 90, on: "2027-03-26" })).toEqual([]);
    const late: readonly string[] = checkKnownClients({ maxAgeDays: 90, on: "2027-03-27" });
    expect(late).toHaveLength(confirmed);
    expect(late[0]).toBe(`${CLAUDE}: read 91 days ago, on 2026-12-26. Read https://claude.com/docs/connectors/building/authentication again`);
    expect(checkKnownClients({ maxAgeDays: 90, on: "2026-12-25" })[0]).toContain("which is after 2026-12-25");
    expect((): readonly string[] => checkKnownClients({ maxAgeDays: -1 })).toThrow(TypeError);
    expect((): readonly string[] => checkKnownClients({ maxAgeDays: 1, on: "soon" })).toThrow(TypeError);
  });
});
