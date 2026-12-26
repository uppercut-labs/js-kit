const TEST_WORDS: readonly string[] = ["test", "tests", "testing"];

export type GuardOptions = {
  /** Hosts that hold only test databases, such as the host of a hosted test branch. Compared whole. */
  readonly testHosts?: readonly string[];
};

function parseUrl(url: string): URL {
  if (!URL.canParse(url)) throw new Error("The test database address is not a URL");
  const parsed: URL = new URL(url);
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") throw new Error("The test database address is not a postgres:// URL");
  return parsed;
}

function databaseName(url: URL): string {
  return decodeURIComponent(url.pathname.slice(1));
}

function isNamedAsTest(url: URL, options: GuardOptions): boolean {
  const words: readonly string[] = databaseName(url).toLowerCase().split(/[^a-z0-9]+/);
  return words.some((word: string): boolean => TEST_WORDS.includes(word)) || (options.testHosts ?? []).includes(url.hostname);
}

function refusal(url: URL, fix: string): Error {
  return new Error(`Refusing ${url.hostname}/${databaseName(url)}: nothing says it is a test database. ${fix}`);
}

/**
 * Stops a suite that empties tables from running against a real database. Passes when the database's name has
 * `test` as a word of its own, or its host is in `testHosts`. A local host is not enough: a database there may be in use.
 */
export function assertTestDatabase(url: string, options: GuardOptions = {}): void {
  const parsed: URL = parseUrl(url);
  if (!isNamedAsTest(parsed, options)) throw refusal(parsed, "Give it a name like shop_test, or list its host in testHosts");
}

/** The looser check for a server that only gets new databases of its own: a local one will do. */
export function assertTestServer(url: string, options: GuardOptions = {}): void {
  const parsed: URL = parseUrl(url);
  const isLocal: boolean = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  if (!isLocal && !isNamedAsTest(parsed, options)) throw refusal(parsed, "Use a local server, a database with a name like shop_test, or list its host in testHosts");
}
