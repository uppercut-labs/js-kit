import type { PictureComparison, PictureResult } from "./compare.js";

function assertNever(_value: never): never {
  throw new Error("Unexpected kind of picture result");
}

function describe(picture: PictureResult): string | null {
  switch (picture.kind) {
    case "same":
      return null;
    case "tolerated":
      return picture.changedPixels > 0
        ? `not counted  ${picture.name}: ${picture.changedPixels} px changed, within the limit`
        : `not counted  ${picture.name}: ${picture.edgePixels} px differ, all taken for the soft edges of shapes`;
    case "changed": {
      const { left, top, right, bottom }: typeof picture.area = picture.area;
      const drawn: string = picture.diffFile === null ? "" : `, drawn in ${picture.diffFile}`;
      return `changed      ${picture.name}: ${picture.changedPixels} px (${(picture.ratio * 100).toFixed(3)}%) between ${left},${top} and ${right},${bottom}${drawn}`;
    }
    case "resized":
      return `resized      ${picture.name}: ${picture.now}, was ${picture.was}`;
    case "missing":
      return `missing      ${picture.name}: in the baselines, but no longer taken`;
    case "new":
      return `new          ${picture.name}: has no baseline`;
    case "unreadable":
      return `unreadable   ${picture.name}: ${picture.reason}`;
    default:
      return assertNever(picture);
  }
}

/** One line for each picture that is not the same, and a last line with the count. */
export function formatComparison(comparison: PictureComparison): string {
  const lines: readonly string[] = comparison.pictures.map(describe).filter((line: string | null): line is string => line !== null);
  const differing: number = comparison.pictures.filter(({ kind }: PictureResult): boolean => kind !== "same" && kind !== "tolerated").length;
  const total: number = comparison.pictures.length;
  return [...lines, differing === 0 ? `${total} of ${total} pictures match` : `${differing} of ${total} pictures differ`].join("\n");
}
