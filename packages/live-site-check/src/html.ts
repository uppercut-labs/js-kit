/** One start tag of a page, with its attribute names in lower case. */
type StartTag = {
  readonly name: string;
  readonly attributes: Readonly<Record<string, string>>;
};

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export function decodeEntities(text: string): string {
  return text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(amp|lt|gt|quot|apos));/gi, (whole: string, decimal?: string, hex?: string, name?: string): string => {
    if (name !== undefined) return ENTITIES[name.toLowerCase()] ?? whole;
    const code: number = decimal === undefined ? Number.parseInt(hex ?? "", 16) : Number(decimal);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

function startTags(html: string): readonly StartTag[] {
  // Comments and the text of scripts and templates can hold tags that are not part of the page.
  const markup: string = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/(<(script|style|template|noscript)\b(?:"[^"]*"|'[^']*'|[^>"'])*>)[\s\S]*?<\/\2\s*>/gi, "$1");
  return [...markup.matchAll(/<([a-z][\w-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi)].map(([, name = "", rest = ""]: RegExpExecArray): StartTag => {
    const attributes: Readonly<Record<string, string>> = Object.fromEntries(
      [...rest.matchAll(/([^\s"'=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)].map(
        ([, key = "", double, single, bare]: RegExpExecArray): readonly [string, string] => [
          key.toLowerCase(),
          decodeEntities(double ?? single ?? bare ?? "").trim(),
        ],
      ),
    );
    return { name: name.toLowerCase(), attributes };
  });
}

/** What a page needs to look and work right: scripts, stylesheets, icons, the manifest, pictures and preloads. */
export function pageAssets(html: string): readonly string[] {
  return startTags(html).flatMap(({ name, attributes }: StartTag): readonly string[] => {
    const isNeeded: boolean = /\b(?:stylesheet|modulepreload|preload|icon|apple-touch-icon|manifest)\b/i.test(attributes["rel"] ?? "");
    const address: string | undefined =
      name === "link" ? (isNeeded ? attributes["href"] : undefined) : /^(?:script|img|source|video|audio|iframe)$/.test(name) ? attributes["src"] : undefined;
    return address === undefined || address === "" ? [] : [address];
  });
}

/** The fonts, pictures and further stylesheets a stylesheet asks for. */
export function stylesheetAssets(css: string): readonly string[] {
  const source: string = css.replace(/\/\*[\s\S]*?\*\//g, "");
  return [...source.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)|@import\s+(?:"([^"]*)"|'([^']*)')/g)]
    .map((match: RegExpExecArray): string => match.slice(1).find((part: string | undefined): boolean => part !== undefined) ?? "")
    .filter((address: string): boolean => address !== "" && !address.startsWith("#"));
}

export function canonicalLink(html: string): string | undefined {
  return startTags(html).find(({ name, attributes }: StartTag): boolean => name === "link" && attributes["rel"]?.toLowerCase() === "canonical")?.attributes["href"];
}

/** Whether a page asks search engines to leave it out, in its own markup. */
export function hasNoindex(html: string): boolean {
  return startTags(html).some(
    ({ name, attributes }: StartTag): boolean => name === "meta" && attributes["name"]?.toLowerCase() === "robots" && /noindex|none/i.test(attributes["content"] ?? ""),
  );
}

/** The addresses in a sitemap or a sitemap index. */
export function sitemapAddresses(xml: string): readonly string[] {
  return [...xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?([^<\]]+)(?:\]\]>)?\s*<\/loc>/g)].map(([, address = ""]: RegExpExecArray): string => decodeEntities(address.trim()));
}

export function isSitemapIndex(xml: string): boolean {
  return /<sitemapindex[\s>]/.test(xml);
}

/** The addresses of Markdown links and bare `<https://...>` ones. */
export function markdownLinks(markdown: string): readonly string[] {
  return [...markdown.matchAll(/\]\(\s*<?([^\s)>]+)>?[^)]*\)|<(https?:\/\/[^>\s]+)>/g)].map(([, linked, bare]: RegExpExecArray): string => linked ?? bare ?? "");
}
