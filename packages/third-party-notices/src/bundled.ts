import { readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { type InstalledPackage, locatePackage, packageIn, packageOfFile, readManifest, uniquePackages } from "./package-folder.js";

/** One file of a Rollup, Rolldown or Vite build, as its `generate` and `generateBundle` give it. */
export type BundleFile = {
  readonly type: "chunk" | "asset";
  /** On a chunk: the files it was made from. */
  readonly moduleIds?: readonly string[];
  /** On an asset, such as a font: the files it is a copy of. */
  readonly originalFileNames?: readonly string[];
};

/** The part of esbuild's metafile that says which files gave bytes to an output. */
export type EsbuildMetafile = {
  readonly outputs: Readonly<Record<string, { readonly inputs: Readonly<Record<string, { readonly bytesInOutput: number }>> }>>;
};

const STYLESHEET: RegExp = /\.(?:css|scss|sass|less|styl)$/i;

/** The packages whose helper code a build writes in under a made-up module name. The first one installed is meant. */
function helperPackages(moduleName: string): readonly string[] {
  // Vite 6 and 7 carry Rollup's CommonJS plugin inside them.
  if (moduleName.startsWith("commonjsHelpers")) return ["@rollup/plugin-commonjs", "vite"];
  const name: string | undefined = /^(?:@[^/]+\/)?[^/:?]+(?=\/)/.exec(moduleName)?.[0];
  return name === undefined ? [] : [name];
}

function packageName(specifier: string): string {
  return /^(?:@[^/]+\/)?[^/]+/.exec(specifier)?.[0] ?? specifier;
}

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}

/** The stylesheet a bare import such as `@import "tailwindcss"` stands for, or the file it names inside the package. */
function importedStylesheet(folder: string, specifier: string): string {
  const inside: string = specifier.slice(packageName(specifier).length);
  return resolve(folder, inside === "" ? (readManifest(folder).stylesheet ?? "index.css") : `.${inside}`);
}

/**
 * The packages a stylesheet pulls in with `@import`, `@use`, `@forward` or `@plugin`. Bundlers paste these in and leave them
 * out of their module lists, so the stylesheet itself is read.
 */
function stylesheetPackages(file: string, seen: Set<string>): readonly InstalledPackage[] {
  if (seen.has(file) || !STYLESHEET.test(file) || !isFile(file)) return [];
  seen.add(file);
  const source: string = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const specifiers: readonly string[] = [...source.matchAll(/@(?:import|use|forward|plugin)\s+(?:url\(\s*)?["']([^"']+)["']/g)].map(
    (match: RegExpExecArray): string => match[1] ?? "",
  );
  return specifiers.flatMap((specifier: string): readonly InstalledPackage[] => {
    if (/^(?:[a-z]+:|\/|#)/i.test(specifier)) return [];
    const beside: string = resolve(dirname(file), specifier);
    if (specifier.startsWith(".") || isFile(beside)) {
      const owner: InstalledPackage | undefined = packageOfFile(beside);
      return [...(owner === undefined ? [] : [owner]), ...stylesheetPackages(beside, seen)];
    }
    const folder: string | undefined = locatePackage(dirname(file), packageName(specifier));
    // A Sass partial or a bundler alias looks like a package name too, and is not one.
    if (folder === undefined) return [];
    const found: InstalledPackage | undefined = packageIn(folder);
    return [...(found === undefined ? [] : [found]), ...stylesheetPackages(importedStylesheet(folder, specifier), seen)];
  });
}

/** The packages a list of module ids belongs to. The app's own files are left out; a build tool's helper code is kept. */
export function modulePackages(root: string, moduleIds: readonly string[]): readonly InstalledPackage[] {
  let seenStylesheets: Set<string> = new Set<string>();
  const found: readonly InstalledPackage[] = moduleIds.flatMap((id: string): readonly InstalledPackage[] => {
    const path: string = id.replace(/^\0/, "").replace(/[?#].*$/, "");
    if (id.startsWith("\0") && !path.includes("node_modules")) {
      for (const name of helperPackages(path)) {
        const folder: string | undefined = locatePackage(root, name);
        const helper: InstalledPackage | undefined = folder === undefined ? undefined : packageIn(folder, true);
        if (helper !== undefined) return [helper];
      }
      return [];
    }
    const file: string = resolve(root, path);
    const owner: InstalledPackage | undefined = packageOfFile(file);
    return [...(owner === undefined ? [] : [owner]), ...stylesheetPackages(file, seenStylesheets)];
  });
  return uniquePackages(found);
}

export function bundleModuleIds(files: Iterable<BundleFile>): readonly string[] {
  return [...files].flatMap((file: BundleFile): readonly string[] =>
    file.type === "chunk" ? (file.moduleIds ?? []) : (file.originalFileNames ?? []),
  );
}

/** The packages in the output of Rollup's or Rolldown's `bundle.generate()`. */
export function bundlePackages(root: string, files: Iterable<BundleFile>): readonly InstalledPackage[] {
  return modulePackages(root, bundleModuleIds(files));
}

/** The packages esbuild put in its output. A file it read and dropped does not count. */
export function esbuildPackages(root: string, metafile: EsbuildMetafile): readonly InstalledPackage[] {
  const files: readonly string[] = Object.values(metafile.outputs).flatMap(
    ({ inputs }: EsbuildMetafile["outputs"][string]): readonly string[] =>
      Object.entries(inputs)
        .filter(([, { bytesInOutput }]: [string, { readonly bytesInOutput: number }]): boolean => bytesInOutput > 0)
        .map(([file]: [string, { readonly bytesInOutput: number }]): string => file),
  );
  return modulePackages(root, files);
}
