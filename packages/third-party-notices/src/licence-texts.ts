import { type Dirent, readdirSync, readFileSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import { compareText, type InstalledPackage } from "./package-folder.js";

export type LicenceText = {
  /** Where the text stood in the package, with forward slashes. */
  readonly file: string;
  readonly text: string;
};

const LICENCE_NAME: RegExp = /^(?:licen[cs]es?|copying|copyright|unlicense|ofl)(?:[^a-z]|$)/i;
const NOTICE_NAME: RegExp = /^(?:notice|third[-_ ]?party)/i;
// A source file named license.rs or notice.js is code, not a licence.
const CODE_EXTENSIONS: ReadonlySet<string> = new Set(
  ".rs .c .cc .cpp .h .hpp .py .js .mjs .cjs .jsx .ts .mts .cts .tsx .json .toml .yml .yaml .css .sh .map .png .svg".split(" "),
);
const SKIPPED_FOLDERS: ReadonlySet<string> = new Set(["node_modules", "target", ".git"]);
/** Build tools list the licences of what they bundle for themselves under this heading. None of that is in the app. */
const BUNDLED_HEADING: RegExp = /^# Licenses of bundled dependencies/m;

export function normalText(bytes: string): string {
  return bytes.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trimEnd();
}

function readNormalText(path: string): string {
  return normalText(readFileSync(path, "utf8"));
}

function filesUnder(folder: string): readonly string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry: Dirent): readonly string[] => {
    const path: string = join(folder, entry.name);
    if (entry.isDirectory()) return SKIPPED_FOLDERS.has(entry.name) ? [] : filesUnder(path);
    return entry.isFile() ? [path] : [];
  });
}

function isLicenceFile(parts: readonly string[]): boolean {
  const name: string = parts.at(-1) ?? "";
  if (CODE_EXTENSIONS.has(extname(name).toLowerCase())) return false;
  const isInLicenceFolder: boolean = parts.slice(0, -1).some((part: string): boolean => /^licen[cs]es?$/i.test(part));
  return LICENCE_NAME.test(name) || NOTICE_NAME.test(name) || isInLicenceFolder;
}

/** Whether a file is the package's own licence: at its top, or in a licences folder there. Vendored code's licence is not. */
function isOwnLicence(parts: readonly string[]): boolean {
  const first: string = parts[0] ?? "";
  return LICENCE_NAME.test(first) && (parts.length === 1 || /^licen[cs]es?$/i.test(first));
}

/**
 * The licence and notice files a package ships, its own first, then those of code it vendors. A text that repeats one
 * already taken is left out. Empty when the package's own licence is missing, whatever it vendors.
 */
export function licenceTexts(installed: InstalledPackage): readonly LicenceText[] {
  const files: readonly (readonly string[])[] = filesUnder(installed.folder)
    .map((path: string): readonly string[] => relative(installed.folder, path).split(sep))
    .filter(isLicenceFile)
    .sort(
      (left: readonly string[], right: readonly string[]): number =>
        Number(isOwnLicence(right)) - Number(isOwnLicence(left)) ||
        left.length - right.length ||
        compareText(left.join("/"), right.join("/")),
    );
  let texts: LicenceText[] = [];
  let hasOwnText: boolean = false;
  for (const parts of files) {
    const isOwn: boolean = isOwnLicence(parts);
    if (installed.isHelperOnly && !isOwn) continue;
    const whole: string = readNormalText(join(installed.folder, ...parts));
    const text: string = installed.isHelperOnly ? (whole.split(BUNDLED_HEADING)[0] ?? whole).trimEnd() : whole;
    if (text === "") continue;
    if (isOwn) hasOwnText = true;
    if (!texts.some((known: LicenceText): boolean => known.text === text)) texts.push({ file: parts.join("/"), text });
  }
  return hasOwnText ? texts : [];
}
