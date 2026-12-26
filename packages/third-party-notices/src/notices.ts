import { type LicenceText, licenceTexts, normalText } from "./licence-texts.js";
import { comparePackages, compareText, type InstalledPackage } from "./package-folder.js";

/** Something in the app that no package manager installed, such as FFmpeg, a font file or a downloaded model. */
export type WrittenEntry = {
  readonly kind: "written";
  readonly name: string;
  readonly version: string;
  readonly licence: string;
  readonly homepage?: string;
  /** The licence texts themselves. */
  readonly texts: readonly LicenceText[];
};

export type NoticeEntry = InstalledPackage | WrittenEntry;

export type NoticeSection = {
  readonly heading: string;
  /** Plain text under the heading. A section can be only this. */
  readonly body?: string;
  readonly entries?: readonly NoticeEntry[];
};

/** The text for a package that ships no licence file, given for one exact version so that an update asks again. */
export type LicenceOverride = {
  readonly licence?: string;
  readonly text: string;
};

export type NoticesDocument = {
  readonly title: string;
  readonly intro?: string;
  readonly sections: readonly NoticeSection[];
  /** By `name@version`. */
  readonly overrides?: Readonly<Record<string, LicenceOverride>>;
};

/** One or more packages have no licence text to ship. */
export class MissingLicenceError extends Error {
  readonly packages: readonly string[];

  constructor(packages: readonly string[]) {
    super(
      `No licence text for:\n${packages.map((each: string): string => `  ${each}`).join("\n")}\n` +
        "Find each one's text in its repository and add it to `overrides` under that name and version.",
    );
    this.name = "MissingLicenceError";
    this.packages = packages;
  }
}

type Notice = {
  readonly name: string;
  readonly version: string;
  readonly licence: string;
  readonly homepage: string | undefined;
  readonly texts: readonly LicenceText[];
};

const RULE: string = "=".repeat(78);

function versionKey(entry: { readonly name: string; readonly version: string }): string {
  return `${entry.name}@${entry.version}`;
}

function noticeOf(entry: NoticeEntry, override: LicenceOverride | undefined): Notice {
  const { name, version, homepage }: NoticeEntry = entry;
  const licence: string = override?.licence ?? entry.licence;
  if (override !== undefined) return { name, version, licence, homepage, texts: [{ file: "", text: normalText(override.text) }] };
  switch (entry.kind) {
    case "installed":
      return { name, version, licence, homepage, texts: licenceTexts(entry) };
    case "written": {
      const texts: readonly LicenceText[] = entry.texts.map(
        ({ file, text }: LicenceText): LicenceText => ({ file, text: normalText(text) }),
      );
      return { name, version, licence, homepage, texts: texts.filter(({ text }: LicenceText): boolean => text !== "") };
    }
    default:
      return assertNever(entry);
  }
}

function assertNever(value: never): never {
  throw new Error("Unexpected kind of notice entry");
}

function listLines(notices: readonly Notice[]): readonly string[] {
  return notices.map(({ name, version, licence, homepage }: Notice): string =>
    [`  ${name} ${version}`, licence, ...(homepage === undefined ? [] : [homepage])].join("  "),
  );
}

/** Every distinct text once, under the packages it covers. Most of a Rust program's crates share one Apache text. */
function textLines(notices: readonly Notice[]): readonly string[] {
  let holders: Map<string, string[]> = new Map<string, string[]>();
  for (const { name, version, texts } of notices) {
    for (const { file, text } of texts) {
      const holder: string = `${name} ${version}${file === "" ? "" : ` (${file})`}`;
      holders.set(text, [...(holders.get(text) ?? []), holder]);
    }
  }
  return [...holders]
    .sort(([, left]: [string, string[]], [, right]: [string, string[]]): number => compareText(left[0] ?? "", right[0] ?? ""))
    .flatMap(([text, names]: [string, string[]]): readonly string[] => ["", RULE, ...names, RULE, "", text]);
}

/** The notices file. Throws MissingLicenceError when a package has no text, and an Error when there is nothing to list. */
export function renderNotices(document: NoticesDocument): string {
  const { title, intro, sections, overrides = {} }: NoticesDocument = document;
  let unused: Set<string> = new Set<string>(Object.keys(overrides));
  let everyNotice: Map<string, Notice> = new Map<string, Notice>();
  let lines: string[] = [title, ...(intro === undefined ? [] : ["", normalText(intro)])];
  for (const { heading, body, entries } of sections) {
    if (entries?.length === 0) throw new Error(`The section "${heading}" found no packages. A build that ships none needs no section.`);
    const notices: readonly Notice[] = [...(entries ?? [])].sort(comparePackages).map((entry: NoticeEntry): Notice => {
      const key: string = versionKey(entry);
      unused.delete(key);
      return noticeOf(entry, Object.hasOwn(overrides, key) ? overrides[key] : undefined);
    });
    for (const notice of notices) everyNotice.set(versionKey(notice), notice);
    lines.push("", heading, "-".repeat(heading.length), ...(body === undefined ? [] : ["", normalText(body)]));
    if (notices.length > 0) lines.push("", ...listLines(notices));
  }
  if (everyNotice.size === 0) throw new Error("The notices list no package at all, so there is nothing to write or check.");
  if (unused.size > 0) throw new Error(`These overrides match no package that ships: ${[...unused].join(", ")}. Remove or update them.`);
  const all: readonly Notice[] = [...everyNotice.values()].sort(comparePackages);
  const missing: readonly string[] = all.filter(({ texts }: Notice): boolean => texts.length === 0).map(versionKey);
  if (missing.length > 0) throw new MissingLicenceError(missing);
  lines.push("", "Licence texts", "-------------", ...textLines(all));
  return `${lines.join("\n")}\n`;
}

/** What changed between the file on disk and the one the app needs now, a line at a time. Empty when they are the same. */
export function noticesDifference(current: string, expected: string): readonly string[] {
  const oldLines: readonly string[] = current.replace(/\r\n/g, "\n").split("\n");
  const newLines: readonly string[] = expected.split("\n");
  const index: number = newLines.findIndex((line: string, at: number): boolean => line !== oldLines[at]);
  if (index === -1 && oldLines.length === newLines.length) return [];
  function listed(lines: readonly string[]): ReadonlySet<string> {
    const end: number = lines.indexOf("Licence texts");
    return new Set(lines.slice(0, end === -1 ? 0 : end).filter((line: string): boolean => line.startsWith("  ")));
  }
  const before: ReadonlySet<string> = listed(oldLines);
  const after: ReadonlySet<string> = listed(newLines);
  const changes: readonly string[] = [
    ...[...before].filter((line: string): boolean => !after.has(line)).map((line: string): string => `-${line}`),
    ...[...after].filter((line: string): boolean => !before.has(line)).map((line: string): string => `+${line}`),
  ];
  return changes.length > 0 ? changes : [`the text differs from line ${(index === -1 ? newLines.length : index) + 1}`];
}
