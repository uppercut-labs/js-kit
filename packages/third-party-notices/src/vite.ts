import { resolve } from "node:path";
import { type BundleFile, bundleModuleIds, modulePackages } from "./bundled.js";
import { type NoticesDocument, type NoticeSection, renderNotices } from "./notices.js";
import type { InstalledPackage } from "./package-folder.js";

type EmittedAsset = { readonly type: "asset"; readonly fileName: string; readonly source: string };

/** The part of a plugin's `this` that writes a file into the build. */
interface AssetEmitter {
  emitFile(asset: EmittedAsset): unknown;
}

type BundleHook = (this: AssetEmitter, options: unknown, bundle: Readonly<Record<string, BundleFile>>) => void;
type WorkerPlugin = { readonly name: string; readonly generateBundle: BundleHook };
type WorkerConfig = { readonly worker: { readonly plugins: () => WorkerPlugin[] } };

/** A plugin for Vite, and for Rollup or Rolldown on their own, which ignore the first three members. */
export type NoticesPlugin = {
  readonly name: string;
  readonly apply: "build";
  readonly config: () => WorkerConfig;
  readonly configResolved: (resolved: { readonly root: string }) => void;
  readonly generateBundle: BundleHook;
};

type OnBundle = (emitter: AssetEmitter, packages: readonly InstalledPackage[]) => void;

/**
 * Collects the modules of the page and of its web workers. A worker is a build of its own whose modules the page's build
 * never lists, so the plugin also adds itself to the worker builds, which finish first.
 */
function collectorPlugin(initialRoot: string, onBundle: OnBundle): NoticesPlugin {
  let root: string = initialRoot;
  let moduleIds: string[] = [];
  const workerPlugin: WorkerPlugin = {
    name: "third-party-notices:worker",
    generateBundle(_options: unknown, bundle: Readonly<Record<string, BundleFile>>): void {
      moduleIds.push(...bundleModuleIds(Object.values(bundle)));
    },
  };
  return {
    name: "third-party-notices",
    apply: "build",
    // Vite joins this list with the project's own worker plugins.
    config: (): WorkerConfig => ({ worker: { plugins: (): WorkerPlugin[] => [workerPlugin] } }),
    configResolved: (resolved: { readonly root: string }): void => {
      root = resolved.root;
    },
    generateBundle(_options: unknown, bundle: Readonly<Record<string, BundleFile>>): void {
      moduleIds.push(...bundleModuleIds(Object.values(bundle)));
      onBundle(this, modulePackages(root, moduleIds));
    },
  };
}

export type PluginOptions = Omit<NoticesDocument, "sections"> & {
  /** The file's name in the build output. */
  readonly fileName?: string;
  readonly heading?: string;
  /** Sections after the bundled packages, for what the build cannot see. */
  readonly extraSections?: readonly NoticeSection[];
};

/** Writes the notices of what a build bundled beside its output, so the page and its notices cannot differ. */
export function thirdPartyNotices(options: PluginOptions): NoticesPlugin {
  const {
    fileName = "THIRD-PARTY-NOTICES.txt",
    heading = "Packages in this page",
    extraSections = [],
    ...document
  }: PluginOptions = options;
  return collectorPlugin(process.cwd(), (emitter: AssetEmitter, packages: readonly InstalledPackage[]): void => {
    const source: string = renderNotices({ ...document, sections: [{ heading, entries: packages }, ...extraSections] });
    emitter.emitFile({ type: "asset", fileName, source });
  });
}

/** What `vitePackages` passes to Vite's `build`. */
export type ViteBuildConfig = {
  readonly root: string;
  readonly configFile?: string;
  readonly mode?: string;
  readonly logLevel: "error";
  readonly build: { readonly write: false };
  readonly plugins: NoticesPlugin[];
};

export type VitePackagesOptions = {
  readonly root: string;
  readonly configFile?: string;
  readonly mode?: string;
};

/**
 * The packages in a Vite build, from building it in memory with the project's own config. Pass the `build` of the Vite
 * the project uses.
 */
export async function vitePackages(
  build: (config: ViteBuildConfig) => Promise<unknown>,
  options: VitePackagesOptions,
): Promise<readonly InstalledPackage[]> {
  let found: readonly InstalledPackage[] | undefined;
  const root: string = resolve(options.root);
  let collector: NoticesPlugin = collectorPlugin(root, (_emitter: AssetEmitter, packages: readonly InstalledPackage[]): void => {
    found = packages;
  });
  await build({ ...options, root, logLevel: "error", build: { write: false }, plugins: [collector] });
  if (found === undefined) throw new Error("Vite built nothing, so there is no bundle to read packages from");
  return found;
}
