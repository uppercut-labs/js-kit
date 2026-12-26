import { type InstalledPackage, locatePackage, packageIn, type PackageManifest, readManifest, uniquePackages } from "./package-folder.js";

export type InstalledOptions = {
  readonly root: string;
  /** The packages to start from. The `dependencies` of the project's package.json when left out. */
  readonly names?: readonly string[];
  /** Also take what each package depends on. On unless set to false. */
  readonly followDependencies?: boolean;
  /**
   * Also take the optional dependencies that are installed. On unless set to false. These are often one build for each
   * system, so a notices file made on one system is out of date on another; set it to false when they do not ship.
   */
  readonly includeOptional?: boolean;
};

/** The packages an app ships as installed folders, for the parts that no bundler touches. */
export function installedPackages(options: InstalledOptions): readonly InstalledPackage[] {
  const { root, names, followDependencies = true, includeOptional = true }: InstalledOptions = options;
  let found: Map<string, InstalledPackage> = new Map<string, InstalledPackage>();

  function visit(from: string, name: string): void {
    const folder: string | undefined = locatePackage(from, name);
    if (folder === undefined) throw new Error(`${name} is needed by ${from} and is not installed`);
    if (found.has(folder)) return;
    const installed: InstalledPackage | undefined = packageIn(folder);
    if (installed === undefined) throw new Error(`${folder}/package.json has no name and version`);
    found.set(folder, installed);
    if (!followDependencies) return;
    const { dependencies, optionalDependencies }: PackageManifest = readManifest(folder);
    for (const dependency of dependencies) {
      // npm copies an optional dependency's name into `dependencies` of some published manifests.
      if (!optionalDependencies.includes(dependency)) visit(folder, dependency);
    }
    if (!includeOptional) return;
    for (const dependency of optionalDependencies) {
      if (locatePackage(folder, dependency) !== undefined) visit(folder, dependency);
    }
  }

  const project: PackageManifest = readManifest(root);
  for (const name of names ?? project.dependencies) visit(root, name);
  if (names === undefined && includeOptional) {
    for (const name of project.optionalDependencies) {
      if (locatePackage(root, name) !== undefined) visit(root, name);
    }
  }
  return uniquePackages([...found.values()]);
}
