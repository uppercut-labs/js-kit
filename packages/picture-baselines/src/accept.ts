import { copyFile, mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { listPictures, PictureFolderError, readPicture } from "./pictures.js";

export type AcceptOptions = {
  readonly current: string;
  readonly baselines: string;
  /** Accept only these pictures, by their name below the folder. */
  readonly only?: readonly string[];
  /** Also remove the baselines whose picture is no longer taken. */
  readonly prune?: boolean;
};

export type AcceptedPictures = {
  readonly accepted: readonly string[];
  /** Baselines that were removed, with `prune`. */
  readonly removed: readonly string[];
  /** Baselines whose picture was not taken this time, and which were kept. */
  readonly notTaken: readonly string[];
};

/**
 * Makes the pictures taken now the baselines. Every picture is read first, so a broken or half-written one
 * stops the whole thing, and each file is put in place in one step.
 */
export async function acceptPictures(options: AcceptOptions): Promise<AcceptedPictures> {
  const current: readonly string[] = await listPictures(options.current);
  if (current.length === 0) throw new PictureFolderError(`there are no PNG pictures in ${options.current}, so nothing was accepted`);
  if (options.only !== undefined && options.prune === true) throw new PictureFolderError("accept either named pictures or all of them with prune, not both");
  if (options.only?.length === 0) throw new PictureFolderError("no picture was named, so nothing was accepted");
  const unknown: readonly string[] = (options.only ?? []).filter((name: string): boolean => !current.includes(name));
  if (unknown.length > 0) throw new PictureFolderError(`not among the pictures in ${options.current}: ${unknown.join(", ")}`);

  const chosen: readonly string[] = options.only ?? current;
  for (const name of chosen) {
    try {
      await readPicture(path.join(options.current, name));
    } catch (error) {
      throw new PictureFolderError(`${name} cannot be read, so nothing was accepted: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  for (const name of chosen) {
    const target: string = path.join(options.baselines, name);
    const half: string = `${target}.${process.pid}.tmp`;
    await mkdir(path.dirname(target), { recursive: true });
    try {
      await copyFile(path.join(options.current, name), half);
      await rename(half, target);
    } finally {
      await rm(half, { force: true });
    }
  }
  const gone: readonly string[] = (await listPictures(options.baselines)).filter((name: string): boolean => !current.includes(name));
  if (options.prune !== true) return { accepted: chosen, removed: [], notTaken: gone };
  for (const name of gone) await rm(path.join(options.baselines, name));
  return { accepted: chosen, removed: gone, notTaken: [] };
}
