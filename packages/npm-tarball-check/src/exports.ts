import { isJsonObject, type JsonObject, stringField } from "./json.js";

/** One way into a package, and the files its conditions lead to. */
export type PackageExport = {
  /** `.` or `./sub/path`. */
  readonly subpath: string;
  readonly targets: readonly ExportTarget[];
};

export type ExportTarget = {
  /** The conditions that lead here, outermost first. Empty for a plain string. */
  readonly conditions: readonly string[];
  /** From the package's root, such as `dist/index.js`. */
  readonly path: string;
};

/**
 * The conditions that Node, browsers' bundlers, other runtimes and TypeScript ask for. A name outside this list, such as
 * `source`, is for the package's own build: its files are often left out of the tarball on purpose, so it is not followed.
 */
const PUBLIC_CONDITIONS: ReadonlySet<string> = new Set(
  (
    "import require default node module-sync node-addons types browser module development production style sass " +
    "worker workerd deno bun edge-light netlify electron react-native react-server svelte solid"
  ).split(" "),
);

function isPublicCondition(condition: string): boolean {
  return PUBLIC_CONDITIONS.has(condition) || condition.startsWith("types@");
}

function targetsOf(value: unknown, conditions: readonly string[]): readonly ExportTarget[] {
  if (typeof value === "string") return [{ conditions, path: value.replace(/^\.\//, "") }];
  if (Array.isArray(value)) return value.flatMap((each: unknown): readonly ExportTarget[] => targetsOf(each, conditions));
  if (!isJsonObject(value)) return [];
  return Object.entries(value).flatMap(([condition, each]: [string, unknown]): readonly ExportTarget[] =>
    isPublicCondition(condition) ? targetsOf(each, [...conditions, condition]) : [],
  );
}

export function isTypesTarget(target: ExportTarget): boolean {
  return /\.d\.[cm]?ts$/.test(target.path) || target.conditions.some((condition: string): boolean => condition.startsWith("types"));
}

/** The `*` parts for which a pattern such as `./dist/*.js` has a file. */
function matchingParts(pattern: string, paths: readonly string[]): readonly string[] {
  const [before = "", after = ""]: readonly string[] = pattern.split("*");
  return paths
    .filter((path: string): boolean => path.length > before.length + after.length && path.startsWith(before) && path.endsWith(after))
    .map((path: string): string => path.slice(before.length, path.length - after.length));
}

function expandPattern(pattern: string, value: unknown, paths: readonly string[]): readonly PackageExport[] {
  const targets: readonly ExportTarget[] = targetsOf(value, []);
  // The code decides which subpaths there are. A types pattern beside it must then have a file for each.
  const code: readonly ExportTarget[] = targets.filter((target: ExportTarget): boolean => !isTypesTarget(target));
  const parts: ReadonlySet<string> = new Set(
    (code.length > 0 ? code : targets).flatMap(({ path }: ExportTarget): readonly string[] => matchingParts(path, paths)),
  );
  if (parts.size === 0) return [{ subpath: pattern, targets }];
  return [...parts].map(
    (part: string): PackageExport => ({
      subpath: pattern.replace("*", part),
      targets: targets.map((target: ExportTarget): ExportTarget => ({ ...target, path: target.path.replaceAll("*", part) })),
    }),
  );
}

/** What a package without `exports` offers: its `main`, or index.js. */
function mainExport(manifest: JsonObject, paths: readonly string[]): readonly PackageExport[] {
  const main: string | undefined = stringField(manifest, "main");
  const types: string | undefined = stringField(manifest, "types") ?? stringField(manifest, "typings");
  const written: string = (main ?? "index.js").replace(/^\.\//, "").replace(/\/$/, "");
  const found: string | undefined = ["", ".js", ".json", ".node", "/index.js"]
    .map((ending: string): string => written + ending)
    .find((path: string): boolean => paths.includes(path));
  if (main === undefined && found === undefined && types === undefined) return [];
  return [
    {
      subpath: ".",
      targets: [
        ...(types === undefined ? [] : [{ conditions: ["types"], path: types.replace(/^\.\//, "") }]),
        ...(main === undefined && found === undefined ? [] : [{ conditions: [], path: found ?? written }]),
      ],
    },
  ];
}

/** Every entry point a package offers, with patterns written out for the files it holds. */
export function packageExports(manifest: JsonObject, paths: readonly string[]): readonly PackageExport[] {
  const field: unknown = manifest["exports"];
  if (field === undefined || field === null) return mainExport(manifest, paths);
  // An empty object closes the package: nothing in it can be imported.
  if (isJsonObject(field) && Object.keys(field).length === 0) return [];
  const isMap: boolean = isJsonObject(field) && Object.keys(field).some((key: string): boolean => key.startsWith("."));
  const entries: readonly (readonly [string, unknown])[] = isMap && isJsonObject(field) ? Object.entries(field) : [[".", field]];
  // Node lets the most exact key win, so a `null` hides what a wider pattern offers.
  const exact: ReadonlySet<string> = new Set(entries.map(([key]: readonly [string, unknown]): string => key));
  const hidden: readonly string[] = entries
    .filter(([key, value]: readonly [string, unknown]): boolean => value === null && key.includes("*"))
    .map(([key]: readonly [string, unknown]): string => key.slice(0, key.indexOf("*")));
  return entries.flatMap(([key, value]: readonly [string, unknown]): readonly PackageExport[] => {
    if (value === null) return [];
    if (!key.includes("*")) return [{ subpath: key, targets: targetsOf(value, []) }];
    return expandPattern(key, value, paths).filter(
      ({ subpath }: PackageExport): boolean =>
        subpath === key || (!exact.has(subpath) && !hidden.some((start: string): boolean => subpath.startsWith(start))),
    );
  });
}
