import path from "node:path";

/** The baselines of this system: fonts are drawn differently on each, so each keeps its own. */
export function systemFolder(baselines: string, platform: string = process.platform): string {
  const names: Readonly<Record<string, string>> = { darwin: "macos", win32: "windows" };
  return path.join(baselines, names[platform] ?? platform);
}
