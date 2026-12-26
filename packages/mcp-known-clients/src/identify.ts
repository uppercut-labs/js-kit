import { findByCallback, findByClientId, hasCallback, isLoopbackUri, KNOWN_CLIENTS } from "./clients.js";
import type { KnownClient, LookupOptions } from "./clients.js";

export type ClientClaim = {
  readonly clientId?: string | undefined;
  /** What the client calls itself. Anyone can type "Claude" here, so it never proves anything. */
  readonly clientName?: string | undefined;
  /** Every address it registered, or only the one this sign-in goes back to. */
  readonly redirectUris: readonly string[];
};

/** Every address is on the client's own site, so only its vendor can receive the sign-in. */
export type VerifiedClient = {
  readonly kind: "verified";
  readonly client: KnownClient;
};

/**
 * The sign-in can go back to a program on the person's own machine. `claims` is the known client it says it is,
 * and nothing contradicts that, but any other program there could say the same.
 */
export type LocalClient = {
  readonly kind: "local";
  readonly claims: KnownClient | undefined;
};

/** It uses a known client's name, id or address, and goes back to somewhere that client does not use. */
export type LookalikeClient = {
  readonly kind: "lookalike";
  readonly resembles: KnownClient;
};

export type UnknownClient = {
  readonly kind: "unknown";
};

export type ClientIdentity = VerifiedClient | LocalClient | LookalikeClient | UnknownClient;

/** Letters and digits only, so that "C.l.a.u.d.e" and full-width letters read as they look. */
function plainName(name: string): string {
  return name.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function findByName(clientName: string): KnownClient | undefined {
  const name: string = plainName(clientName);
  const longestWord = ({ nameWords }: KnownClient): number =>
    Math.max(0, ...nameWords.filter((word: string): boolean => name.includes(word)).map((word: string): number => word.length));
  // The longest word wins, so "Claude Code" is not taken for Claude.
  const [best]: readonly KnownClient[] = KNOWN_CLIENTS.toSorted((a: KnownClient, b: KnownClient): number => longestWord(b) - longestWord(a));
  return best !== undefined && longestWord(best) > 0 ? best : undefined;
}

/**
 * Who a client is, decided by where the sign-in goes back to and never by the name it gave. It is for the
 * consent page: show `client.name` in place of the client's own words when it is verified.
 */
export function identifyClient(claim: ClientClaim, options: LookupOptions = {}): ClientIdentity {
  const { clientId = "", clientName = "", redirectUris }: ClientClaim = claim;
  if (redirectUris.length === 0) throw new TypeError("A client without a redirect address cannot be identified");
  const byCallback: KnownClient | undefined = redirectUris
    .map((uri: string): KnownClient | undefined => findByCallback(uri, options))
    .find((client: KnownClient | undefined): boolean => client !== undefined);
  const claimed: KnownClient | undefined = findByClientId(clientId, options) ?? byCallback ?? findByName(clientName);
  if (claimed === undefined) return redirectUris.every(isLoopbackUri) ? { kind: "local", claims: undefined } : { kind: "unknown" };
  if (!redirectUris.every((uri: string): boolean => hasCallback(claimed, uri, options))) return { kind: "lookalike", resembles: claimed };
  // A loopback address or an app's own link can be answered by any program on the machine.
  const isOnline: boolean = redirectUris.every((uri: string): boolean => uri.startsWith("https://"));
  return isOnline ? { kind: "verified", client: claimed } : { kind: "local", claims: claimed };
}
