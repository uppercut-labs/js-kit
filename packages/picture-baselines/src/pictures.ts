import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { PNG } from "pngjs";

export type Picture = {
  readonly width: number;
  readonly height: number;
  /** Four bytes for each pixel: red, green, blue, alpha. */
  readonly data: Uint8Array;
};

/** Something the caller has to put right before any picture can be compared or accepted. */
export class PictureFolderError extends Error {
  override readonly name: string = "PictureFolderError";
}

/** The PNG files below a folder, by path with forward slashes, in order. */
export async function listPictures(folder: string): Promise<readonly string[]> {
  const isFolder: boolean = await stat(folder).then((info: { isDirectory(): boolean }): boolean => info.isDirectory(), (): boolean => false);
  if (!isFolder) return [];
  const names: readonly string[] = await readdir(folder, { recursive: true });
  return names.filter((name: string): boolean => name.toLowerCase().endsWith(".png")).map((name: string): string => name.split(path.sep).join("/")).sort();
}

export async function readPicture(file: string): Promise<Picture> {
  const png: PNG = PNG.sync.read(await readFile(file));
  return { width: png.width, height: png.height, data: png.data };
}
