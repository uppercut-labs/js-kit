import file from "./clients.json" with { type: "json" };

/** One address a client uses, and how we know. */
export type KnownAddress = {
  /** The exact address. `{id}` stands for 1 to 128 letters, digits, `_` or `-`. */
  readonly uri: string;
  /** The vendor's own page that states it, or null when it was only seen in use. */
  readonly source: string | null;
  /** The day the source was last read. */
  readonly checkedOn?: string;
  readonly note?: string;
};

export type KnownClient = {
  readonly id: string;
  /** The vendor's own name for it, to show in place of the name the client typed. */
  readonly name: string;
  readonly vendor: string;
  readonly nameWords: readonly string[];
  /** Where it sends a person back. */
  readonly callbacks: readonly KnownAddress[];
  /** The addresses of its Client ID Metadata Documents, which it sends as its `client_id`. */
  readonly clientIds: readonly KnownAddress[];
};

export const KNOWN_CLIENTS: readonly KnownClient[] = file.clients;

export type LookupOptions = {
  /** Also accept addresses that no vendor page confirms. Default false. */
  readonly includesUnconfirmed?: boolean | undefined;
};

const LOOPBACK_HOSTS: readonly string[] = ["localhost", "127.0.0.1", "[::1]"];

function readUri(uri: string): URL | undefined {
  const url: URL | null = URL.parse(uri);
  // A user name or a fragment has no place in a redirect, and hides where it really goes.
  return url === null || url.username !== "" || url.password !== "" || uri.includes("#") ? undefined : url;
}

/** Whether the address is on the person's own machine, where any program can wait for it. */
export function isLoopbackUri(uri: string): boolean {
  const url: URL | undefined = readUri(uri);
  return url !== undefined && url.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname);
}

function withoutPort(uri: string): string {
  let url: URL = new URL(uri);
  url.port = "";
  return url.href;
}

/**
 * Whether the address in a request is one the client registered. They must be equal, except that a program
 * on the person's own machine may use another port each time (RFC 8252, section 7.3).
 */
export function isSameRedirect(registeredUri: string, requestedUri: string): boolean {
  if (registeredUri === requestedUri) return true;
  return isLoopbackUri(registeredUri) && isLoopbackUri(requestedUri) && withoutPort(registeredUri) === withoutPort(requestedUri);
}

function isKnownAs({ uri: known, source }: KnownAddress, uri: string, options: LookupOptions): boolean {
  if (source === null && options.includesUnconfirmed !== true) return false;
  const [before, after]: readonly (string | undefined)[] = known.split("{id}");
  if (before === undefined || after === undefined) return isSameRedirect(known, uri);
  const id: string = uri.slice(before.length, uri.length - after.length);
  return uri === `${before}${id}${after}` && /^[A-Za-z0-9_-]{1,128}$/.test(id);
}

/** The client that uses this address to send people back, or undefined. The match is exact: no other host, path, port or query. */
export function findByCallback(uri: string, options: LookupOptions = {}): KnownClient | undefined {
  return KNOWN_CLIENTS.find(({ callbacks }: KnownClient): boolean =>
    callbacks.some((address: KnownAddress): boolean => !isLoopbackUri(address.uri) && isKnownAs(address, uri, options)));
}

/** The client whose metadata document this `client_id` is, or undefined. */
export function findByClientId(clientId: string, options: LookupOptions = {}): KnownClient | undefined {
  return KNOWN_CLIENTS.find(({ clientIds }: KnownClient): boolean =>
    clientIds.some((address: KnownAddress): boolean => isKnownAs(address, clientId, options)));
}

/** Whether a client is known to use this address, its loopback addresses included. */
export function hasCallback(client: KnownClient, uri: string, options: LookupOptions = {}): boolean {
  return client.callbacks.some((address: KnownAddress): boolean => isKnownAs(address, uri, options));
}
