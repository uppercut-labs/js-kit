import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { PNG } from "pngjs";

export type Color = readonly [red: number, green: number, blue: number];
/** A filled box: left, top, width, height and its color. */
export type Fill = readonly [left: number, top: number, width: number, height: number, color: Color];

export const WHITE: Color = [255, 255, 255];
export const BLACK: Color = [0, 0, 0];

export function draw(width: number, height: number, fills: readonly Fill[]): Buffer {
  let png: PNG = new PNG({ width, height });
  for (const [left, top, boxWidth, boxHeight, color] of [[0, 0, width, height, WHITE] as Fill, ...fills]) {
    for (let y: number = top; y < top + boxHeight; y += 1) {
      for (let x: number = left; x < left + boxWidth; x += 1) png.data.set([...color, 255], (y * width + x) * 4);
    }
  }
  return PNG.sync.write(png);
}

export async function put(folder: string, name: string, bytes: Uint8Array): Promise<void> {
  const file: string = path.join(folder, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, bytes);
}
