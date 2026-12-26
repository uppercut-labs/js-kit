import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";
import { listPictures, PictureFolderError, readPicture } from "./pictures.js";
import type { Picture } from "./pictures.js";

export type PixelArea = { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number };

/** Every pixel is the same. */
export type SamePicture = { readonly kind: "same"; readonly name: string };
/** Something differs, but less than the limit, or only in the soft edge of a letter or a curve. */
export type ToleratedPicture = {
  readonly kind: "tolerated";
  readonly name: string;
  readonly changedPixels: number;
  /** Pixels taken for the soft edge of a shape, which are never counted as changed. */
  readonly edgePixels: number;
};
export type ChangedPicture = {
  readonly kind: "changed";
  readonly name: string;
  readonly changedPixels: number;
  /** The changed part of the picture, from 0 to 1. */
  readonly ratio: number;
  readonly area: PixelArea;
  /** The picture with the changed pixels in red, when a folder for it was given. */
  readonly diffFile: string | null;
};
export type ResizedPicture = { readonly kind: "resized"; readonly name: string; readonly was: string; readonly now: string };
/** In the baselines and no longer taken. */
export type MissingPicture = { readonly kind: "missing"; readonly name: string };
/** Taken now, with no baseline. */
export type NewPicture = { readonly kind: "new"; readonly name: string };
export type UnreadablePicture = { readonly kind: "unreadable"; readonly name: string; readonly reason: string };

export type PictureResult = SamePicture | ToleratedPicture | ChangedPicture | ResizedPicture | MissingPicture | NewPicture | UnreadablePicture;

export type PictureComparison = {
  /** True when every picture is the same or tolerated. */
  readonly passed: boolean;
  readonly pictures: readonly PictureResult[];
};

export type CompareOptions = {
  /** The folder of pictures taken now. */
  readonly current: string;
  /** The folder of pictures that were accepted. */
  readonly baselines: string;
  /** Where to write a picture of each difference. None are written without it. */
  readonly diff?: string;
  /** How far apart two colors must be to count, from 0 to 1. Default 0.02. */
  readonly threshold?: number;
  /** The part of a picture that may change without failing, from 0 to 1. Default 0. */
  readonly maxRatio?: number;
};

/** pixelmatch's own default of 0.1 cannot see a pale hover or selection fill. */
const DEFAULT_THRESHOLD: number = 0.02;
const BYTES_PER_PIXEL: number = 4;

function assertShare(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0 || value > 1) throw new PictureFolderError(`${name} must be a number from 0 to 1, not ${value}`);
}

function isInside(folder: string, target: string): boolean {
  const relative: string = path.relative(path.resolve(folder), path.resolve(target));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** The smallest box around the marked pixels of a mask, right and bottom not included. */
function areaOf(mask: Uint8Array, width: number): PixelArea {
  let left: number = Infinity;
  let top: number = Infinity;
  let right: number = 0;
  let bottom: number = 0;
  for (let at: number = 0; at < mask.length; at += BYTES_PER_PIXEL) {
    // The mask's soft edges are drawn too, in yellow; only pure red is a change.
    if ((mask[at + 3] ?? 0) === 0 || (mask[at + 1] ?? 0) !== 0) continue;
    const pixel: number = at / BYTES_PER_PIXEL;
    const x: number = pixel % width;
    const y: number = Math.floor(pixel / width);
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x + 1);
    bottom = Math.max(bottom, y + 1);
  }
  return { left, top, right, bottom };
}

async function writeDiff(file: string, was: Picture, now: Picture, threshold: number): Promise<void> {
  let png: PNG = new PNG({ width: was.width, height: was.height });
  let drawn: Uint8Array = new Uint8Array(was.data.length);
  pixelmatch(was.data, now.data, drawn, was.width, was.height, { threshold });
  png.data = Buffer.from(drawn);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, PNG.sync.write(png));
}

async function readBoth(name: string, options: CompareOptions): Promise<readonly [Picture, Picture] | UnreadablePicture> {
  let read: Picture[] = [];
  for (const [folder, which] of [[options.baselines, "the baseline"], [options.current, "the new picture"]] as const) {
    try {
      read.push(await readPicture(path.join(folder, name)));
    } catch (error) {
      return { kind: "unreadable", name, reason: `${which} cannot be read: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  const [was, now]: readonly Picture[] = read;
  if (was === undefined || now === undefined) throw new Error("both pictures were read");
  return [was, now];
}

async function comparePicture(name: string, options: CompareOptions): Promise<PictureResult> {
  const { threshold = DEFAULT_THRESHOLD, maxRatio = 0, diff }: CompareOptions = options;
  const diffFile: string | null = diff === undefined ? null : path.join(diff, name);
  // An older difference must not be taken for this run's.
  if (diffFile !== null) await rm(diffFile, { force: true });

  const both: readonly [Picture, Picture] | UnreadablePicture = await readBoth(name, options);
  if ("kind" in both) return both;
  const [was, now]: readonly [Picture, Picture] = both;
  if (was.width !== now.width || was.height !== now.height) {
    return { kind: "resized", name, was: `${was.width} x ${was.height}`, now: `${now.width} x ${now.height}` };
  }
  let mask: Uint8Array = new Uint8Array(was.data.length);
  const changedPixels: number = pixelmatch(was.data, now.data, mask, was.width, was.height, { threshold, diffMask: true, aaColor: [255, 255, 0], diffColor: [255, 0, 0] });
  const ratio: number = changedPixels / (was.width * was.height);
  if (ratio > maxRatio) {
    if (diffFile !== null) await writeDiff(diffFile, was, now, threshold);
    return { kind: "changed", name, changedPixels, ratio, area: areaOf(mask, was.width), diffFile };
  }
  const edgePixels: number = pixelmatch(was.data, now.data, null, was.width, was.height, { threshold, includeAA: true }) - changedPixels;
  return changedPixels + edgePixels === 0 ? { kind: "same", name } : { kind: "tolerated", name, changedPixels, edgePixels };
}

/** Compares every PNG below two folders by name. Throws when either folder has none, because nothing would be compared. */
export async function compareFolders(options: CompareOptions): Promise<PictureComparison> {
  assertShare("threshold", options.threshold ?? DEFAULT_THRESHOLD);
  assertShare("maxRatio", options.maxRatio ?? 0);
  if (options.diff !== undefined && [options.current, options.baselines].some((folder: string): boolean => isInside(folder, options.diff ?? ""))) {
    throw new PictureFolderError(`the folder for differences, ${options.diff}, is inside a folder that is compared: its pictures would be compared next time`);
  }
  const current: readonly string[] = await listPictures(options.current);
  if (current.length === 0) throw new PictureFolderError(`there are no PNG pictures in ${options.current}: were they taken?`);
  const kept: readonly string[] = await listPictures(options.baselines);
  if (kept.length === 0) throw new PictureFolderError(`there are no baselines in ${options.baselines}: look at the pictures in ${options.current}, then accept them`);

  let pictures: PictureResult[] = [];
  for (const name of [...new Set([...kept, ...current])].sort()) {
    if (!current.includes(name)) pictures.push({ kind: "missing", name });
    else if (!kept.includes(name)) pictures.push({ kind: "new", name });
    else pictures.push(await comparePicture(name, options));
  }
  return { passed: pictures.every((picture: PictureResult): boolean => picture.kind === "same" || picture.kind === "tolerated"), pictures };
}
